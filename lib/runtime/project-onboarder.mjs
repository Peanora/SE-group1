import { existsSync, readdirSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './managed-process.mjs';
import { normalizeProjectManifest, readProjectManifest } from './project-manifest.mjs';
import { parseVerifyCommand } from '../agentic/workflow/brownfield-verification.mjs';
import { evaluateVerificationLevel } from '../agentic/workflow/verification-level.mjs';

async function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readTextSafe(filePath) {
  if (!existsSync(filePath)) return '';
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

function detectNodePackageManager(root) {
  if (existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function formatPkgScript(pm, name) {
  if (name === 'test') return `${pm} test`;
  return `${pm} run ${name}`;
}

function inspectNodeDependencies(pkg, frameworks) {
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const map = [
    ['react', 'React'],
    ['vue', 'Vue'],
    ['next', 'Next.js'],
    ['vite', 'Vite'],
    ['express', 'Express'],
    ['fastify', 'Fastify'],
    ['electron', 'Electron'],
    ['@tauri-apps/api', 'Tauri'],
    ['@playwright/test', 'Playwright'],
  ];
  for (const [dep, label] of map) {
    if (dep in deps && !frameworks.includes(label)) frameworks.push(label);
  }
  return deps;
}

function fillNodeScripts(scripts, pm, commands) {
  for (const [key, field] of [['build', 'build'], ['typecheck', 'typecheck'], ['test', 'test'], ['start', 'start']]) {
    if (scripts[key] && !commands[field]) commands[field] = formatPkgScript(pm, key);
  }
}

function inspectNodePackage(root, pkg, state) {
  const pm = detectNodePackageManager(root);
  state.packageManager = state.packageManager || pm;
  const deps = inspectNodeDependencies(pkg, state.frameworks);
  const hasTs = Boolean(deps.typescript || existsSync(path.join(root, 'tsconfig.json')));
  state.languages.push(hasTs ? 'typescript' : 'javascript');
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  fillNodeScripts(scripts, pm, state.commands);
  if (pkg.bin && !state.commands.cliEntry) state.archetypeHint = 'cli-tool';
  if (deps.vite && !state.staticDir && existsSync(path.join(root, 'dist'))) state.staticDir = 'dist';
}

async function inspectPythonFiles(root, state) {
  const reqText = await readTextSafe(path.join(root, 'requirements.txt'));
  const pyprojText = await readTextSafe(path.join(root, 'pyproject.toml'));
  const combined = `${reqText}\n${pyprojText}`.toLowerCase();
  if (!combined.trim() && !existsSync(path.join(root, 'setup.py'))) return;
  state.languages.push('python');
  if (!state.packageManager) state.packageManager = 'pip';
  if (combined.includes('fastapi')) state.frameworks.push('FastAPI');
  if (combined.includes('django')) state.frameworks.push('Django');
  if (combined.includes('flask')) state.frameworks.push('Flask');
  if (!state.commands.test && (combined.includes('pytest') || existsSync(path.join(root, 'pytest.ini')) || existsSync(path.join(root, 'tests')))) {
    state.commands.test = 'python -m pytest';
  }
  if (combined.includes('fastapi') && !state.commands.start && existsSync(path.join(root, 'src', 'main.py'))) {
    state.commands.start = 'uvicorn src.main:app --host 127.0.0.1 --port ${PORT:-8000}';
    state.commands.healthcheckPath = '/healthz';
  }
}

function hasUnrealProjectFile(root) {
  try {
    return readdirSync(root).some(name => /\.uproject$/iu.test(name));
  } catch {
    return false;
  }
}

function inspectCompiledAndExotic(root, state) {
  if (existsSync(path.join(root, 'go.mod'))) {
    state.languages.push('go');
    state.commands.test = state.commands.test || 'go test ./...';
  }
  if (existsSync(path.join(root, 'Cargo.toml'))) {
    state.languages.push('rust');
    state.commands.test = state.commands.test || 'cargo test';
  }
  if (existsSync(path.join(root, 'pom.xml'))) {
    state.languages.push('java');
    state.frameworks.push('Maven');
    state.commands.test = state.commands.test || 'mvn test';
  }
  if (existsSync(path.join(root, 'ProjectSettings', 'ProjectVersion.txt')) && existsSync(path.join(root, 'Assets'))) {
    state.languages.push('csharp');
    state.frameworks.push('Unity');
    state.archetypeHint = 'unity-game';
    state.unverifiedScopes.push('Unity 编辑器构建与玩法交互缺少通用自动验收探针');
  }
  if (hasUnrealProjectFile(root)) {
    state.languages.push('cpp', 'python');
    state.frameworks.push('Unreal Engine 5');
    state.archetypeHint = 'unreal-game';
    if (existsSync(path.join(root, 'scripts', 'run-unreal-verify.mjs'))) {
      state.commands.test = state.commands.test || 'node scripts/run-unreal-verify.mjs';
    }
  }
  if (existsSync(path.join(root, 'AndroidManifest.xml')) || existsSync(path.join(root, 'app', 'build.gradle'))) {
    state.frameworks.push('Android');
    state.archetypeHint = 'android-app';
    state.unverifiedScopes.push('Android 真机/模拟器交互验收需要额外 SDK 与模拟器环境');
  }
}

async function inspectSplitSubdirectories(root, state) {
  for (const sub of ['frontend', 'client', 'web', 'backend', 'server', 'api']) {
    const subDir = path.join(root, sub);
    if (!existsSync(subDir)) continue;
    const subPkg = await readJsonSafe(path.join(subDir, 'package.json'));
    if (subPkg) inspectNodePackage(subDir, subPkg, state);
    await inspectPythonFiles(subDir, state);
  }
}

function hasWebFrontendSignals(root, frameworks) {
  return frameworks.some(f => ['React', 'Vue', 'Vite', 'Next.js'].includes(f))
    || existsSync(path.join(root, 'public', 'index.html'))
    || existsSync(path.join(root, 'index.html'));
}

function hasWebBackendSignals(frameworks, commands) {
  return frameworks.some(f => ['Express', 'Fastify', 'FastAPI', 'Django', 'Flask'].includes(f))
    || Boolean(commands.start && !frameworks.includes('Electron'));
}

function resolveArchetypeAndEngines(root, state) {
  if (state.archetypeHint) {
    return { archetype: state.archetypeHint, engines: state.archetypeHint === 'cli-tool' ? ['cli'] : [] };
  }
  if (state.frameworks.includes('Electron') || state.frameworks.includes('Tauri')) {
    state.unverifiedScopes.push('桌面端窗口交互与安装包验收尚未接入通用桌面探针');
    return { archetype: 'desktop-app', engines: [] };
  }
  const hasFrontend = hasWebFrontendSignals(root, state.frameworks);
  const hasBackend = hasWebBackendSignals(state.frameworks, state.commands);
  if (existsSync(path.join(root, 'manifest.json')) && !hasBackend) return { archetype: 'browser-extension', engines: ['browser'] };
  if (hasFrontend && hasBackend) return { archetype: 'web-fullstack', engines: ['http', 'browser'] };
  if (hasFrontend) return { archetype: 'frontend-spa', engines: ['browser'] };
  if (hasBackend) return { archetype: 'api-service', engines: ['http'] };
  if (state.languages.some(lang => ['python', 'javascript', 'typescript'].includes(lang))) return { archetype: 'cli-tool', engines: ['cli'] };
  return { archetype: 'generic-repo', engines: [] };
}

function resolveProcessInvocation(parsed) {
  if (parsed.useShell && process.platform === 'win32') {
    return { exe: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', parsed.executable, ...parsed.args] };
  }
  return { exe: parsed.executable, args: parsed.args };
}

/** @param {string} cwd @param {string} command @param {any} [opts] */
async function runSafeShellStep(cwd, command, opts = {}) {
  const { runCommand = null, signal = null, timeoutMs = 45_000 } = opts;
  const parsed = parseVerifyCommand(command);
  if (!parsed.ok) return { ok: false, error: parsed.error || `不支持的命令：${command}` };
  if (runCommand) {
    const out = await runCommand(parsed.executable, parsed.args, { cwd, command, signal });
    return { ok: out.exitCode === 0, error: out.exitCode === 0 ? null : (out.stderr || out.stdout || `exit ${out.exitCode}`) };
  }
  const { exe, args } = resolveProcessInvocation(parsed);
  const result = await runProcess(exe, args, { cwd, env: { ...process.env, CI: '1' }, signal, timeoutMs });
  const ok = result.exitCode === 0 && result.terminationConfirmed;
  const errMsg = ok ? null : String(result.stderr || result.stdout || `退出码 ${result.exitCode}`).slice(0, 400);
  return { ok, error: errMsg };
}

async function executeOnboardingDryRun(root, commands, options) {
  const dryRun = { checkedAt: new Date().toISOString(), buildOk: null, buildError: null, testOk: null, testError: null, startVerified: null };
  if (commands.build) {
    const b = await runSafeShellStep(root, commands.build, options);
    dryRun.buildOk = b.ok;
    dryRun.buildError = b.error;
  }
  if (commands.test) {
    const t = await runSafeShellStep(root, commands.test, options);
    dryRun.testOk = t.ok;
    dryRun.testError = t.error;
  }
  return dryRun;
}

function mergeListUnique(base, extra) {
  return [...new Set([...(base || []), ...(extra || [])])];
}

function mergeAdvisory(base, advisory) {
  if (!advisory || typeof advisory !== 'object') return base;
  const advCmd = advisory.commands && typeof advisory.commands === 'object' ? advisory.commands : {};
  const commands = { ...base.commands };
  for (const key of ['build', 'test', 'start']) {
    if (!commands[key] && advCmd[key]) commands[key] = advCmd[key];
  }
  if (advCmd.healthcheckPath) commands.healthcheckPath = advCmd.healthcheckPath;
  return {
    ...base,
    commands,
    localOrigins: mergeListUnique(base.localOrigins, advisory.localOrigins),
    unverifiedScopes: mergeListUnique(base.unverifiedScopes, advisory.unverifiedScopes),
  };
}

async function buildInitialScanState(root) {
  const entries = await readdir(root).catch(() => []);
  const state = {
    languages: [],
    frameworks: [],
    packageManager: null,
    archetypeHint: null,
    staticDir: existsSync(path.join(root, 'public', 'index.html')) ? 'public' : null,
    commands: { install: null, build: null, typecheck: null, test: null, start: null, cliEntry: null, healthcheckPath: '/' },
    localOrigins: [],
    unverifiedScopes: [],
    hasDockerfile: entries.includes('Dockerfile'),
    hasGit: existsSync(path.join(root, '.git')),
  };
  const rootPkg = await readJsonSafe(path.join(root, 'package.json'));
  if (rootPkg) inspectNodePackage(root, rootPkg, state);
  await inspectPythonFiles(root, state);
  inspectCompiledAndExotic(root, state);
  await inspectSplitSubdirectories(root, state);
  return { state, rootPkg };
}

/**
 * Automatically inspect any local project directory, discover stack & commands,
 * dry-run safe build/test commands when requested, and produce an honest manifest.
 * @param {string} repoRoot
 * @param {any} [options]
 */
export async function onboardProject(repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  const existing = await readProjectManifest(root);
  const { state, rootPkg } = await buildInitialScanState(root);
  const { archetype, engines } = resolveArchetypeAndEngines(root, state);

  let draft = normalizeProjectManifest({
    name: rootPkg?.name || path.basename(root),
    archetype,
    languages: state.languages,
    frameworks: state.frameworks,
    packageManager: state.packageManager,
    staticDir: state.staticDir,
    localOrigins: state.localOrigins,
    commands: state.commands,
    capabilities: {
      gitWorktree: state.hasGit,
      nativeStart: Boolean(state.commands.start || state.staticDir),
      dockerRequired: false,
      supportsBrowserE2e: engines.includes('browser'),
      supportsStageCoordination: state.hasGit && Boolean(state.commands.test || state.commands.build || engines.length > 0),
      verificationEngines: engines,
    },
    unverifiedScopes: state.unverifiedScopes,
    source: existing ? 'project_file' : 'onboarded',
  });

  if (existing) draft = normalizeProjectManifest({ ...draft, ...existing, commands: { ...draft.commands, ...existing.commands } });
  if (options.advisoryProfile) draft = normalizeProjectManifest(mergeAdvisory(draft, options.advisoryProfile));

  if (!draft.commands.test) {
    draft.unverifiedScopes = [...new Set([...draft.unverifiedScopes, '未发现可直接执行的自动化测试命令（停留在 L1 通用执行）'])];
  }
  if (options.dryRun) {
    draft.dryRun = await executeOnboardingDryRun(root, draft.commands, options);
    if (draft.dryRun.buildOk === false) draft.unverifiedScopes.push(`构建干跑失败：${draft.dryRun.buildError}`);
    if (draft.dryRun.testOk === false) draft.unverifiedScopes.push(`测试干跑失败：${draft.dryRun.testError}`);
  }

  const verificationLevel = evaluateVerificationLevel({ projectManifest: draft });
  return {
    manifest: draft,
    verificationLevel,
    hasProjectManifestFile: Boolean(existing),
    hasDockerfile: state.hasDockerfile,
  };
}
