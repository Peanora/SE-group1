import { mergePlatformWindowsProof, evaluateRuntimeProof, readRuntimeProof, resolveRuntimeProofPolicy } from './runtime-proof.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { GIT_COMMIT_SHA_RE } from '../../core/contracts.mjs';
import { diffSinceCommit } from '../../runtime/git-worktree.mjs';

const execFileAsync = promisify(execFile);
const UNSAFE_SHELL_RE = /[;&|<>`$\r\n]/u;
const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9:_-]+$/u;
const SAFE_ARG_TOKEN_RE = /^[A-Za-z0-9._/@:=+,-]+$/u;

const STATIC_VERIFY_SPECS = Object.freeze({
  'python -m pytest': { executable: 'python', args: ['-m', 'pytest'], useShell: false },
  'python3 -m pytest': { executable: 'python3', args: ['-m', 'pytest'], useShell: false },
  'python -m unittest': { executable: 'python', args: ['-m', 'unittest'], useShell: false },
  'python3 -m unittest': { executable: 'python3', args: ['-m', 'unittest'], useShell: false },
  'go test': { executable: 'go', args: ['test'], useShell: false },
  'go test ./...': { executable: 'go', args: ['test', './...'], useShell: false },
  'cargo test': { executable: 'cargo', args: ['test'], useShell: false },
  'dotnet test': { executable: 'dotnet', args: ['test'], useShell: false },
  'gradle test': { executable: 'gradle', args: ['test'], useShell: false },
  './gradlew test': { executable: './gradlew', args: ['test'], useShell: false },
});

function canonicalizePath(targetPath) {
  if (!targetPath) return null;
  const abs = path.resolve(String(targetPath));
  if (!existsSync(abs)) return abs;
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function samePath(a, b) {
  const ca = canonicalizePath(a);
  const cb = canonicalizePath(b);
  if (!ca || !cb) return false;
  return process.platform === 'win32' ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

async function runGitSafe(cwd, args, timeoutMs = 15_000) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? 'git failed'),
    };
  }
}

function parseTokenizedArgs(cmd, prefixTokens) {
  const tokens = cmd.split(/\s+/u).slice(prefixTokens).filter(Boolean);
  return tokens.every(token => SAFE_ARG_TOKEN_RE.test(token)) ? tokens : null;
}

function parseNodeManagerCommand(cmd, pm, isWin) {
  const bin = isWin ? `${pm}.cmd` : pm;
  if (cmd === `${pm} test`) {
    return { ok: true, command: cmd, executable: bin, args: ['test'], useShell: isWin };
  }
  const runMatch = new RegExp(`^${pm}\\s+run\\s+([A-Za-z0-9:_-]+)$`, 'u').exec(cmd);
  if (runMatch && SAFE_SCRIPT_NAME_RE.test(runMatch[1])) {
    return { ok: true, command: cmd, executable: bin, args: ['run', runMatch[1]], useShell: isWin };
  }
  return null;
}

function parseNpxToolCommand(cmd, isWin) {
  const npxBin = isWin ? 'npx.cmd' : 'npx';
  const allowed = ['vitest', 'jest', 'tsc', 'playwright'];
  const tokens = cmd.split(/\s+/u).filter(Boolean);
  if (tokens[0] !== 'npx' || !allowed.includes(tokens[1])) return null;
  const rest = tokens.slice(1);
  if (!rest.every(token => SAFE_ARG_TOKEN_RE.test(token))) return null;
  return { ok: true, command: cmd, executable: npxBin, args: rest, useShell: isWin };
}

function parseNpmOrMavenCommand(cmd) {
  const isWin = process.platform === 'win32';
  for (const pm of ['npm', 'pnpm', 'yarn']) {
    const matched = parseNodeManagerCommand(cmd, pm, isWin);
    if (matched) return matched;
  }
  const npxMatched = parseNpxToolCommand(cmd, isWin);
  if (npxMatched) return npxMatched;
  if (cmd === 'mvn test') {
    return { ok: true, command: cmd, executable: isWin ? 'mvn.cmd' : 'mvn', args: ['test'], useShell: isWin };
  }
  return null;
}

function parsePythonModuleCommand(cmd) {
  const tokens = cmd.split(/\s+/u).filter(Boolean);
  if (tokens.length < 3 || !['python', 'python3'].includes(tokens[0]) || tokens[1] !== '-m') return null;
  if (!['pytest', 'unittest'].includes(tokens[2])) return null;
  const extra = tokens.slice(3);
  if (!extra.every(token => SAFE_ARG_TOKEN_RE.test(token))) {
    return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `不支持的 python 测试参数：${cmd}` };
  }
  return { ok: true, command: cmd, executable: tokens[0], args: ['-m', tokens[2], ...extra], useShell: false };
}

function parseDotnetTestCommand(cmd) {
  if (cmd !== 'dotnet test' && !cmd.startsWith('dotnet test ')) return null;
  const args = cmd === 'dotnet test' ? ['test'] : parseTokenizedArgs(cmd, 1);
  if (!args?.length) {
    return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `不支持的 dotnet test 参数：${cmd}` };
  }
  return { ok: true, command: cmd, executable: 'dotnet', args, useShell: false };
}

function parseDynamicCommand(cmd) {
  const pyMod = parsePythonModuleCommand(cmd);
  if (pyMod) return pyMod;
  const dotnetCmd = parseDotnetTestCommand(cmd);
  if (dotnetCmd) return dotnetCmd;
  if (cmd.startsWith('node ')) {
    const args = parseTokenizedArgs(cmd, 1);
    if (!args?.length) {
      return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `不支持的 node 测试命令参数：${cmd}` };
    }
    return { ok: true, command: cmd, executable: process.execPath, args, useShell: false };
  }
  if (cmd === 'pytest' || cmd.startsWith('pytest ')) {
    const args = cmd === 'pytest' ? [] : parseTokenizedArgs(cmd, 1);
    if (!args) {
      return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `不支持的 pytest 参数：${cmd}` };
    }
    return { ok: true, command: cmd, executable: 'pytest', args, useShell: false };
  }
  return null;
}

/**
 * Strictly parse a supported repository verification command without silently
 * falling back to `npm test` on malformed or unsupported commands.
 */
export function parseVerifyCommand(verifyCommand) {
  const cmd = String(verifyCommand ?? '').trim();
  if (!cmd) {
    return { ok: false, command: '', errorCode: 'missing_verify_command', error: '未指定目标仓库测试命令。' };
  }
  if (UNSAFE_SHELL_RE.test(cmd)) {
    return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `测试命令包含非法控制字符：${cmd}` };
  }
  const npmOrMvn = parseNpmOrMavenCommand(cmd);
  if (npmOrMvn) return npmOrMvn;
  const staticSpec = STATIC_VERIFY_SPECS[cmd];
  if (staticSpec) return { ok: true, command: cmd, ...staticSpec };
  const dynamicSpec = parseDynamicCommand(cmd);
  if (dynamicSpec) return dynamicSpec;
  return { ok: false, command: cmd, errorCode: 'unsupported_verify_command', error: `不支持的仓库测试命令：${cmd}` };
}

/**
 * Capture reproducible runtime environment metadata bound to a verification run.
 */
export function captureVerificationEnvironment(worktreePath = null) {
  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cwd: canonicalizePath(worktreePath),
  };
}

function detectCommandFromPackageJson(rawJson) {
  try {
    const pkg = JSON.parse(rawJson);
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    for (const name of Object.keys(scripts)) {
      if (/^(test|verify|check|typecheck|lint)(:|$)/u.test(name)) {
        return {
          command: name === 'test' ? 'npm test' : `npm run ${name}`,
          source: 'package.json',
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function readPackageJsonAtWorktree(cwd, headCommitSha) {
  if (headCommitSha && GIT_COMMIT_SHA_RE.test(headCommitSha)) {
    const pkgShow = await runGitSafe(cwd, ['show', `${headCommitSha}:package.json`]);
    if (pkgShow.ok) return pkgShow.stdout;
  }
  const pkgPath = path.join(cwd, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    return await readFile(pkgPath, 'utf8');
  } catch {
    return null;
  }
}

async function readTrackedPaths(cwd, headCommitSha) {
  if (!headCommitSha || !GIT_COMMIT_SHA_RE.test(headCommitSha)) return [];
  const treeRes = await runGitSafe(cwd, ['ls-tree', '-r', '--name-only', '-z', headCommitSha]);
  return treeRes.ok ? treeRes.stdout.split('\0').filter(Boolean) : [];
}

async function readProjectManifestTestCommand(cwd, headCommitSha) {
  let raw = null;
  if (headCommitSha && GIT_COMMIT_SHA_RE.test(headCommitSha)) {
    const show = await runGitSafe(cwd, ['show', `${headCommitSha}:.taskflow/project.json`]);
    if (show.ok) raw = show.stdout;
  }
  if (raw === null) {
    const file = path.join(cwd, '.taskflow', 'project.json');
    if (existsSync(file)) raw = await readFile(file, 'utf8').catch(() => null);
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const cmd = typeof parsed?.commands?.test === 'string' ? parsed.commands.test.trim() : '';
    return cmd ? { command: cmd, source: '.taskflow/project.json' } : null;
  } catch {
    return null;
  }
}

const STANDALONE_NODE_TEST_RE = /^(?:(?:tests?|__tests__)\/)?[^/]+\.(?:test|spec)\.[cm]?js$/iu;
const STANDALONE_PY_TEST_RE = /^(?:tests?\/)?(?:test_[^/]+|[^/]+_test)\.py$/iu;

function detectStandaloneTestFilesCommand(trackedPaths) {
  const nodeTests = trackedPaths
    .filter(p => STANDALONE_NODE_TEST_RE.test(p) && SAFE_ARG_TOKEN_RE.test(p))
    .sort();
  if (nodeTests.length) {
    return { command: `node --test ${nodeTests.slice(0, 24).join(' ')}`, source: 'node-test-files' };
  }
  if (trackedPaths.some(p => STANDALONE_PY_TEST_RE.test(p))) {
    return { command: 'python -m unittest', source: 'python-test-files' };
  }
  return null;
}

/**
 * Detect the repository's original verification command at the actual worktree/HEAD version.
 */
export async function detectWorktreeVerifyCommand(worktreePath, headCommitSha = null) {
  const cwd = canonicalizePath(worktreePath);
  if (!cwd || !existsSync(cwd)) return { command: null, source: null };

  const manifestCmd = await readProjectManifestTestCommand(cwd, headCommitSha);
  if (manifestCmd) return manifestCmd;

  const pkgRaw = await readPackageJsonAtWorktree(cwd, headCommitSha);
  if (pkgRaw !== null) {
    const detected = detectCommandFromPackageJson(pkgRaw);
    if (detected) return detected;
  }

  const trackedPaths = await readTrackedPaths(cwd, headCommitSha);
  const hasFile = name => trackedPaths.includes(name) || existsSync(path.join(cwd, name));
  const manifestRules = [
    { files: ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py'], command: 'pytest', source: 'python-manifest' },
    { files: ['go.mod'], command: 'go test ./...', source: 'go.mod' },
    { files: ['Cargo.toml'], command: 'cargo test', source: 'Cargo.toml' },
    { files: ['pom.xml'], command: 'mvn test', source: 'pom.xml' },
  ];
  for (const rule of manifestRules) {
    if (rule.files.some(hasFile)) return { command: rule.command, source: rule.source };
  }
  if (trackedPaths.some(p => /\.(?:sln|csproj)$/iu.test(p))) {
    return { command: 'dotnet test', source: 'dotnet-project' };
  }
  return detectStandaloneTestFilesCommand(trackedPaths) || { command: null, source: null };
}

function parseDirtyFiles(porcelainOutput) {
  return String(porcelainOutput || '')
    .split(/\r?\n/u)
    .map(line => line.trimEnd())
    .filter(line => line.trim().length > 0 && !/^\?\?\s+visual-qa(?:\/|$)/u.test(line))
    .map(line => line.slice(3).trim() || line.trim());
}

function computeWorktreeFingerprint({ headCommitSha, treeSha, dirty, statusRaw }) {
  const hash = createHash('sha256');
  hash.update(String(headCommitSha || ''));
  hash.update('\0');
  hash.update(String(treeSha || ''));
  hash.update('\0');
  hash.update(dirty ? 'dirty' : 'clean');
  if (dirty) {
    hash.update('\0');
    hash.update(String(statusRaw || ''));
  }
  return hash.digest('hex');
}

function makeInvalidWorktreeSnapshot({ exists, cwd, verifyCommandOverride, errorCode, error }) {
  const override = verifyCommandOverride ? String(verifyCommandOverride).trim() : null;
  return {
    exists,
    isGitRepo: false,
    worktreePath: cwd,
    headCommitSha: null,
    treeSha: null,
    dirty: false,
    dirtyFiles: [],
    fingerprint: null,
    expectedCommand: override,
    commandSource: override ? 'override' : null,
    diff: null,
    errorCode,
    error,
  };
}

async function computeOptionalDiff(cwd, baseCommitSha, includeDiff) {
  if (!includeDiff || !baseCommitSha || !GIT_COMMIT_SHA_RE.test(String(baseCommitSha))) return null;
  try {
    return await diffSinceCommit({ worktreePath: cwd, baseCommitSha });
  } catch {
    return null;
  }
}

/**
 * Inspect the live Git worktree state (HEAD commit, tree SHA, cleanliness,
 * actual version test command, and optional diff since baseCommitSha).
 * @param {any} [options]
 */
export async function inspectWorktreeVerificationState({
  worktreePath = null,
  baseCommitSha = null,
  verifyCommandOverride = null,
  includeDiff = true,
} = {}) {
  const cwd = canonicalizePath(worktreePath);
  if (!cwd || !existsSync(cwd)) {
    return makeInvalidWorktreeSnapshot({
      exists: false,
      cwd,
      verifyCommandOverride,
      errorCode: 'missing_worktree',
      error: `隔离工作区目录不存在：${worktreePath || '(empty)'}`,
    });
  }

  const headRes = await runGitSafe(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const headCommitSha = headRes.stdout.trim();
  if (!headRes.ok || !GIT_COMMIT_SHA_RE.test(headCommitSha)) {
    return makeInvalidWorktreeSnapshot({
      exists: true,
      cwd,
      verifyCommandOverride,
      errorCode: 'invalid_worktree',
      error: `隔离工作区不是有效的 Git 仓库：${cwd}`,
    });
  }

  const treeRes = await runGitSafe(cwd, ['rev-parse', '--verify', 'HEAD^{tree}']);
  const treeSha = treeRes.ok ? treeRes.stdout.trim() : null;
  const statusRes = await runGitSafe(cwd, ['status', '--porcelain']);
  const statusRaw = statusRes.ok ? statusRes.stdout : '';
  const dirtyFiles = parseDirtyFiles(statusRaw);
  const dirty = dirtyFiles.length > 0;
  const detected = verifyCommandOverride
    ? { command: String(verifyCommandOverride).trim(), source: 'override' }
    : await detectWorktreeVerifyCommand(cwd, headCommitSha);
  const diff = await computeOptionalDiff(cwd, baseCommitSha, includeDiff);

  return {
    exists: true,
    isGitRepo: true,
    worktreePath: cwd,
    headCommitSha,
    treeSha,
    dirty,
    dirtyFiles,
    fingerprint: computeWorktreeFingerprint({ headCommitSha, treeSha, dirty, statusRaw }),
    expectedCommand: detected.command,
    commandSource: detected.source,
    diff,
    errorCode: null,
    error: null,
  };
}

function resolveSnapshotFields(snapshot, worktreePath) {
  const snap = snapshot || {};
  const cwd = snap.worktreePath || canonicalizePath(worktreePath);
  return {
    cwd,
    commitSha: snap.headCommitSha || null,
    treeSha: snap.treeSha || null,
    dirty: Boolean(snap.dirty),
    dirtyFiles: Array.isArray(snap.dirtyFiles) ? [...snap.dirtyFiles] : [],
    fingerprint: snap.fingerprint || null,
  };
}

/**
 * Construct a standardized fail-closed brownfield test result record.
 */
export function buildFailedRepoTestResult({
  command = '',
  stderr = '目标仓库测试失败',
  stdout = '',
  exitCode = 1,
  durationMs = 0,
  errorCode = null,
  timedOut = false,
  actualExecuted = false,
  worktreePath = null,
  snapshot = null,
  baseCommitSha = null,
  rollbackId = null,
  runSource = 'api_test',
} = {}) {
  const snap = resolveSnapshotFields(snapshot, worktreePath);
  return {
    ok: false,
    exitCode,
    command: String(command).trim(),
    durationMs,
    stdout: String(stdout).slice(0, 12_000),
    stderr: String(stderr).slice(0, 4000),
    executedAt: new Date().toISOString(),
    commitSha: snap.commitSha,
    treeSha: snap.treeSha,
    worktreeDirty: snap.dirty,
    dirtyFiles: snap.dirtyFiles,
    worktreeFingerprint: snap.fingerprint,
    baseCommitSha,
    worktreePath: snap.cwd,
    environment: captureVerificationEnvironment(snap.cwd),
    errorCode,
    timedOut: Boolean(timedOut),
    actualExecuted: Boolean(actualExecuted),
    rollbackId,
    runSource,
  };
}

function normalizeExitCode(rawExitCode, ok) {
  return Number.isInteger(rawExitCode) ? rawExitCode : (ok ? 0 : 1);
}

function normalizeRollbackId(explicitId, baseId) {
  return explicitId !== undefined ? explicitId : (baseId ?? null);
}

function normalizeBaseTestFields(base, snap) {
  const ok = Boolean(base.ok);
  const env = base.environment && typeof base.environment === 'object'
    ? base.environment
    : captureVerificationEnvironment(snap.cwd);
  return {
    ok,
    exitCode: normalizeExitCode(base.exitCode, ok),
    command: String(base.command ?? '').trim(),
    durationMs: Number(base.durationMs) || 0,
    stdout: String(base.stdout ?? ''),
    stderr: String(base.stderr ?? ''),
    executedAt: base.executedAt || new Date().toISOString(),
    environment: env,
    errorCode: base.errorCode ?? null,
    timedOut: Boolean(base.timedOut),
    actualExecuted: base.actualExecuted !== false,
  };
}

function normalizeBindingFields(base, snap, { baseCommitSha, rollbackId, runSource }) {
  return {
    commitSha: base.commitSha ?? snap.commitSha,
    treeSha: base.treeSha ?? snap.treeSha,
    worktreeDirty: Boolean(base.worktreeDirty || snap.dirty),
    dirtyFiles: Array.isArray(base.dirtyFiles) ? [...base.dirtyFiles] : snap.dirtyFiles,
    worktreeFingerprint: base.worktreeFingerprint ?? snap.fingerprint,
    baseCommitSha: base.baseCommitSha ?? baseCommitSha,
    worktreePath: snap.cwd,
    rollbackId: normalizeRollbackId(rollbackId, base.rollbackId),
    runSource: base.runSource || runSource,
  };
}

/**
 * Normalize and bind provenance metadata onto a repo test result.
 */
export function attachBrownfieldTestMetadata(rawResult, {
  snapshot = null,
  worktreePath = null,
  baseCommitSha = null,
  rollbackId = undefined,
  runSource = 'api_test',
} = {}) {
  const base = rawResult && typeof rawResult === 'object' ? rawResult : {};
  const snap = resolveSnapshotFields(snapshot, base.worktreePath || worktreePath);
  return {
    ...base,
    ...normalizeBaseTestFields(base, snap),
    ...normalizeBindingFields(base, snap, { baseCommitSha, rollbackId, runSource }),
  };
}

function checkTestOutcomeAndCommand(testResult, expectedCommand, blockers) {
  if (testResult.skipped === true || testResult.actualExecuted === false) {
    blockers.push('目标仓库测试未实际执行（skipped/synthetic），不能放行发布。');
  }
  if (testResult.timedOut === true || testResult.errorCode) {
    blockers.push(`目标仓库测试命令执行异常（${testResult.errorCode || 'timeout'}），不能放行发布。`);
  }
  if (testResult.ok !== true || testResult.exitCode !== 0) {
    blockers.push(`目标仓库测试未通过（command=${testResult.command || 'unknown'}，exitCode=${testResult.exitCode ?? 1}），不能放行发布。`);
  }
  const cmd = String(testResult.command || '').trim();
  if (!cmd) {
    blockers.push('仓库测试结果缺失测试指令（command）绑定，无法核验。');
  } else if (expectedCommand && cmd !== expectedCommand) {
    blockers.push(`仓库测试指令不一致（已测：${cmd}，当前版本应执行：${expectedCommand}），请重新执行测试。`);
  }
}

function checkLiveHeadAndTreeAlignment(testResult, headCommitSha, liveSnapshot, blockers) {
  const liveHead = liveSnapshot.headCommitSha;
  if (liveHead && headCommitSha && liveHead !== headCommitSha) {
    blockers.push(`隔离工作区实际提交（${liveHead.slice(0, 10)}）与记录提交（${String(headCommitSha).slice(0, 10)}）不一致，请重新执行测试。`);
  }
  if (liveHead && testResult.commitSha && liveHead !== testResult.commitSha) {
    blockers.push(`仓库测试结果绑定提交（${testResult.commitSha.slice(0, 10)}）与工作区实际提交（${liveHead.slice(0, 10)}）不一致，请重新执行测试。`);
  }
  if (liveSnapshot.treeSha && testResult.treeSha && liveSnapshot.treeSha !== testResult.treeSha) {
    blockers.push('仓库测试结果绑定代码树与工作区实际代码树不一致，请重新执行测试。');
  }
}

function checkLiveWorktreeAlignment(testResult, headCommitSha, liveSnapshot, blockers) {
  if (!liveSnapshot) return;
  if (!liveSnapshot.exists || !liveSnapshot.isGitRepo) {
    blockers.push(liveSnapshot.error || '隔离工作区不可访问，无法核验候选版本。');
    return;
  }
  if (liveSnapshot.dirty) {
    const sample = (liveSnapshot.dirtyFiles || []).slice(0, 5).join(', ');
    blockers.push(`隔离工作区存在未提交变更（${sample || 'uncommitted'}），测试结果未覆盖最新变更，不能放行或合并。`);
  }
  checkLiveHeadAndTreeAlignment(testResult, headCommitSha, liveSnapshot, blockers);
}

function checkTestVersionBinding(testResult, { bf, liveSnapshot }, blockers) {
  const headCommitSha = bf?.headCommitSha || null;
  if (!headCommitSha || !GIT_COMMIT_SHA_RE.test(String(headCommitSha))) {
    blockers.push('候选变更缺失有效的提交版本（headCommitSha），不能放行发布。');
  }
  if (!testResult.commitSha || !GIT_COMMIT_SHA_RE.test(String(testResult.commitSha))) {
    blockers.push('仓库测试结果缺失源版本提交（commitSha）绑定，不能放行发布。');
  } else if (headCommitSha && testResult.commitSha !== headCommitSha) {
    blockers.push(`仓库测试结果绑定版本（${testResult.commitSha.slice(0, 10)}）与当前候选版本（${String(headCommitSha).slice(0, 10)}）不一致，请重新执行测试。`);
  }
  if (!testResult.treeSha || !GIT_COMMIT_SHA_RE.test(String(testResult.treeSha))) {
    blockers.push('仓库测试结果缺失代码树摘要（treeSha）绑定，不能放行发布。');
  }
  if (testResult.worktreeDirty === true) {
    blockers.push('仓库测试执行时工作区存在未提交改动，结果未绑定干净提交版本，不能放行发布。');
  }
  checkLiveWorktreeAlignment(testResult, headCommitSha, liveSnapshot, blockers);
}

function hasCompleteEnvironment(env) {
  return Boolean(env && typeof env === 'object' && env.platform && env.arch && env.nodeVersion);
}

function resolveWorktreePath(run, bf, liveSnapshot) {
  return liveSnapshot?.worktreePath || run?.worktreePath || bf?.worktreePath || null;
}

function isReleasedReceiptCommit(run, commitSha) {
  const receipt = run?.releaseReceipt;
  return Boolean(receipt && receipt.verdict === 'passed' && receipt.candidateCommit && receipt.candidateCommit === commitSha);
}

function checkTestEnvironmentBinding(testResult, { run, bf, liveSnapshot, currentEnvironment }, blockers) {
  const env = testResult.environment;
  if (!hasCompleteEnvironment(env)) {
    blockers.push('仓库测试结果缺失运行环境（environment）绑定，无法核验。');
    return;
  }
  const worktreePath = resolveWorktreePath(run, bf, liveSnapshot);
  const current = currentEnvironment || captureVerificationEnvironment(worktreePath);
  const sameHost = env.platform === current.platform && env.arch === current.arch;
  const envMatches = sameHost && (env.nodeVersion === current.nodeVersion || isReleasedReceiptCommit(run, testResult.commitSha));
  if (!envMatches) {
    blockers.push(`仓库测试结果绑定环境（${env.platform}/${env.arch}/${env.nodeVersion}）与当前运行环境（${current.platform}/${current.arch}/${current.nodeVersion}）不一致，请重新执行测试。`);
  }
  if (worktreePath && env.cwd && !samePath(env.cwd, worktreePath)) {
    blockers.push('仓库测试结果绑定工作区路径与当前隔离工作区不一致，请重新执行测试。');
  }
}

function checkRollbackConsistency(testResult, run, blockers) {
  const lastRollback = run?.lastRollback;
  if (!lastRollback) return;
  if (lastRollback.id && testResult.rollbackId !== lastRollback.id) {
    blockers.push('工作区已回滚到历史检查点，当前测试结果未在回滚后重新执行，请重新执行测试与审查。');
    return;
  }
  const rollbackAt = lastRollback.at ? Date.parse(lastRollback.at) : null;
  const executedAt = testResult.executedAt ? Date.parse(testResult.executedAt) : null;
  if (rollbackAt && (!executedAt || executedAt < rollbackAt)) {
    blockers.push('工作区已回滚到历史检查点，旧测试记录时间早于回滚时间，请重新执行测试与审查。');
  }
}

function resolveExpectedCommand(expectedCommand, liveSnapshot, bf) {
  if (expectedCommand) return expectedCommand;
  if (liveSnapshot?.expectedCommand) return liveSnapshot.expectedCommand;
  if (bf?.verifyCommandOverride) return bf.verifyCommandOverride;
  if (bf?.verifyCommand) return bf.verifyCommand;
  return bf?.inspection?.testCommands?.[0]?.command || null;
}

function policyFor(run, bf) {
  const state = run?.brownfieldState;
  return state?.runtimeProofPolicy || bf?.runtimeProofPolicy || resolveRuntimeProofPolicy({
    manifest: state?.onboarding?.manifest || run?.projectManifest, spec: state?.spec,
  });
}

function hasBoundRawReport(raw, binding) {
  return Boolean(raw && typeof raw === 'object' && raw.commitSha === binding.candidateCommit
    && typeof raw.executionId === 'string' && raw.executionId === binding.executionId);
}

function hasBoundWindowsReceipt(receipt, binding) {
  return Boolean(receipt && receipt.commitSha === binding.candidateCommit
    && receipt.executionId === binding.executionId && receipt.buildOk === true && receipt.bootOk === true);
}

function runtimeFailureSource(report, delivery, merged, raw, bf, binding) {
  if (report.readErrorCode) return 'host';
  if (!delivery || merged) return 'candidate';
  return hasBoundRawReport(raw, binding) && !hasBoundWindowsReceipt(bf?.windowsReceipt, binding) ? 'evidence' : 'candidate';
}

function runtimeBinding(run, bf, testResult) {
  return {
    candidateCommit: bf?.headCommitSha || testResult.commitSha,
    executionId: testResult.executionId || run?.executionId || run?.id,
  };
}

export function runtimeEvidence(run, bf, liveSnapshot, testResult, candidateStage=false) {
  const policy = policyFor(run, bf);
  const workspacePath = resolveWorktreePath(run, bf, liveSnapshot);
  const report = readRuntimeProof(workspacePath, policy);
  const binding = runtimeBinding(run, bf, testResult);
  const raw = report.parseError ? {} : report.proof;
  const stage = policy.required ? windowsStage(bf,candidateStage) : undefined;
  const delivery = stage==='delivery' && bf.deliveryStrategy!=='unity_repository_build';
  const proof = delivery ? mergePlatformWindowsProof(raw,bf.windowsReceipt,binding) : raw;
  const evaluation = evaluateRuntimeProof(proof, {
    policy, workspacePath, ...binding, stage,
  });
  if (delivery && proof === raw) {
    evaluation.blockers.push('缺少同版 Windows 平台启动回执');
    evaluation.ok = false;
    evaluation.status = 'failed';
  }
  if (report.parseError) evaluation.blockers.unshift(report.parseError);
  return evaluation.ok
    ? evaluation
    : { ...evaluation, failureSource: runtimeFailureSource(report, delivery, proof !== raw, raw, bf, binding) };
}

// Re-read the canonical report on every gate, including reuse and release.
export function validateBrownfieldTestEvidence(testResult, {
  run = null,
  bf = null,
  liveSnapshot = null,
  expectedCommand = null,
  currentEnvironment = null,
  candidateStage = false,
} = {}) {
  const blockers = [];
  if (!testResult || typeof testResult !== 'object') {
    blockers.push('缺失目标仓库测试结果（尚未验证或回滚后已清空），不能放行发布。');
    return { ok: false, blockers };
  }
  const resolvedExpectedCommand = resolveExpectedCommand(expectedCommand, liveSnapshot, bf);
  checkTestOutcomeAndCommand(testResult, resolvedExpectedCommand, blockers);
  checkTestVersionBinding(testResult, { bf, liveSnapshot }, blockers);
  checkTestEnvironmentBinding(testResult, { run, bf, liveSnapshot, currentEnvironment }, blockers);
  checkRollbackConsistency(testResult, run, blockers);
  const runtimeProof = runtimeEvidence(run, bf, liveSnapshot, testResult, candidateStage);
  for (const reason of runtimeProof.blockers) blockers.push('运行态证明未通过 ' + reason);
  return { ok: blockers.length === 0, blockers, runtimeProof };
}

/**
 * Determine whether a coding-phase testResult is still valid for the exact current
 * worktree snapshot and can be reused during an initial (non-retry) `api_test` pass.
 * @param {any} testResult
 * @param {any} [context]
 */
export function isReusableCodingTestResult(testResult, { run = null, bf = null, liveSnapshot = null } = {}) {
  if (!testResult || typeof testResult !== 'object') return false;
  if (testResult.ok !== true || testResult.exitCode !== 0) return false;
  if (testResult.actualExecuted !== true || testResult.skipped === true) return false;
  return validateBrownfieldTestEvidence(testResult, { run, bf, liveSnapshot, candidateStage:true }).ok;
}

/** Forward a real failure once to the test node. Never use it as release evidence. */
function isActualTestFailure(result) {
  return result?.ok === false && result.actualExecuted === true && result.worktreeDirty === false &&
    Number.isInteger(result.exitCode) && result.exitCode > 0 && !result.timedOut && !result.errorCode &&
    !result.skipped && Boolean(result.environment?.cwd);
}

export function canForwardTestFailure(result, { run, bf, liveSnapshot }) {
  if (!isActualTestFailure(result) || !liveSnapshot?.headCommitSha || !liveSnapshot.treeSha ||
      !liveSnapshot.expectedCommand || liveSnapshot.dirty !== false) return false;
  const blockers = [];
  checkTestVersionBinding(result, { bf, liveSnapshot }, blockers);
  checkTestEnvironmentBinding(result, { run, bf, liveSnapshot, currentEnvironment: null }, blockers);
  checkRollbackConsistency(result, run, blockers);
  return blockers.length === 0 && result.command === liveSnapshot.expectedCommand;
}

/** @returns {'candidate'|'delivery'|'editor'|undefined} */
export function windowsStage(bf,candidate) {
  if (bf?.deliveryStrategy==='unity_editor_only') return 'editor';
  if (bf?.deliveryStrategy==='unity_repository_build') return 'delivery';
  if (bf?.deliveryStrategy ? bf.deliveryStrategy!=='unity_platform_windows' : !bf?.requiresWindowsProof) return undefined;
  return candidate ? 'candidate' : 'delivery';
}

export function createVerificationEvidenceBundle(input) {
  return structuredClone({...input,runtimeProofOk:input.runtimeProof?.ok === true});
}

export function verificationBundleMismatch(bundle,current) {
  if (!bundle) return 'bundle_missing';
  if (bundle.executionId!==current.executionId || !bundle.executionId) return 'execution_id_mismatch';
  if (!bundle.visualBaseline?.head || bundle.visualBaseline.head!==current.candidateCommit ||
      !Array.isArray(bundle.visualBaseline.files)) return 'visual_baseline_mismatch';
  if (!Array.isArray(bundle.capturedScreenshots) || bundle.capturedScreenshots.some(s=>!s?.path)) return 'invalid_screenshots';
  if (bundle.testResult?.executionId!==current.executionId) return 'test_execution_mismatch';
  return validBinding(bundle,current) ? null : 'verification_binding_mismatch';
}

export function canReuseVerificationBundle(bundle,current) {
  return verificationBundleMismatch(bundle,current)===null;
}

function validBinding(bundle, current) {
  if (!bundle || current.forceFreshRun === true || bundle.passed !== true || bundle.runtimeProofOk !== true ||
      bundle.runtimeProof?.ok !== true) return false;
  if (current.executionId && bundle.executionId !== current.executionId) return false;
  const binding = bundle.runtimeProof.binding;
  if (binding && (binding.commitSha !== bundle.candidateCommit || binding.executionId !== bundle.executionId)) return false;
  return ['candidateCommit','sourceHash','commandFingerprint'].every(k => Boolean(current[k]) && current[k] === bundle[k]);
}
