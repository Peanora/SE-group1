import path from 'node:path';
import { minimalEnv, runProcess } from '../../runtime/managed-process.mjs';
import { readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { buildWorkspaceInDocker, runCommandInDocker } from '../../runtime/docker-runtime.mjs';
import { startStaticWebRuntime } from '../../runtime/static-web-runtime.mjs';
import { runBlenderAssetScript, verifyGodotProjectHeadless } from '../../runtime/blender-godot.mjs';
import { validateBrowserExtensionWorkspace } from '../acceptance/engines/extension-engine.mjs';
import { computeSourceHash, scrubHostPaths } from './workspace.mjs';
import { runCandidateNodeTests } from './self-check.mjs';

async function checkNativeJsAndJsonSyntax(workspace, files, signal) {
  const errors = [];
  let checked = 0;
  for (const file of files) {
    if (/\.json$/iu.test(file.path)) {
      checked += 1;
      try {
        JSON.parse(file.content);
      } catch (err) {
        errors.push({ file: file.path, error: err instanceof Error ? err.message : 'Invalid JSON' });
      }
      continue;
    }
    if (!/\.(?:mjs|cjs|js)$/u.test(file.path)) continue;
    checked += 1;
    const res = await runProcess(process.execPath, ['--check', path.join(workspace, file.path)], {
      cwd: workspace,
      env: minimalEnv({ PATH: process.env.PATH || '' }),
      timeoutMs: 10_000,
      maxOutputBytes: 32_768,
      signal,
    });
    if (res.exitCode !== 0 || res.terminationConfirmed !== true) {
      errors.push({ file: file.path, error: scrubHostPaths(res.stderr || res.stdout || 'Syntax error', workspace) });
    }
  }
  return { ok: errors.length === 0, checked, errors };
}

const SKIPPED_TESTS = Object.freeze({ ok: false, skipped: true, status: 'skipped', passed: 0, failed: 0, failures: [], terminationConfirmed: true });
const SKIPPED_SMOKE = Object.freeze({ ok: false, started: false, status: null, error: 'Skipped due to earlier check failure.', terminationConfirmed: true });

async function runStaticSmoke(workspace, staticDir) {
  let runtime = null;
  try {
    runtime = await startStaticWebRuntime({ workspace, staticDir });
    const res = await runtime.request({ path: '/' });
    const ok = res.status >= 200 && res.status < 400;
    return { ok, started: ok, status: res.status, error: ok ? null : `静态页首页返回 HTTP ${res.status}`, terminationConfirmed: true };
  } catch (err) {
    return { ok: false, started: false, status: null, error: scrubHostPaths(err?.message || 'Static smoke failed', workspace), terminationConfirmed: true };
  } finally {
    await runtime?.stop().catch(() => {});
  }
}

function presenceSmoke(ok, error) {
  return { ok, started: ok, status: ok ? 200 : null, error: ok ? null : error, terminationConfirmed: true };
}

async function runNativeSmokeForStack(workspace, stackProfile, files) {
  if (stackProfile.archetypeId === 'browser-extension') {
    const ext = await validateBrowserExtensionWorkspace(workspace);
    return presenceSmoke(ext.ok, ext.errors.join('；'));
  }
  if (stackProfile.runtimeAdapter === 'static-web') {
    return runStaticSmoke(workspace, stackProfile.commands?.staticDir || 'public');
  }
  if (stackProfile.runtimeAdapter === 'package-contract') {
    return presenceSmoke(files.some(f => f.path === 'package.json'), '缺少 package.json。');
  }
  if (stackProfile.runtimeAdapter === 'cli-process') {
    return presenceSmoke(files.some(f => f.path.startsWith('src/')), '缺少 CLI 入口文件（如 src/cli.mjs）。');
  }
  return presenceSmoke(true, null);
}

function normalizeMultiStackTests(rawTests) {
  const skipped = Boolean(rawTests?.skipped);
  const ok = skipped ? false : Boolean(rawTests?.ok);
  return {
    ...rawTests,
    skipped,
    ok,
    status: rawTests?.status ?? (skipped ? 'skipped' : (ok ? 'passed' : 'failed')),
    passed: Number(rawTests?.passed) || 0,
    failed: Number(rawTests?.failed) || 0,
    failures: Array.isArray(rawTests?.failures) ? rawTests.failures : [],
  };
}

async function ensureBlenderAssets(ctx, files) {
  const assetScript = files.find(f => f.path === 'tools/generate_assets.py');
  if (!assetScript) return null;
  const outDir = ctx.stackProfile?.stack?.id === 'godot4-3d-game'
    ? path.join(ctx.workspace, 'assets')
    : path.join(ctx.workspace, 'public', 'assets');
  const blenderRes = await runBlenderAssetScript({
    scriptPath: path.join(ctx.workspace, assetScript.path),
    outputDir: outDir,
    timeoutMs: 90_000,
    signal: ctx.combinedSignal,
  });
  if (blenderRes.ok) return null;
  const msg = blenderRes.error || blenderRes.stderr || 'Blender 资产生成失败';
  return {
    syntax: { ok: false, checked: files.length, errors: [{ file: assetScript.path, error: scrubHostPaths(msg, ctx.workspace) }] },
    tests: { ...SKIPPED_TESTS },
    smoke: { ...SKIPPED_SMOKE },
  };
}

async function runGodotNativeCheck(ctx, files) {
  const hasProject = files.some(f => f.path === 'project.godot');
  const hasMainScene = files.some(f => /\.tscn$/iu.test(f.path));
  if (!hasProject || !hasMainScene) {
    const missing = !hasProject ? 'project.godot' : 'scenes/Main.tscn';
    return {
      syntax: { ok: false, checked: files.length, errors: [{ file: missing, error: `缺少必需的 Godot 核心文件：${missing}。` }] },
      tests: { ...SKIPPED_TESTS },
      smoke: { ...SKIPPED_SMOKE },
    };
  }
  const blenderErr = await ensureBlenderAssets(ctx, files);
  if (blenderErr) return blenderErr;
  const godotRes = await verifyGodotProjectHeadless({
    projectPath: ctx.workspace,
    timeoutMs: 30_000,
    signal: ctx.combinedSignal,
  });
  const ok = Boolean(godotRes.ok);
  const message = scrubHostPaths(godotRes.error || godotRes.stderr || 'Godot headless check failed', ctx.workspace);
  return {
    syntax: { ok, checked: files.length, errors: ok ? [] : [{ file: 'project.godot', error: message }] },
    tests: {
      ok,
      skipped: false,
      status: ok ? 'passed' : 'failed',
      passed: ok ? 1 : 0,
      failed: ok ? 0 : 1,
      cases: [{ name: 'godot --headless --quit', passed: ok, skipped: false, durationMs: godotRes.durationMs || 0 }],
      failures: ok ? [] : [{ name: 'godot --headless --quit', message }],
      terminationConfirmed: true,
    },
    smoke: presenceSmoke(ok, message),
  };
}

async function runNativeMultiStackCheck(ctx, files) {
  if (ctx.stackProfile?.stack?.id === 'godot4-3d-game') {
    return runGodotNativeCheck(ctx, files);
  }
  const blenderErr = await ensureBlenderAssets(ctx, files);
  if (blenderErr) return blenderErr;
  const syntax = await checkNativeJsAndJsonSyntax(ctx.workspace, files, ctx.combinedSignal);
  if (!syntax.ok) return { syntax, tests: { ...SKIPPED_TESTS }, smoke: { ...SKIPPED_SMOKE } };
  const rawTests = ctx.runTests
    ? await ctx.runTests({ workspace: ctx.workspace, files, signal: ctx.combinedSignal })
    : await runCandidateNodeTests({ workspace: ctx.workspace, files, sandbox: null, signal: ctx.combinedSignal });
  return {
    syntax,
    tests: normalizeMultiStackTests(rawTests),
    smoke: await runNativeSmokeForStack(ctx.workspace, ctx.stackProfile, files),
  };
}

function dockerFailReport(file, error, checked) {
  return {
    syntax: { ok: false, checked, errors: [{ file, error }] },
    tests: { ...SKIPPED_TESTS },
    smoke: { ...SKIPPED_SMOKE },
  };
}

async function runDockerStep(ctx, stack, command) {
  if (!command) return { ok: true, stdout: '', stderr: '', durationMs: 0 };
  return runCommandInDocker({
    workspace: ctx.workspace, stack, command,
    networkEnabled: false, readOnlyRoot: false, writableWorkspace: true, signal: ctx.combinedSignal,
  });
}

function formatDockerError(res, fallback, workspace) {
  return scrubHostPaths(res.stderr || res.stdout || fallback, workspace);
}

function buildDockerTestsReport(unitCmd, unitRes, workspace) {
  const ok = unitRes.ok;
  return {
    ok,
    skipped: false,
    status: ok ? 'passed' : 'failed',
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    cases: [{ name: unitCmd, passed: ok, skipped: false, durationMs: unitRes.durationMs || 0 }],
    failures: ok ? [] : [{ name: unitCmd, message: formatDockerError(unitRes, 'Unit tests failed', workspace) }],
    terminationConfirmed: true,
  };
}

async function runDockerMultiStackCheck(ctx, files) {
  const stack = ctx.stackProfile.stack;
  const built = await buildWorkspaceInDocker({ workspace: ctx.workspace, stack, signal: ctx.combinedSignal });
  if (!built.ok) return dockerFailReport('build', formatDockerError(built, 'Docker build failed', ctx.workspace), files.length);
  const syntaxRes = await runDockerStep(ctx, stack, stack.commands?.syntaxCheck);
  if (!syntaxRes.ok) return dockerFailReport('syntax', formatDockerError(syntaxRes, 'Syntax check failed', ctx.workspace), files.length);
  const unitCmd = stack.commands?.unitTest || 'unit';
  const unitRes = await runDockerStep(ctx, stack, stack.commands?.unitTest);
  return {
    syntax: { ok: true, checked: files.length, errors: [] },
    tests: buildDockerTestsReport(unitCmd, unitRes, ctx.workspace),
    smoke: presenceSmoke(unitRes.ok, 'Unit tests failed.'),
  };
}

function diagnoseSelfCheckFailure(ctx, { syntax, tests, smoke }) {
  if (!syntax.ok) return 'Syntax or build check failed.';
  if (ctx.requireUnitTests && (tests.skipped || !tests.passed)) {
    return `Delivery requires runnable unit tests (${ctx.stackProfile.commands?.unitTest || 'unit tests'}).`;
  }
  if (!tests.ok) return 'Unit tests failed.';
  if (!smoke.ok) return smoke.error || 'Runtime smoke failed.';
  return null;
}

/**
 * Stack-aware self-check for non-legacy archetypes and multi-language stacks.
 */
export async function executeMultiStackSelfCheck(ctx) {
  const policy = ctx.filePolicy;
  const files = await readProjectFiles(ctx.workspace, policy);
  if (!files.length) return { ok: false, sourceHash: null, error: 'Workspace has no candidate files yet.' };
  try {
    validateProjectFiles(files, policy);
  } catch (cause) {
    return { ok: false, sourceHash: null, error: scrubHostPaths(cause?.message ?? 'Workspace validation failed.', ctx.workspace) };
  }
  const sourceHash = computeSourceHash(files, policy);
  const checks = ctx.stackProfile.effectiveRuntimeMode === 'docker'
    ? await runDockerMultiStackCheck(ctx, files)
    : await runNativeMultiStackCheck(ctx, files);

  const error = diagnoseSelfCheckFailure(ctx, checks);
  const ok = Boolean(!error && checks.tests.passed > 0);
  const report = { ok, sourceHash, ...checks, error };
  ctx.selfCheckHistory.push(report);
  ctx.lastSelfCheckHash = sourceHash;
  ctx.lastSelfCheckPassed = ok;
  return report;
}
