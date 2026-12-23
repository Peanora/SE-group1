#!/usr/bin/env node
import { withPersistentVerifyStage } from '../lib/runtime/incremental-verify-stage.mjs';
import { isResidentUnrealEnabled } from '../lib/runtime/unreal-session.mjs';
import { createDaemon } from './ue-resident-daemon.mjs';
import { readProjectManifest } from '../lib/runtime/project-manifest.mjs';
import { syncExternalAssetJunctions, unlinkNestedJunctions } from '../lib/runtime/external-asset-pool.mjs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, lstat, rename, unlink, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { detectLocalUnreal, detectUnrealProject } from '../lib/runtime/unreal-adapter.mjs';
import { collectVisualQaEvidence, evaluateApiTestVisualGate } from '../lib/agentic/workflow/visual-qa-loop.mjs';

const execFileAsync = promisify(execFile);
const SERVER_INFO = { name: 'taskflow-unreal-mcp', version: '1.0.0' };
const PROTOCOL_VERSION = '2025-03-26';

function parseCliProjectPath(argv) {
  const idx = argv.indexOf('--project-path');
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  return '';
}

const DEFAULT_PROJECT_PATH = parseCliProjectPath(process.argv.slice(2));

const TOOLS = [
  {
    name: 'unreal.status',
    description: 'Check local Unreal Engine 5 installation, .uproject metadata, and enabled plugins.',
    inputSchema: {
      type: 'object',
      properties: { projectPath: { type: 'string', description: 'Optional override absolute UE5 project folder.' } },
    },
  },
  {
    name: 'unreal.inspect_level',
    description: 'Run headless UE5 Python to inspect level actors, PlayerStart, PostProcessVolume, and building AABB zero-overlap.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        mapPath: { type: 'string', description: 'Optional UE map asset path, e.g. /Game/ThirdPerson/Lvl_ThirdPerson' },
      },
    },
  },
  {
    name: 'unreal.capture_views',
    description: 'Render 4 offscreen SceneCapture2D PNG screenshots into visual-qa/ and run blank-frame visual QA validation.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string' },
        mapPath: { type: 'string' },
      },
    },
  },
  {
    name: 'unreal.import_asset',
    description: 'Import a project-local .fbx, .glb, or .png file into /Game/Art/... inside the UE5 project.',
    inputSchema: {
      type: 'object',
      required: ['sourcePath'],
      properties: {
        projectPath: { type: 'string' },
        sourcePath: { type: 'string', description: 'Relative path inside project, e.g. Content/Art/Models/tower.fbx' },
        destinationPath: { type: 'string', description: 'UE content path, default /Game/Art/Models' },
        assetName: { type: 'string', description: 'Target asset name, e.g. SM_CyberTower' },
      },
    },
  },
  {
    name: 'unreal.run_automation_tests',
    description: 'Run UE Automation/PIE tests and optionally return a fresh project JSON report.',
    inputSchema: {
      type: 'object', required: ['filter'],
      properties: {
        projectPath: { type: 'string' }, filter: { type: 'string' }, mapPath: { type: 'string' },
        reportPath: { type: 'string' }, clearReport: { type: 'boolean' }, timeoutSec: { type: 'number' },
      },
    },
  },
  {
    name: 'unreal.run_python',
    description: 'Execute a project-local Python script under Scripts/*.py inside UnrealEditor-Cmd.exe.',
    inputSchema: {
      type: 'object',
      required: ['scriptPath'],
      properties: {
        projectPath: { type: 'string' },
        scriptPath: { type: 'string', description: 'Relative path under Scripts/, e.g. Scripts/build_city.py' },
        renderOffscreen: { type: 'boolean', description: 'Pass -RenderOffscreen when capturing screenshots.' },
      },
    },
  },
];

function resolveProjectRoot(args = {}) {
  const raw = String(args.projectPath || DEFAULT_PROJECT_PATH || '').trim();
  if (!raw || !path.isAbsolute(raw) || !existsSync(raw)) {
    throw new Error('缺少有效的 UE5 工程绝对路径（请传入 --project-path 或 projectPath）。');
  }
  return path.resolve(raw);
}

function resolveInsideProject(projectRoot, rel) {
  const clean = String(rel || '').replace(/\\/gu, '/').replace(/^\/+/u, '').trim();
  if (!clean || clean.includes('..') || path.isAbsolute(clean)) {
    throw new Error(`路径越界或非法：${rel}`);
  }
  const abs = path.resolve(projectRoot, clean);
  if (!abs.toLowerCase().startsWith(projectRoot.toLowerCase() + path.sep)) {
    throw new Error(`路径越界：${rel}`);
  }
  return abs;
}

async function runUePythonInline({ projectRoot, uprojectPath, scriptSource, renderOffscreen = false, timeoutMs = 420_000 }) {
  const ue = detectLocalUnreal();
  if (!ue.found || !ue.editorCmdExe) {
    throw new Error('未检测到本机 Unreal Engine 5（UnrealEditor-Cmd.exe）。');
  }
  const stage = await mkdtemp(path.join(os.tmpdir(), 'tf-uemcp-'));
  const scriptFile = path.join(stage, 'uemcp_task.py');
  try {
    await writeFile(scriptFile, scriptSource, 'utf8');
    const cliArgs = [
      uprojectPath,
      `-ExecutePythonScript=${scriptFile}`,
      ...(renderOffscreen ? ['-RenderOffscreen'] : []),
      '-unattended',
      '-nop4',
      '-nosplash',
    ];
    const { stdout, stderr } = await execFileAsync(ue.editorCmdExe, cliArgs, {
      env: process.env,
      cwd: projectRoot,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: String(stdout || ''), stderr: String(stderr || '') };
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

function buildInspectAndCapturePy({ reportPath, mapPath = '', capture = false }) {
  return `import json, os, sys
import unreal

def find_map(preferred):
    if preferred and unreal.EditorAssetLibrary.does_asset_exist(preferred):
        return preferred
    for c in ["/Game/Maps/Lvl_NeonVice", "/Game/ThirdPerson/Lvl_ThirdPerson", "/Game/VehicleTemplate/Maps/Lvl_VehicleBasic"]:
        if unreal.EditorAssetLibrary.does_asset_exist(c):
            return c
    return None

def capture_views(out_dir, player_loc):
    world = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem).get_editor_world()
    if not world:
        return []
    rt = unreal.RenderingLibrary.create_render_target2d(world, 960, 540, unreal.TextureRenderTargetFormat.RTF_RGBA8)
    look_center = unreal.Vector(player_loc.x + 500.0, player_loc.y, player_loc.z + 180.0)
    views = [
        ("shot_01_player_view.png", unreal.Vector(player_loc.x - 450.0, player_loc.y, player_loc.z + 240.0), look_center),
        ("shot_02_street_level.png", unreal.Vector(player_loc.x + 1200.0, player_loc.y - 900.0, player_loc.z + 320.0), look_center),
        ("shot_03_city_overview.png", unreal.Vector(player_loc.x - 1800.0, player_loc.y - 1800.0, player_loc.z + 2200.0), look_center),
        ("shot_04_landmark_closeup.png", unreal.Vector(player_loc.x + 1600.0, player_loc.y + 1200.0, player_loc.z + 750.0), look_center),
    ]
    actor_sub = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    captured = []
    cap_actor = actor_sub.spawn_actor_from_class(unreal.SceneCapture2D, unreal.Vector(0, 0, 200))
    try:
        comp = cap_actor.capture_component2d
        comp.texture_target = rt
        comp.capture_source = unreal.SceneCaptureSource.SCS_FINAL_COLOR_LDR
        for fname, loc, target in views:
            rot = unreal.MathLibrary.find_look_at_rotation(loc, target)
            cap_actor.set_actor_location_and_rotation(loc, rot, False, True)
            comp.capture_scene()
            unreal.RenderingLibrary.export_render_target(world, rt, out_dir, fname)
            if os.path.isfile(os.path.join(out_dir, fname)):
                captured.append("visual-qa/" + fname)
    finally:
        if cap_actor:
            actor_sub.destroy_actor(cap_actor)
    return captured

def main():
    project_dir = unreal.Paths.project_dir()
    out_dir = os.path.join(project_dir, "visual-qa")
    os.makedirs(out_dir, exist_ok=True)
    m = find_map(${JSON.stringify(mapPath)})
    if m:
        unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(m)
    actor_sub = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    actors = actor_sub.get_all_level_actors() if actor_sub else []
    overlaps = []
    buildings = [a for a in actors if "Building" in a.get_actor_label() or "Tower" in a.get_actor_label()]
    bounds_list = []
    for actor in buildings:
        origin, extent = actor.get_actor_bounds(only_colliding_components=False)
        if extent.x > 0.1 and extent.y > 0.1:
            bounds_list.append((actor.get_actor_label(), origin, extent))
    for i in range(len(bounds_list)):
        n1, o1, e1 = bounds_list[i]
        for j in range(i + 1, len(bounds_list)):
            n2, o2, e2 = bounds_list[j]
            ox = min(o1.x + e1.x, o2.x + e2.x) - max(o1.x - e1.x, o2.x - e2.x)
            oy = min(o1.y + e1.y, o2.y + e2.y) - max(o1.y - e1.y, o2.y - e2.y)
            if ox > 50.0 and oy > 50.0:
                overlaps.append({"a": n1, "b": n2, "overlapCm": [round(ox, 1), round(oy, 1)]})
    player_starts = [a for a in actors if isinstance(a, unreal.PlayerStart)]
    has_pp = any(isinstance(a, unreal.PostProcessVolume) for a in actors)
    player_loc = player_starts[0].get_actor_location() if player_starts else unreal.Vector(0, 0, 120)
    shots = capture_views(out_dir, player_loc) if ${capture ? 'True' : 'False'} else []
    report = {
        "ok": len(overlaps) == 0 and len(player_starts) > 0 and (not ${capture ? 'True' : 'False'} or len(shots) > 0),
        "mapLoaded": m,
        "actorCount": len(actors),
        "buildingCount": len(bounds_list),
        "hasPlayerStart": len(player_starts) > 0,
        "hasPostProcessVolume": has_pp,
        "buildingOverlaps": overlaps,
        "screenshots": shots,
    }
    os.makedirs(os.path.dirname(${JSON.stringify(reportPath)}), exist_ok=True)
    with open(${JSON.stringify(reportPath)}, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

if __name__ == "__main__":
    main()
`;
}

async function handleStatus(args) {
  const ue = detectLocalUnreal();
  if (!ue.found) return { isError: true, data: { ok: false, error: '未检测到本机 Unreal Engine 5。' } };
  const projectRoot = args.projectPath || DEFAULT_PROJECT_PATH ? resolveProjectRoot(args) : null;
  const proj = projectRoot ? await detectUnrealProject(projectRoot) : null;
  if (projectRoot && !proj) {
    return { isError: true, data: { ok: false, error: `目录内未找到 .uproject 文件：${projectRoot}` } };
  }
  return {
    isError: false,
    data: {
      ok: true,
      engineVersion: ue.version,
      engineRoot: ue.engineRoot,
      editorCmdExe: ue.editorCmdExe,
      project: proj,
    },
  };
}

async function withEphemeralUeCopy(projectRoot, fn) {
  const probeDir = await mkdtemp(path.join(os.tmpdir(), 'tf-uemcp-ws-'));
  const skipTop = new Set(['.git', 'node_modules', 'Saved', 'Intermediate', 'DerivedDataCache', 'Binaries', '.vs'].map(n => path.resolve(projectRoot, n)));
  let links = null;
  try {
    const manifest = await readProjectManifest(projectRoot);
    links = await syncExternalAssetJunctions(projectRoot, probeDir, manifest?.externalAssets);
    await cp(projectRoot, probeDir, {
      recursive: true,
      filter: src => !skipTop.has(path.resolve(src)) && !links.skipResolvedPaths.has(path.resolve(src)),
    });
    await links.remount();
    const out = await fn(probeDir);
    const srcQa = path.join(probeDir, 'visual-qa');
    if (existsSync(srcQa)) {
      const dstQa = path.join(projectRoot, 'visual-qa');
      await mkdir(dstQa, { recursive: true });
      const entries = await readdir(srcQa, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (!ent.isFile() || !/\.(?:png|json)$/iu.test(ent.name)) continue;
        await cp(path.join(srcQa, ent.name), path.join(dstQa, ent.name), { force: true }).catch(() => {});
      }
    }
    return out;
  } finally {
    await links?.cleanup?.().catch(() => {});
    await unlinkNestedJunctions(probeDir).catch(() => {});
    await rm(probeDir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

async function runProjectVerifyScriptIfPresent(probeDir, uprojectPath) {
  const projectScript = path.join(probeDir, 'Scripts', 'ue_verify_and_capture.py');
  if (!existsSync(projectScript)) return null;
  const ue = detectLocalUnreal();
  if (!ue.found || !ue.editorCmdExe) throw new Error('未检测到本机 Unreal Engine 5（UnrealEditor-Cmd.exe）。');
  const cliArgs = [
    uprojectPath,
    `-ExecutePythonScript=${projectScript}`,
    '-RenderOffscreen',
    '-unattended', '-nop4', '-nosplash',
  ];
  await execFileAsync(ue.editorCmdExe, cliArgs, {
    env: process.env,
    cwd: probeDir,
    windowsHide: true,
    timeout: 420_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const reportPath = path.join(probeDir, 'visual-qa', 'ue-verify-report.json');
  return existsSync(reportPath) ? JSON.parse(await readFile(reportPath, 'utf8')) : null;
}

async function newestMtimeInDirs(rootDir, relDirs) {
  let newest = 0;
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile()) {
        const st = await stat(full).catch(() => null);
        if (st && st.mtimeMs > newest) newest = st.mtimeMs;
      }
    }
  }
  for (const name of await readdir(rootDir)) {
    if (/\.uproject$/iu.test(name)) newest = Math.max(newest, (await stat(path.join(rootDir, name))).mtimeMs);
  }
  for (const rel of relDirs) {
    const abs = path.join(rootDir, rel);
    if (existsSync(abs)) await walk(abs);
  }
  return newest;
}

async function matchesProjectHead(projectRoot, commitSha) {
  try {
    return await projectHead(projectRoot) === commitSha;
  } catch {
    // A standalone export has no Git history. Fail closed for unreadable repositories.
    for (let dir = path.resolve(projectRoot); ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, '.git'))) return false;
      if (dir === path.dirname(dir)) return true;
    }
  }
}

function validProjectReport(parsed, args) {
  return parsed?.ok === true && parsed.performance?.ok !== false && parsed.perf?.ok !== false
    && (!args.mapPath || parsed.mapPath === args.mapPath);
}

async function projectHead(projectRoot) {
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: projectRoot, windowsHide: true, timeout: 10000,
  });
  return stdout.trim();
}

export async function stampReportCommitSha(projectRoot, reportPath) {
  const temp = reportPath + '.' + randomUUID() + '.tmp';
  try {
    const parsed = JSON.parse(await readFile(reportPath, 'utf8'));
    if (parsed?.ok !== true || parsed.commitSha) return;
    const commitSha = await projectHead(projectRoot);
    await writeFile(temp, JSON.stringify({ ...parsed, commitSha }), { flag: 'wx' });
    await rename(temp, reportPath);
  } catch {
    // A standalone export or read-only workspace can still return the live inspection.
    await unlink(temp).catch(() => {});
  }
}

async function freshJson(root, name, maxAgeMs, srcMtime) {
  const file = path.join(root, 'visual-qa', name);
  const st = await stat(file).catch(() => null);
  if (!st || Date.now() - st.mtimeMs > maxAgeMs || st.mtimeMs < srcMtime) return null;
  return JSON.parse(await readFile(file, 'utf8'));
}

async function runtimeEvidence(root, maxAgeMs, srcMtime) {
  const report = await freshJson(root, 'runtime-proof.json', maxAgeMs, srcMtime);
  if (report?.ok !== true || report.buildOk !== true || report.bootOk !== true ||
      report.visualFallback?.ok === false || !report.commitSha || !await matchesProjectHead(root, report.commitSha)) return null;
  const vqa = await collectVisualQaEvidence(root);
  if (!vqa.ok || !vqa.screenshots.length || vqa.screenshots.some(shot => !shot.sampled)) return null;
  const polishConfig = { enabled: true, forbidShadowCrush: false, maxHyperSatRatio: 1 };
  return evaluateApiTestVisualGate(vqa, { polishConfig }).ok ? { report, vqa } : null;
}

export async function readFreshProjectReport(projectRoot, maxAgeMs = 600_000, args = {}) {
  if (typeof maxAgeMs === 'object') {
    args = maxAgeMs;
    maxAgeMs = 600_000;
  }
  const srcMtime = await newestMtimeInDirs(projectRoot, ['Source', 'Plugins', 'Content/Maps', 'Scripts', 'Content/Art', 'Config']);
  try {
    const parsed = await freshJson(projectRoot, 'ue-verify-report.json', maxAgeMs, srcMtime);
    if (parsed && !validProjectReport(parsed, args)) return null;
    if (parsed && await matchesProjectHead(projectRoot, parsed.commitSha)) {
      const vqa = await collectVisualQaEvidence(projectRoot);
      return vqa.ok ? { report: parsed, vqa } : null;
    }
    if (args.mapPath || parsed?.commitSha) return null;
    return await runtimeEvidence(projectRoot, maxAgeMs, srcMtime);
  } catch {
    return null;
  }
}

const sessions = new Map();
let pendingInspection = Promise.resolve();

async function openSession(projectRoot, proj, manifest) {
  if (!manifest?.buildCache?.persistentStage) {
    const daemon = await createDaemon(projectRoot);
    return { daemon, unchanged: () => true, stop: daemon.stop };
  }

  // A hot editor holds the stage lease. Yield between requests to a waiting verifier.
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = withPersistentVerifyStage({ worktreePath: projectRoot, manifest, async fn(stage) {
    const daemon = await createDaemon(stage.stageDir);
    try {
      await buildStage(stage, proj, daemon);
      ready.resolve({ ...stage, daemon });
      return await release.promise;
    } finally {
      await daemon.stop();
    }
  } });
  done.catch(ready.reject);
  const session = await ready.promise;
  session.stop = async (ok = true) => {
    clearInterval(session.timer);
    release.resolve({ ok });
    await done;
  };
  session.timer = setInterval(() => {
    if (!session.contested() && Date.now() < session.deadline) return;
    clearInterval(session.timer);
    void serializeInspection(async () => {
      if (sessions.get(projectRoot) === session) {
        sessions.delete(projectRoot);
        await session.stop();
      }
    }).catch(() => process.stderr.write('UE stage cleanup failed\n'));
  }, 250);
  session.timer.unref();
  return session;
}

function serializeInspection(task) {
  const next = pendingInspection.then(task);
  pendingInspection = next.catch(() => undefined);
  return next;
}

async function buildStage(stage, proj, daemon) {
  const { stageDir, invalidation, verifying } = stage;
  const targetName = path.basename(proj.uprojectFile, '.uproject') + 'Editor';
  const dll = path.join(stageDir, 'Binaries/Win64/UnrealEditor-' + path.basename(proj.uprojectFile, '.uproject') + '.dll');
  if (existsSync(path.join(stageDir, 'Source')) && (invalidation.kind !== 'none' || !existsSync(dll))) {
    const build = await daemon.rebuild({ targetName });
    if (!build.ok) throw Error('UE build failed: ' + build.errorCode);
  }
  await verifying();
}

async function stopSessions() {
  const active = [...sessions.values()];
  sessions.clear();
  await Promise.all(active.map(session => session.stop()));
}

async function coldInspect(projectRoot, proj, fn, op) {
  const manifest = await readProjectManifest(projectRoot);
  if (manifest?.buildCache?.persistentStage !== true) {
    // Automation needs the project's compiled binaries, excluded from inspection copies.
    return op === 'run_automation_tests' ? fn(projectRoot) : withEphemeralUeCopy(projectRoot, fn);
  }
  return withPersistentVerifyStage({ worktreePath: projectRoot, manifest, async fn(stage) {
    await buildStage(stage, proj, await createDaemon(stage.stageDir));
    return fn(stage.stageDir);
  } });
}

async function inspectWorkspace(projectRoot, proj, op, args, fn) {
  const coldFallback = () => coldInspect(projectRoot, proj, fn, op);
  if (!isResidentUnrealEnabled(process.env)) return coldFallback();
  return serializeInspection(async () => {
    if (!sessions.has(projectRoot)) await stopSessions();
    let session = sessions.get(projectRoot);
    if (session && (session.contested?.() || !await session.unchanged())) {
      sessions.delete(projectRoot);
      await session.stop();
      session = null;
    }
    if (!session) {
      session = await openSession(projectRoot, proj, await readProjectManifest(projectRoot));
      sessions.set(projectRoot, session);
    }
    session.deadline = Date.now() + Number(process.env.TASKFLOW_UE_IDLE_TIMEOUT_SEC || 600) * 1000;
    try {
      const result = await session.daemon.send(op, args, {
        coldFallback: () => session.stageDir ? fn(session.stageDir) : coldFallback(),
      });
      await session.publish?.();
      if (result.ok === false) {
        sessions.delete(projectRoot);
        await session.stop(false);
      }
      return result;
    } catch (error) {
      sessions.delete(projectRoot);
      await session.stop(false);
      throw error;
    }
  });
}

function resolveResidentInspectOp(projectRoot, args, capture) {
  const useProjectVerify = !args.mapPath && existsSync(path.join(projectRoot, 'Scripts', 'ue_verify_and_capture.py'));
  if (useProjectVerify) return { op: 'run_named_scenario', args: { name: 'run_ue_verification' }, unwrap: true };
  return { op: capture ? 'capture_views' : 'inspect_level', args: { mapPath: args.mapPath, outputDir: 'visual-qa' }, unwrap: false };
}

async function stampInspection(projectRoot, startedAt) {
  const file = path.join(projectRoot, 'visual-qa', 'ue-verify-report.json');
  const st = await lstat(file).catch(() => null);
  // A generic map inspection may leave an unrelated old project report in place.
  if (st?.isFile() && st.mtimeMs >= startedAt) await stampReportCommitSha(projectRoot, file);
}

async function handleInspectOrCapture(args, capture) {
  const projectRoot = resolveProjectRoot(args);
  const proj = await detectUnrealProject(projectRoot);
  if (!proj) throw new Error(`未在 ${projectRoot} 找到 .uproject 文件。`);
  if (!args.forceRefresh) {
    const fresh = await readFreshProjectReport(projectRoot, args);
    if (fresh) {
      const ok = Boolean(fresh.report.ok && (!capture || fresh.vqa.ok));
      return {
        isError: !ok,
        data: { ...fresh.report, ...(capture ? { visualQa: fresh.vqa.manifest } : {}), ok, reusedFreshReport: true },
      };
    }
  }
  const plan = resolveResidentInspectOp(projectRoot, args, capture);
  const startedAt = Date.now();
  const rawReport = await inspectWorkspace(projectRoot, proj, plan.op, plan.args, async probeDir => {
    const probeUproj = path.join(probeDir, proj.uprojectFile);
    const fromProject = !args.mapPath && await runProjectVerifyScriptIfPresent(probeDir, probeUproj);
    if (fromProject) return fromProject;
    const reportPath = path.join(probeDir, 'visual-qa', capture ? 'ue-mcp-capture.json' : 'ue-mcp-inspect.json');
    await mkdir(path.dirname(reportPath), { recursive: true });
    await runUePythonInline({
      projectRoot: probeDir,
      uprojectPath: probeUproj,
      scriptSource: buildInspectAndCapturePy({ reportPath, mapPath: String(args.mapPath || ''), capture }),
      renderOffscreen: capture,
    });
    if (!existsSync(reportPath)) throw new Error('UE5 MCP 脚本未输出验收报告。');
    return JSON.parse(await readFile(reportPath, 'utf8'));
  });
  return finishInspection(projectRoot, plan, rawReport, capture, startedAt);
}

async function finishInspection(projectRoot, plan, rawReport, capture, startedAt) {
  const report = plan.unwrap && rawReport?.result && typeof rawReport.result === 'object' ? rawReport.result : rawReport;
  const vqa = capture ? await collectVisualQaEvidence(projectRoot) : null;
  const ok = Boolean(report.ok && (!vqa || vqa.ok));
  if (ok) await stampInspection(projectRoot, startedAt);
  return { isError: !ok, data: { ...report, ...(vqa ? { visualQa: vqa.manifest } : {}), ok } };
}

async function handleImportAsset(args) {
  const projectRoot = resolveProjectRoot(args);
  const proj = await detectUnrealProject(projectRoot);
  if (!proj) throw new Error(`未在 ${projectRoot} 找到 .uproject 文件。`);
  const srcAbs = resolveInsideProject(projectRoot, args.sourcePath);
  if (!existsSync(srcAbs)) throw new Error(`待导入资产不存在：${args.sourcePath}`);
  const destPath = String(args.destinationPath || '/Game/Art/Models').trim();
  const assetName = String(args.assetName || path.basename(srcAbs, path.extname(srcAbs))).replace(/[^\w-]/gu, '_');
  const reportPath = path.join(projectRoot, 'visual-qa', 'ue-mcp-import.json');
  const py = `import json, os, unreal
task = unreal.AssetImportTask()
task.filename = ${JSON.stringify(srcAbs)}
task.destination_path = ${JSON.stringify(destPath)}
task.destination_name = ${JSON.stringify(assetName)}
task.replace_existing = True
task.automated = True
task.save = True
if task.filename.lower().endswith(".fbx"):
    opts = unreal.FbxImportUI()
    opts.import_mesh = True
    opts.import_materials = True
    opts.import_textures = True
    opts.static_mesh_import_data.combine_meshes = True
    task.options = opts
unreal.AssetToolsHelpers.get_asset_tools().import_asset_tasks([task])
paths = list(task.imported_object_paths or [])
os.makedirs(os.path.dirname(${JSON.stringify(reportPath)}), exist_ok=True)
with open(${JSON.stringify(reportPath)}, "w", encoding="utf-8") as f:
    json.dump({"ok": len(paths) > 0, "importedPaths": paths}, f, indent=2)
`;
  await runUePythonInline({ projectRoot, uprojectPath: proj.uprojectPath, scriptSource: py, renderOffscreen: false });
  const report = existsSync(reportPath) ? JSON.parse(await readFile(reportPath, 'utf8')) : { ok: false, importedPaths: [] };
  return { isError: !report.ok, data: report };
}

async function handleRunPython(args) {
  const projectRoot = resolveProjectRoot(args);
  const proj = await detectUnrealProject(projectRoot);
  if (!proj) throw new Error(`未在 ${projectRoot} 找到 .uproject 文件。`);
  const cleanRel = String(args.scriptPath || '').replace(/\\/gu, '/').replace(/^\/+/u, '');
  if (!/^Scripts\/[\w./-]+\.py$/iu.test(cleanRel)) {
    throw new Error('unreal.run_python 仅允许执行工程内 Scripts/*.py 脚本。');
  }
  const absScript = resolveInsideProject(projectRoot, cleanRel);
  if (!existsSync(absScript)) throw new Error(`脚本不存在：${cleanRel}`);
  if (isResidentUnrealEnabled(process.env)) {
    return withEphemeralUeCopy(projectRoot, dir => runColdPython(dir, proj.uprojectFile, cleanRel, args));
  }
  return runColdPython(projectRoot, proj.uprojectFile, cleanRel, args);
}

async function runColdPython(projectRoot, uprojectFile, cleanRel, args) {
  const ue = detectLocalUnreal();
  if (!ue.found || !ue.editorCmdExe) throw new Error('未检测到本机 Unreal Engine 5。');
  const cliArgs = [
    path.join(projectRoot, uprojectFile),
    `-ExecutePythonScript=${resolveInsideProject(projectRoot, cleanRel)}`,
    ...(args.renderOffscreen ? ['-RenderOffscreen'] : []),
    '-unattended', '-nop4', '-nosplash',
  ];
  const { stdout, stderr } = await execFileAsync(ue.editorCmdExe, cliArgs, {
    env: process.env,
    cwd: projectRoot,
    windowsHide: true,
    timeout: 420_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    isError: false,
    data: { ok: true, scriptPath: cleanRel, logTail: `${stdout}\n${stderr}`.slice(-1200) },
  };
}

function automationArgs({ filter, mapPath, reportPath, clearReport, timeoutSec = 240 }) {
  if (typeof filter !== 'string' || !/^[A-Za-z0-9_.*+-]{1,128}$/u.test(filter)) throw Error('Invalid automation filter');
  if (mapPath !== undefined && (typeof mapPath !== 'string' || !/^\/Game\/[\p{L}\p{N}_/]+(?:\.[\p{L}\p{N}_]+)?$/u.test(mapPath))) {
    throw Error('Invalid automation map');
  }
  if (!Number.isFinite(timeoutSec)) throw Error('Invalid automation timeout');
  if (reportPath !== undefined && (typeof reportPath !== 'string' || !/^(Saved|visual-qa)[\\/]/u.test(reportPath)
    || reportPath.split(/[\\/]/u).some(part => !part || part === '.' || part === '..' || part.includes(':')))) {
    throw Error('Invalid automation report path');
  }
  return { filter, mapPath, reportPath, clearReport, timeoutSec: Math.max(10, Math.min(420, timeoutSec)) };
}

async function checkedReportFile(root, name) {
  let file = root;
  for (const part of name.split(/[\\/]/u)) {
    file = path.join(file, part);
    const entry = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry?.isSymbolicLink()) throw Error('Linked automation report path');
  }
  return file;
}

async function coldAutomation(root, proj, { filter, mapPath, reportPath, clearReport, timeoutSec }) {
  const { editorCmdExe } = detectLocalUnreal(process.env, proj);
  if (!editorCmdExe) throw Error('UE editor unavailable');
  const file = reportPath && await checkedReportFile(root, reportPath);
  if (file && clearReport === true && existsSync(file)) await unlink(file);
  const started = Date.now();
  try {
    await execFileAsync(editorCmdExe, [path.join(root, proj.uprojectFile), ...(mapPath ? [mapPath] : []),
      '-ExecCmds=Automation RunTests ' + filter + '; Quit', '-unattended', '-nop4', '-nosplash', '-RenderOffscreen'],
    { cwd: root, windowsHide: true, timeout: timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    if (!error.killed) throw error;
    return { ok: false, error: 'automation_timeout', filter, durationMs: Date.now() - started };
  }
  const result = { ok: true, filter, durationMs: Date.now() - started, reportPath };
  if (!file) return result;
  try {
    const info = await stat(await checkedReportFile(root, reportPath));
    if (!info.isFile() || info.mtimeMs < started) throw Error('Missing fresh report');
    return { ...result, report: JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/u, '')) };
  } catch {
    return { ...result, ok: false, error: 'missing_report' };
  }
}

async function handleAutomation(args) {
  const params = automationArgs(args);
  const root = resolveProjectRoot(args);
  const proj = await detectUnrealProject(root);
  if (!proj) throw Error('Missing .uproject');
  const data = await inspectWorkspace(root, proj, 'run_automation_tests', params, dir => coldAutomation(dir, proj, params));
  return { isError: !data.ok, data };
}

async function dispatchTool(name, args = {}) {
  if (name === 'unreal.run_automation_tests') return handleAutomation(args);
  if (name === 'unreal.status') return handleStatus(args);
  if (name === 'unreal.inspect_level') return handleInspectOrCapture(args, false);
  if (name === 'unreal.capture_views') return handleInspectOrCapture(args, true);
  if (name === 'unreal.import_asset') return handleImportAsset(args);
  if (name === 'unreal.run_python') return handleRunPython(args);
  return { isError: true, data: { ok: false, error: `未知的 UE5 MCP 工具：${name}` } };
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

async function handleRequest(msg) {
  const { id, method, params } = msg || {};
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'initialize') {
    reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
    return;
  }
  if (method === 'ping') {
    reply(id, {});
    return;
  }
  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    try {
      const out = await dispatchTool(params?.name, params?.arguments || {});
      reply(id, {
        isError: Boolean(out.isError),
        content: [{ type: 'text', text: JSON.stringify(out.data, null, 2) }],
      });
    } catch (err) {
      reply(id, {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }],
      });
    }
    return;
  }
  replyError(id, -32601, `Method not found: ${method}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const running = new Set();
  rl.on('close', async () => {
    await Promise.allSettled(running);
    await serializeInspection(stopSessions);
  });
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => { rl.close(); process.stdin.pause(); });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return; }
    const request = handleRequest(parsed);
    running.add(request);
    void request.finally(() => running.delete(request));
  });
}
