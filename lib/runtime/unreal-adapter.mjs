import { buildUnrealCppScaffold, createUprojectDocument, validateUnrealProjectName } from './unreal-cpp-scaffold.mjs';
import { detectUnrealToolchain } from './unreal-toolchain.mjs';
import { detectDefaultExternalAssetPool } from './external-asset-pool.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const UNREAL_MCP_SCRIPT = fileURLToPath(new URL('../../scripts/unreal-mcp-server.mjs', import.meta.url));
export const localUnrealId = 'taskflow-local-unreal';

export function localUnrealServer(repoPath = '') {
  const args = [UNREAL_MCP_SCRIPT];
  if (repoPath && path.isAbsolute(repoPath)) args.push('--project-path', path.resolve(repoPath));
  return {
    id: localUnrealId,
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args,
  };
}

const UNREAL_INTENT_RE = /\b(?:unreal(?:\s+engine)?(?:\s*5)?|ue5|ue\s*5\.\d+)\b|虚幻引擎|虚幻\s*5/iu;

export function unrealIntent(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (/不用\s*(?:unreal|ue5|虚幻)/iu.test(text)) return null;
  if (!UNREAL_INTENT_RE.test(text)) return null;
  if (/飙车|载具|赛车|开放世界|GTA|vehicle|car|driving/iu.test(text)) return 'vehicle';
  return 'thirdperson';
}

function scanUnrealSubdirs(parent, roots) {
  let dirs = [];
  try { dirs = readdirSync(parent, { withFileTypes: true }); } catch { return; }
  for (const d of dirs) {
    if (!d.isDirectory() || !/^UE_5\.\d+/iu.test(d.name)) continue;
    const first = path.join(parent, d.name);
    roots.push(first);
    let nested = [];
    try { nested = readdirSync(first, { withFileTypes: true }); } catch { continue; }
    for (const sub of nested) {
      if (sub.isDirectory() && /^UE_5\.\d+/iu.test(sub.name)) roots.push(path.join(first, sub.name));
    }
  }
}

function candidateUnrealRoots(env = process.env) {
  const roots = [];
  for (const key of ['UNREAL_ENGINE_ROOT', 'UE_ROOT']) {
    if (env[key]) {
      const root = String(env[key]).trim();
      roots.push(root);
      scanUnrealSubdirs(root, roots);
    }
  }
  const parents = process.platform === 'win32'
    ? [
      'E:\\Epic Games',
      'E:\\Tools\\Epic Games',
      'D:\\Epic Games',
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Epic Games'),
    ]
    : ['/Users/Shared/Epic Games', '/opt/unreal-engine'];
  for (const parent of parents) {
    if (existsSync(parent)) scanUnrealSubdirs(parent, roots);
  }
  return [...new Set(roots)];
}

function engineVersionAt(root) {
  try {
    const doc = JSON.parse(readFileSync(path.join(root, 'Engine', 'Build', 'Build.version'), 'utf8'));
    return [doc.MajorVersion, doc.MinorVersion].join('.');
  } catch { return '5.x'; }
}

function buildUnrealEntry(engineRoot) {
  const binDir = path.join(engineRoot, 'Engine', 'Binaries', process.platform === 'win32' ? 'Win64' : 'Linux');
  const editorExe = path.join(binDir, process.platform === 'win32' ? 'UnrealEditor.exe' : 'UnrealEditor');
  const editorCmdExe = path.join(binDir, process.platform === 'win32' ? 'UnrealEditor-Cmd.exe' : 'UnrealEditor-Cmd');
  if (!existsSync(editorCmdExe) && !existsSync(editorExe)) return null;
  const verMatch = /UE_(5\.\d+(?:\.\d+)?)/iu.exec(path.basename(engineRoot));
  return {
    found: true,
    version: verMatch ? verMatch[1] : engineVersionAt(engineRoot),
    engineRoot,
    editorExe: existsSync(editorExe) ? editorExe : null,
    editorCmdExe: existsSync(editorCmdExe) ? editorCmdExe : editorExe,
    templatesDir: path.join(engineRoot, 'Templates'),
  };
}

export function detectLocalUnreal(env = process.env, { engineAssociation = null } = {}) {
  const matches = entry => !engineAssociation || entry?.version === engineAssociation || entry?.version === engineAssociation.split(".").slice(0, 2).join(".");
  const pinnedExe = String(env.UE_EDITOR_PATH || '').trim();
  if (pinnedExe && existsSync(pinnedExe)) {
    const engineRoot = path.resolve(pinnedExe, '..', '..', '..', '..');
    const pinned = buildUnrealEntry(engineRoot) || {
      found: true,
      version: '5.x',
      engineRoot,
      editorExe: pinnedExe,
      editorCmdExe: pinnedExe,
      templatesDir: path.join(engineRoot, 'Templates'),
    };
    if (matches(pinned)) return pinned;
  }
  const found = candidateUnrealRoots(env)
    .map(buildUnrealEntry)
    .filter(Boolean)
    .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
  return found.find(matches) || {
    found: false,
    version: null,
    engineRoot: null,
    editorExe: null,
    editorCmdExe: null,
    templatesDir: null,
  };
}

export async function detectUnrealProject(root) {
  if (!root || !existsSync(root)) return null;
  let entries = [];
  try { entries = readdirSync(root); } catch { return null; }
  const uproject = entries.find(name => /\.uproject$/iu.test(name));
  if (!uproject) return null;
  const abs = path.join(root, uproject);
  let parsed = null;
  try { parsed = JSON.parse(await readFile(abs, 'utf8')); } catch { parsed = {}; }
  return {
    uprojectFile: uproject,
    uprojectPath: abs,
    engineAssociation: String(parsed?.EngineAssociation || '5.x'),
    plugins: Array.isArray(parsed?.Plugins) ? parsed.Plugins.map(p => p?.Name).filter(Boolean) : [],
  };
}

export function buildUnrealVerifyArtifacts(uprojectFile) {
  const pythonScript = `import json, os, sys
import unreal

def capture_views(out_dir, player_loc):
    world = unreal.EditorLevelLibrary.get_editor_world()
    if not world:
        return []
    rt = unreal.RenderingLibrary.create_render_target2d(world, 960, 540, unreal.TextureRenderTargetFormat.RTF_RGBA8)
    views = [
        ("shot_01_player_view.png", unreal.Vector(player_loc.x - 450.0, player_loc.y, player_loc.z + 220.0), unreal.Rotator(-12.0, 0.0, 0.0)),
        ("shot_02_street_level.png", unreal.Vector(player_loc.x + 800.0, player_loc.y - 600.0, player_loc.z + 280.0), unreal.Rotator(-10.0, 135.0, 0.0)),
        ("shot_03_city_overview.png", unreal.Vector(player_loc.x - 1800.0, player_loc.y - 1800.0, player_loc.z + 2600.0), unreal.Rotator(-42.0, 45.0, 0.0)),
        ("shot_04_landmark_closeup.png", unreal.Vector(player_loc.x, player_loc.y - 1400.0, player_loc.z + 750.0), unreal.Rotator(-18.0, 90.0, 0.0)),
    ]
    actor_sub = unreal.get_editor_subsystem(unreal.EditorActorSubsystem)
    captured = []
    cap_actor = actor_sub.spawn_actor_from_class(unreal.SceneCapture2D, unreal.Vector(0, 0, 200))
    try:
        comp = cap_actor.capture_component2d
        comp.texture_target = rt
        comp.capture_source = unreal.SceneCaptureSource.SCS_FINAL_COLOR_LDR
        for fname, loc, rot in views:
            cap_actor.set_actor_location_and_rotation(loc, rot, False, True)
            comp.capture_scene()
            unreal.RenderingLibrary.export_render_target(world, rt, out_dir, fname)
            fpath = os.path.join(out_dir, fname)
            if os.path.isfile(fpath):
                captured.append("visual-qa/" + fname)
    finally:
        if cap_actor:
            actor_sub.destroy_actor(cap_actor)
    return captured

def main():
    project_dir = unreal.Paths.project_dir()
    out_dir = os.path.join(project_dir, "visual-qa")
    os.makedirs(out_dir, exist_ok=True)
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
    has_player_start = len(player_starts) > 0
    has_post_process = any(isinstance(a, unreal.PostProcessVolume) for a in actors)
    player_loc = player_starts[0].get_actor_location() if has_player_start else unreal.Vector(0, 0, 120)
    screenshots = capture_views(out_dir, player_loc)
    report = {
        "ok": len(overlaps) == 0 and has_player_start and len(screenshots) > 0,
        "actorCount": len(actors),
        "buildingCount": len(bounds_list),
        "hasPlayerStart": has_player_start,
        "hasPostProcessVolume": has_post_process,
        "buildingOverlaps": overlaps,
        "screenshots": screenshots,
        "screenshotsDir": "visual-qa"
    }
    report_path = os.path.join(out_dir, "ue-verify-report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
    unreal.log("TASKFLOW_UE_VERIFY_REPORT=" + json.dumps(report, ensure_ascii=False))
    if not report["ok"]:
        sys.exit(1)

if __name__ == "__main__":
    main()
`;

  const runnerScript = `import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const uproject = path.join(root, ${JSON.stringify(uprojectFile)});
const pyScript = path.join(root, 'Scripts', 'ue_verify_and_capture.py');

${[scanUnrealSubdirs, candidateUnrealRoots, engineVersionAt, buildUnrealEntry, detectLocalUnreal].join("\n")}
const engineAssociation = JSON.parse(readFileSync(uproject, "utf8")).EngineAssociation;
const editorCmd = detectLocalUnreal(process.env, { engineAssociation }).editorCmdExe;
if (!editorCmd) {
  console.error('未检测到本机 Unreal Engine 5 (UnrealEditor-Cmd.exe)，请安装 UE5 或设置 UE_EDITOR_PATH。');
  process.exit(1);
}
if (!existsSync(uproject) || !existsSync(pyScript)) {
  console.error('缺少 .uproject 或 Scripts/ue_verify_and_capture.py。');
  process.exit(1);
}

const args = [uproject, '-ExecutePythonScript=' + pyScript, '-RenderOffscreen', '-unattended', '-nop4', '-nosplash'];
await execFileAsync(editorCmd, args, { cwd: root, windowsHide: true, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
const reportPath = path.join(root, 'visual-qa', 'ue-verify-report.json');
if (!existsSync(reportPath)) {
  console.error('UE5 验收脚本未输出 visual-qa/ue-verify-report.json。');
  process.exit(1);
}
const report = JSON.parse(await readFile(reportPath, 'utf8'));
console.log(JSON.stringify(report, null, 2));
if (!report.ok) process.exit(1);
`;

  return {
    'Scripts/ue_verify_and_capture.py': pythonScript,
    'scripts/run-unreal-verify.mjs': runnerScript,
  };
}

async function copyUnrealTemplates(targetDir, templatesDir, templateKind) {
  const names = templateKind === 'vehicle'
    ? ['TP_ThirdPersonBP', 'TP_VehicleAdvBP']
    : ['TP_ThirdPersonBP'];
  const used = [];
  for (const tplFolder of names) {
    const tplSrc = path.join(templatesDir || '', tplFolder);
    if (!existsSync(tplSrc)) continue;
    used.push(tplFolder);
    for (const sub of ['Content', 'Config']) {
      const from = path.join(tplSrc, sub);
      if (existsSync(from)) await cp(from, path.join(targetDir, sub), { recursive: true, force: false });
    }
  }
  return used;
}

function resolveMode(projectMode, toolchain, unrealInfo, projectName) {
  if (!['auto', 'cpp', 'blueprint'].includes(projectMode)) throw Error('无效的 projectMode');
  if (projectMode !== 'blueprint') {
    const build = (toolchain || detectUnrealToolchain({ engineAssociation: unrealInfo.version })).unrealBuild;
    if (build?.available && build.toolchainCompatible) projectMode = 'cpp';
    else if (projectMode === 'cpp') throw Error(build?.blockers?.join('，') || 'UE C++ 工具链不可用');
    else projectMode = 'blueprint';
  }
  if (projectMode === 'cpp') validateUnrealProjectName(projectName);
  return projectMode;
}

export async function bootstrapUnrealProject({
  targetDir,
  projectName = 'NeonCityUE5',
  templateKind = 'thirdperson',
  projectMode = 'blueprint', toolchain = null,
  unrealInfo = detectLocalUnreal(),
}) {
  if (!unrealInfo?.found) {
    throw new Error('未检测到本机 Unreal Engine 5，请先通过 Epic Games Launcher 安装 UE5（建议装至 E:\\Epic Games）。');
  }
  projectMode = resolveMode(projectMode, toolchain, unrealInfo, projectName);
  const safeName = String(projectName || 'NeonCityUE5').replace(/[^A-Za-z0-9_]/gu, '') || 'NeonCityUE5';
  await mkdir(targetDir, { recursive: true });
  const templatesUsed = await copyUnrealTemplates(targetDir, unrealInfo.templatesDir, templateKind);
  const uprojectFile = `${safeName}.uproject`;
  const options = { projectName: safeName, engineVersion: unrealInfo.version, projectMode };
  const projectFiles = projectMode === 'cpp' ? buildUnrealCppScaffold(options)
    : { [uprojectFile]: JSON.stringify(createUprojectDocument(options), null, 2) + '\n' };
  const verifyFiles = { ...projectFiles, ...buildUnrealVerifyArtifacts(uprojectFile) };
  for (const [rel, content] of Object.entries(verifyFiles)) {
    const abs = path.join(targetDir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  const externalAssets = await detectDefaultExternalAssetPool({ engine: 'unreal' });
  await mkdir(path.join(targetDir, '.taskflow'), { recursive: true });
  await writeFile(
    path.join(targetDir, '.taskflow', 'project.json'),
    JSON.stringify({
      version: 1,
      name: safeName,
      archetype: 'unreal-game',
      ...(externalAssets.length ? { externalAssets } : {}),
      visualPolish: { enabled: true, minPasses: 0, maxPasses: 3, forbidLightPollution: true },
      languages: ['cpp', 'python'],
      frameworks: ['Unreal Engine 5'],
      commands: { test: 'node scripts/run-unreal-verify.mjs' },
      mcpTools: [localUnrealId],
      mcpVerifiers: [
        { id: 'unreal-editor-ready', serverId: localUnrealId, tool: 'unreal.status', level: 'L2_ENGINEERING' },
        { id: 'unreal-level-clean', serverId: localUnrealId, tool: 'unreal.inspect_level', level: 'L2_ENGINEERING' },
        { id: 'unreal-visual-capture', serverId: localUnrealId, tool: 'unreal.capture_views', level: 'L2_ENGINEERING' },
      ],
    }, null, 2) + '\n',
    'utf8',
  );
  await writeFile(
    path.join(targetDir, '.gitignore'),
    'Content/ExternalAssets/\nBinaries/\nDerivedDataCache/\nIntermediate/\nSaved/\nvisual-qa/\n.vs/\n*.sln\n',
    'utf8',
  );
  if (!existsSync(path.join(targetDir, '.git'))) {
    await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: targetDir, windowsHide: true });
    await execFileAsync('git', ['add', '-A'], { cwd: targetDir, windowsHide: true });
    await execFileAsync('git', ['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@localhost', 'commit', '--no-gpg-sign', '-qm', `Initialize Unreal Engine 5 (${safeName}) project`], { cwd: targetDir, windowsHide: true });
  }
  return { uprojectFile, engineVersion: unrealInfo.version, templatesUsed, projectMode };
}

const initializingUnreal = new Set();

export async function bootstrapUnreal(repoPath, request) {
  const kind = unrealIntent(request);
  if (!kind || typeof repoPath !== 'string' || !path.isAbsolute(repoPath)) return false;
  const root = await realpath(repoPath).catch(() => null);
  if (!root || !(await lstat(root)).isDirectory()) return false;
  if (path.dirname(root) === root) return false;
  const key = root.toLowerCase();
  if (initializingUnreal.has(key)) return false;
  initializingUnreal.add(key);
  try {
    if ((await readdir(root)).length) return false;
    await bootstrapUnrealProject({
      targetDir: root,
      projectName: path.basename(root),
      templateKind: kind,
    });
    return true;
  } finally {
    initializingUnreal.delete(key);
  }
}
