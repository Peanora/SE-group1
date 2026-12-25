import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { GIT_COMMIT_SHA_RE, RESCUE_REF_PREFIX } from '../core/contracts.mjs';
import { HttpError } from '../core/documents.mjs';
import { unlinkNestedJunctions } from './external-asset-pool.mjs';

const execFileAsync = promisify(execFile);
export const WIN_MAX_WORKTREE_GIT_DIR_BYTES = 215;
const NO_LFS_FILTER_ARGS = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];

function sanitizeSegment(raw, fallback = 'default') {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '') || fallback;
}

function canonicalizeWithExistingAncestors(targetPath) {
  const abs = path.resolve(targetPath);
  const tail = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let base = cursor;
  if (existsSync(cursor)) {
    try {
      base = realpathSync.native(cursor);
    } catch {
      base = path.resolve(cursor);
    }
  }
  return tail.length ? path.resolve(base, ...tail) : base;
}

function normalizeGitFailure(error) {
  return {
    ok: false,
    code: Number.isInteger(error?.code) ? error.code : 1,
    stdout: String(error?.stdout ?? ''),
    stderr: String(error?.stderr ?? error?.message ?? 'git command failed'),
  };
}

async function runGit(cwd, args, { timeoutMs = 20_000, allowFailure = false } = {}) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', ['-c', 'user.name=Taskflow Agent', '-c', 'user.email=taskflow-agent@local.invalid', ...NO_LFS_FILTER_ARGS, ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    const res = normalizeGitFailure(error);
    if (allowFailure) return res;
    throw new HttpError(500, `Git 命令执行失败（git ${args.slice(0, 3).join(' ')}）：${res.stderr.trim().slice(0, 300)}`);
  }
}

/**
 * Symlink-safe path confinement inside a Git worktree (Contract C.2).
 */
export function resolveInsideWorktree(worktreePath, candidatePath) {
  const rootRaw = String(worktreePath ?? '');
  const candRaw = String(candidatePath ?? '');
  if (!rootRaw || rootRaw.includes('\0') || candRaw.includes('\0')) {
    throw new HttpError(403, '路径包含非法空字节，已拒绝访问。');
  }
  const canonicalRoot = canonicalizeWithExistingAncestors(rootRaw);
  const joined = path.isAbsolute(candRaw)
    ? path.resolve(candRaw)
    : path.resolve(canonicalRoot, candRaw);
  const canonicalTarget = canonicalizeWithExistingAncestors(joined);
  const rel = path.relative(canonicalRoot, canonicalTarget);
  const escapes =
    rel.startsWith('..')
    || path.isAbsolute(rel)
    || (process.platform === 'win32'
      && canonicalRoot[0]?.toLowerCase() !== canonicalTarget[0]?.toLowerCase());
  if (escapes) {
    throw new HttpError(403, `路径越界：${candRaw} 超出隔离工作树范围。`);
  }
  const normalizedRel = rel.replace(/\\/gu, '/');
  if (normalizedRel === '.git' || normalizedRel.startsWith('.git/')) {
    throw new HttpError(403, '禁止直接读写 .git 元数据目录。');
  }
  return canonicalTarget;
}

async function detectNodeScripts(resolvedTop, sourceCommit, testCommands, notes) {
  const pkgRes = await runGit(resolvedTop, ['show', `${sourceCommit}:package.json`], { allowFailure: true });
  if (!pkgRes.ok) return null;
  try {
    const packageJson = JSON.parse(pkgRes.stdout);
    const scripts = packageJson?.scripts && typeof packageJson.scripts === 'object' ? packageJson.scripts : {};
    for (const name of Object.keys(scripts)) {
      if (/^(test|verify|check|typecheck|lint)(:|$)/u.test(name)) {
        testCommands.push({
          directory: '.',
          command: name === 'test' ? 'npm test' : `npm run ${name}`,
          source: 'package.json',
        });
      }
    }
    return packageJson;
  } catch {
    notes.push('package.json 解析失败，已忽略脚本自动识别。');
    return null;
  }
}

async function detectManifestTestCommand(resolvedTop, sourceCommit, testCommands) {
  const res = await runGit(resolvedTop, ['show', `${sourceCommit}:.taskflow/project.json`], { allowFailure: true });
  if (!res.ok) return;
  try {
    const parsed = JSON.parse(res.stdout);
    const cmd = typeof parsed?.commands?.test === 'string' ? parsed.commands.test.trim() : '';
    if (cmd) testCommands.unshift({ directory: '.', command: cmd, source: '.taskflow/project.json' });
  } catch { /* ignore malformed manifest */ }
}

async function detectRepoStack(resolvedTop, sourceCommit, existingPaths, notes) {
  let packageJson = null;
  let techStack = 'unknown';
  const testCommands = [];
  if (existingPaths.includes('.taskflow/project.json')) {
    await detectManifestTestCommand(resolvedTop, sourceCommit, testCommands);
  }
  if (existingPaths.includes('package.json')) {
    techStack = 'node';
    packageJson = await detectNodeScripts(resolvedTop, sourceCommit, testCommands, notes);
  }
  if (existingPaths.includes('ProjectSettings/ProjectVersion.txt') && techStack === 'unknown') {
    techStack = 'unity';
  }
  const stackRules = [
    { match: () => existingPaths.some(p => ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py'].includes(p)), stack: 'python', command: 'pytest', source: 'python-manifest' },
    { match: () => existingPaths.includes('go.mod'), stack: 'go', command: 'go test ./...', source: 'go.mod' },
    { match: () => existingPaths.includes('Cargo.toml'), stack: 'rust', command: 'cargo test', source: 'Cargo.toml' },
    { match: () => existingPaths.includes('pom.xml'), stack: 'java-maven', command: 'mvn test', source: 'pom.xml' },
    { match: () => existingPaths.some(p => /\.(?:sln|csproj)$/iu.test(p)), stack: 'dotnet', command: 'dotnet test', source: 'dotnet-project' },
  ];
  for (const rule of stackRules) {
    if (!rule.match()) continue;
    if (techStack === 'unknown') techStack = rule.stack;
    testCommands.push({ directory: '.', command: rule.command, source: rule.source });
  }
  if (!testCommands.length) {
    const standaloneNodeTests = existingPaths
      .filter(p => /^(?:(?:tests?|__tests__)\/)?[^/]+\.(?:test|spec)\.[cm]?js$/iu.test(p) && /^[A-Za-z0-9._/@:=+,-]+$/u.test(p))
      .sort();
    if (standaloneNodeTests.length) {
      if (techStack === 'unknown') techStack = 'node';
      testCommands.push({
        directory: '.',
        command: `node --test ${standaloneNodeTests.slice(0, 24).join(' ')}`,
        source: 'node-test-files',
      });
    }
  }
  return { packageJson, techStack, testCommands };
}

const DEFAULT_INIT_GITIGNORE = [
  '# Taskflow auto-initialized baseline ignores',
  '.taskflow-tmp/',
  'node_modules/',
  '.venv/',
  '__pycache__/',
  'Library/',
  'Temp/',
  'Obj/',
  'Logs/',
  'UserSettings/',
  'Build/',
  'Builds/',
  'target/',
  '',
].join('\n');

const HEAVY_PROJECT_MARKERS = new Set([
  'ProjectSettings',
  'Assets',
  'Library',
  'package.json',
  'node_modules',
  'pyproject.toml',
  'requirements.txt',
  '.venv',
  'Cargo.toml',
  'target',
]);

async function gitInitDirectory(absPath) {
  const initWithMain = await runGit(absPath, ['init', '-b', 'main'], { allowFailure: true });
  if (!initWithMain.ok) {
    await runGit(absPath, ['init']);
  }
}

async function ensureInitialBaselineCommit(repoRoot) {
  const headRes = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], { allowFailure: true });
  if (headRes.ok && GIT_COMMIT_SHA_RE.test(headRes.stdout.trim())) {
    return false;
  }
  const entries = readdirSync(repoRoot).filter(name => name !== '.git');
  const gitignorePath = path.join(repoRoot, '.gitignore');
  if (entries.length > 0 && !existsSync(gitignorePath) && entries.some(name => HEAVY_PROJECT_MARKERS.has(name))) {
    writeFileSync(gitignorePath, DEFAULT_INIT_GITIGNORE, 'utf8');
  }
  const commitArgs = ['-c', 'user.name=Taskflow', '-c', 'user.email=taskflow@local', 'commit', '-m', 'chore: initial repository baseline'];
  if (entries.length > 0) {
    await runGit(repoRoot, ['add', '-A']);
    const stagedCheck = await runGit(repoRoot, ['diff', '--cached', '--quiet'], { allowFailure: true });
    if (!stagedCheck.ok && stagedCheck.code === 1) {
      await runGit(repoRoot, commitArgs);
      return true;
    }
  }
  await runGit(repoRoot, [...commitArgs, '--allow-empty']);
  return true;
}

async function resolveVerifiedRepoRoot(repoPath, { autoInit = false } = {}) {
  const rawPath = String(repoPath ?? '').trim();
  if (!rawPath || rawPath.includes('\0')) {
    throw new HttpError(400, '请提供有效的本地 Git 仓库路径。');
  }
  const absPath = path.resolve(rawPath);
  if (!existsSync(absPath)) {
    throw new HttpError(404, `本地目录不存在：${absPath}`);
  }
  if (!statSync(absPath).isDirectory()) {
    throw new HttpError(400, `目标路径不是目录：${absPath}`);
  }
  const topRes = await runGit(absPath, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  let initialized = false;
  if (!topRes.ok) {
    if (!autoInit) {
      throw new HttpError(422, '目标目录不是有效的 Git 仓库，请先初始化 Git 仓库。');
    }
    if (path.dirname(absPath) === absPath) {
      throw new HttpError(400, '不能在磁盘根目录自动初始化 Git 仓库，请选择具体的项目文件夹。');
    }
    await gitInitDirectory(absPath);
    initialized = true;
  } else {
    const resolvedTop = canonicalizeWithExistingAncestors(topRes.stdout.trim());
    const resolvedInput = canonicalizeWithExistingAncestors(absPath);
    if (resolvedTop.toLowerCase() !== resolvedInput.toLowerCase()) {
      const canInitEmptyChild = autoInit && readdirSync(absPath).length === 0;
      if (canInitEmptyChild) {
        await gitInitDirectory(absPath);
        initialized = true;
      } else {
        throw new HttpError(422, `请填写 Git 仓库根目录（当前仓库根路径为：${resolvedTop}）。`);
      }
    }
  }
  const verifyTop = await runGit(absPath, ['rev-parse', '--show-toplevel']);
  return {
    resolvedTop: canonicalizeWithExistingAncestors(verifyTop.stdout.trim()),
    initialized,
  };
}

async function resolveRepoHeadCommit(resolvedTop, expectedCommit, allowAutoInit) {
  const committedInit = allowAutoInit ? await ensureInitialBaselineCommit(resolvedTop) : false;
  const headRes = await runGit(resolvedTop, ['rev-parse', '--verify', 'HEAD^{commit}'], { allowFailure: true });
  const sourceCommit = headRes.ok ? headRes.stdout.trim() : '';
  if (!GIT_COMMIT_SHA_RE.test(sourceCommit)) {
    throw new HttpError(422, '目标 Git 仓库尚无任何提交，请先创建初始提交后再接入增量研发。');
  }
  if (expectedCommit != null && expectedCommit !== sourceCommit) {
    throw new HttpError(409, `目标仓库 HEAD 已变更为 ${sourceCommit.slice(0, 10)}（预期 ${String(expectedCommit).slice(0, 10)}），请刷新后重试。`);
  }
  return { sourceCommit, committedInit };
}

/**
 * Inspect an existing local Git repository before brownfield execution (Contract C.2).
 * When `autoInit` is true (and no `expectedCommit` is pinned), automatically initializes
 * Git and an initial baseline commit for non-Git or zero-commit project directories.
 * @param {any} [options]
 */
export async function inspectLocalGitRepo({ repoPath, expectedCommit = undefined, autoInit = false } = {}) {
  const allowAutoInit = Boolean(autoInit) && expectedCommit == null;
  const { resolvedTop, initialized: repoInited } = await resolveVerifiedRepoRoot(repoPath, { autoInit: allowAutoInit });
  const { sourceCommit, committedInit } = await resolveRepoHeadCommit(resolvedTop, expectedCommit, allowAutoInit);
  const initialized = repoInited || committedInit;

  const branchRes = await runGit(resolvedTop, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true });
  const defaultBranch = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD';

  const treeRes = await runGit(resolvedTop, ['ls-tree', '-r', '--name-only', '-z', sourceCommit]);
  const existingPaths = treeRes.stdout.split('\0').filter(Boolean);
  const entryPoints = existingPaths.filter(p => /(^|\/)(server|index|app|main|cli|manage)\.(?:mjs|cjs|js|ts|tsx|py|go|rs|java)$/u.test(p));

  const notes = [];
  const { packageJson, techStack, testCommands } = await detectRepoStack(resolvedTop, sourceCommit, existingPaths, notes);
  const statusRes = await runGit(resolvedTop, ['status', '--short'], { allowFailure: true });
  notes.push(statusRes.ok && statusRes.stdout.trim()
    ? '宿主仓库存在未提交改动；Worktree 将严格从已提交的 HEAD 快照拉出，不污染宿主工作区。'
    : '宿主仓库工作区洁净；将在独立 Git Worktree 中执行增量修改。');

  return {
    repoPath: resolvedTop,
    sourceCommit,
    defaultBranch,
    techStack,
    existingPaths,
    entryPoints,
    packageJson,
    testCommands,
    notes,
    ...(allowAutoInit ? { initialized } : {}),
  };
}

function utf8ByteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

/**
 * Compute a safe worktree path honoring Windows Git's ~215-byte $GIT_DIR ceiling
 * (especially important under nested or CJK workspace paths).
 * @param {any} [options]
 */
export function resolveWorktreeAllocation({
  worktreesRoot = '',
  runId = '',
  platform = process.platform,
  tmpDir = os.tmpdir(),
  maxGitDirBytes = WIN_MAX_WORKTREE_GIT_DIR_BYTES,
  unity = false,
} = {}) {
  const root = path.resolve(String(worktreesRoot || tmpDir));
  const cleanRun = sanitizeSegment(runId, `run-${Date.now()}`);
  const branchName = `taskflow/${cleanRun}`;
  const defaultPath = path.join(root, `wt-${cleanRun}`);
  // Reserve 170 UTF-16 code units for Unity PackageCache paths and .meta sidecars.
  const fits = dir => utf8ByteLength(path.join(dir, '.git')) <= maxGitDirBytes && (!unity || dir.length <= 89);
  if (platform !== 'win32' || fits(defaultPath)) {
    return { rootDir: root, worktreePath: defaultPath, branchName, shortened: false };
  }
  const shortTag = createHash('sha256').update(cleanRun).digest('hex').slice(0, 12);
  const shortInRoot = path.join(root, `w-${shortTag}`);
  if (fits(shortInRoot)) {
    return { rootDir: root, worktreePath: shortInRoot, branchName, shortened: true };
  }
  const shortTmpRoot = path.join(canonicalizeWithExistingAncestors(tmpDir), 'tf-wt');
  const shortInTmp = path.join(shortTmpRoot, `w-${shortTag}`);
  if (!fits(shortInTmp)) {
    if (unity) throw new HttpError(500, 'Unity 工作树路径太长，请缩短工作根目录或临时目录以便导入 PackageCache。');
    throw new HttpError(500, `Windows 临时目录路径过长，超出 Git Worktree ${maxGitDirBytes} 字节安全上限。`);
  }
  return { rootDir: shortTmpRoot, worktreePath: shortInTmp, branchName, shortened: true };
}

async function safeRemoveDirectory(targetPath) {
  if (!existsSync(targetPath)) return;
  try {
    const stat = await lstat(targetPath);
    if (stat.isSymbolicLink()) {
      await unlink(targetPath);
      return;
    }
    if (stat.isDirectory()) {
      await unlinkNestedJunctions(targetPath).catch(() => {});
    }
  } catch {
    return;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rm(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err?.code;
      if (attempt < 2 && (code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY')) {
        await delay(60 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

async function resolveWorktreeStartCommit(repoPath, defaultCommit, startPoint) {
  if (!startPoint) return defaultCommit;
  const clean = String(startPoint).trim();
  if (!GIT_COMMIT_SHA_RE.test(clean)) {
    throw new HttpError(400, '无效的 Worktree 起始提交 SHA。');
  }
  const check = await runGit(repoPath, ['rev-parse', '--verify', `${clean}^{commit}`], { allowFailure: true });
  if (!check.ok) {
    throw new HttpError(404, `未找到起始提交：${clean.slice(0, 10)}`);
  }
  return check.stdout.trim();
}

/**
 * Provision an isolated Git Worktree for a run (Contract C.2).
 * @param {any} [options]
 */
export async function provisionWorktree({ repoPath, worktreesRoot, runId, baseCommit = null, startPoint = null } = {}) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: baseCommit || undefined });
  const alloc = resolveWorktreeAllocation({ worktreesRoot, runId, unity:inspection.techStack === 'unity' });
  await mkdir(alloc.rootDir, { recursive: true });

  const { worktreePath, branchName } = alloc;
  const baseCommitSha = await resolveWorktreeStartCommit(inspection.repoPath, inspection.sourceCommit, startPoint);

  await runGit(inspection.repoPath, ['worktree', 'prune'], { allowFailure: true });
  if (existsSync(worktreePath)) {
    await runGit(inspection.repoPath, ['worktree', 'remove', '--force', worktreePath], { allowFailure: true });
    await safeRemoveDirectory(worktreePath);
  }

  const addRes = await runGit(
    inspection.repoPath,
    ['worktree', 'add', '--force', '-B', branchName, worktreePath, baseCommitSha],
    { allowFailure: true },
  );
  if (!addRes.ok) {
    throw new HttpError(500, `创建隔离 Git Worktree 失败：${addRes.stderr.trim()}`);
  }

  return {
    worktreePath: canonicalizeWithExistingAncestors(worktreePath),
    branchName,
    baseCommitSha,
    shortenedPath: alloc.shortened,
  };
}

/**
 * Commit current worktree state and create a physical Git checkpoint tag (Contract C.2).
 * @param {any} [options]
 */
export async function createCheckpoint({ worktreePath, runId, nodeId = 'coding', message = '', paths = null } = {}) {
  const cwd = canonicalizeWithExistingAncestors(worktreePath);
  const scopedPaths = Array.isArray(paths)
    ? [...new Set(paths.map(p => String(p || '').trim()).filter(Boolean))]
    : [];
  if (scopedPaths.length) {
    await runGit(cwd, ['add', '--', ...scopedPaths]);
  } else {
    await runGit(cwd, ['add', '-A', '--', '.', ':(exclude)visual-qa']);
  }
  const staged = await runGit(cwd, ['diff', '--cached', '--name-only']);
  const changedFiles = staged.stdout
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean);

  const commitMsg = String(message || `chore(${runId}): checkpoint ${nodeId}`).trim();
  await runGit(cwd, ['commit', '--allow-empty', '-m', commitMsg]);
  const headRes = await runGit(cwd, ['rev-parse', 'HEAD']);
  const commitSha = headRes.stdout.trim();

  const tagName = `taskflow/${sanitizeSegment(runId)}/${sanitizeSegment(nodeId)}-${Date.now().toString(36)}`;
  await runGit(cwd, ['tag', '-f', tagName, commitSha]);

  return {
    commitSha,
    gitTag: tagName,
    changedFiles,
  };
}

/**
 * Non-destructive rollback: saves the failed state into `refs/taskflow-rescue/...`
 * before resetting the worktree cleanly back to `targetCommitSha` (Contract C.2).
 * @param {any} [options]
 */
export async function rewindToCheckpoint({ worktreePath, runId, targetCommitSha } = {}) {
  if (!GIT_COMMIT_SHA_RE.test(String(targetCommitSha ?? ''))) {
    throw new HttpError(400, '无效的目标检查点提交 SHA。');
  }
  const cwd = canonicalizeWithExistingAncestors(worktreePath);

  // Preserve any uncommitted changes into a rescue commit so failed evidence is never lost.
  await runGit(cwd, ['add', '-A']);
  const status = await runGit(cwd, ['status', '--porcelain']);
  if (status.stdout.trim()) {
    await runGit(cwd, ['commit', '--no-verify', '-m', `chore(${runId}): rescue uncommitted state before rollback`]);
  }
  const failedSha = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  const rescueRef = `${RESCUE_REF_PREFIX}${sanitizeSegment(runId)}/${Date.now()}`;
  await runGit(cwd, ['update-ref', rescueRef, failedSha]);

  // Unlink read-only junctions BEFORE git clean/reset so MSYS2 git never traverses into external asset targets.
  await unlinkNestedJunctions(cwd).catch(() => {});
  await runGit(cwd, ['reset', '--hard', targetCommitSha]);
  await runGit(cwd, ['clean', '-fd']);
  const restoredCommitSha = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();

  return {
    rescueRef,
    restoredCommitSha,
  };
}

/**
 * Compute changed files, stat summary, and unified diff patch since `baseCommitSha` (Contract C.2).
 * @param {any} [options]
 */
export async function diffSinceCommit({ worktreePath, baseCommitSha } = {}) {
  if (!GIT_COMMIT_SHA_RE.test(String(baseCommitSha ?? ''))) {
    throw new HttpError(400, '无效的基线提交 SHA。');
  }
  const cwd = canonicalizeWithExistingAncestors(worktreePath);
  const headCommitSha = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  const namesRes = await runGit(cwd, ['diff', '--name-only', '--no-renames', baseCommitSha, headCommitSha]);
  const statRes = await runGit(cwd, ['diff', '--stat', baseCommitSha, headCommitSha]);
  const patchRes = await runGit(cwd, ['diff', baseCommitSha, headCommitSha]);

  const changedFiles = namesRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
  const rawPatch = patchRes.stdout || '';
  const patch = rawPatch.length > 60_000
    ? `${rawPatch.slice(0, 60_000)}\n... [diff truncated, total ${rawPatch.length} chars]`
    : rawPatch;

  return {
    baseCommitSha,
    headCommitSha,
    changedFiles,
    statSummary: statRes.stdout.trim() || (changedFiles.length ? `${changedFiles.length} file(s) changed` : 'No changes'),
    patch,
  };
}

/**
 * Cleanly detach and remove a provisioned Git worktree (Contract C.2).
 * @param {any} [options]
 */
export async function removeWorktree({ repoPath, worktreePath, keepBranch = true, branchName = null } = {}) {
  const cwd = canonicalizeWithExistingAncestors(repoPath);
  const target = canonicalizeWithExistingAncestors(worktreePath);
  mkdirSync(path.dirname(target), { recursive: true });
  // CRITICAL (Windows): Always unlink mounted NTFS junctions BEFORE `git worktree remove --force`
  // or recursive `rm`, because MSYS2 git traverses junctions and deletes files inside external targets!
  await unlinkNestedJunctions(target).catch(() => {});
  await runGit(cwd, ['worktree', 'remove', '--force', target], { allowFailure: true });
  if (existsSync(target)) {
    await safeRemoveDirectory(target).catch(() => {});
  }
  await runGit(cwd, ['worktree', 'prune'], { allowFailure: true });
  if (!keepBranch && branchName) {
    await runGit(cwd, ['branch', '-D', branchName], { allowFailure: true });
  }
  return { removed: !existsSync(target) };
}

async function verifyCandidateBranchHead(cwd, cleanBranch, expectedBranchCommit) {
  const branchCheck = await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${cleanBranch}`], { allowFailure: true });
  if (!branchCheck.ok) {
    throw new HttpError(404, `未在宿主仓库找到候选分支：${cleanBranch}`);
  }
  const branchHeadSha = branchCheck.stdout.trim();
  if (expectedBranchCommit && branchHeadSha !== String(expectedBranchCommit).trim()) {
    throw new HttpError(
      409,
      `候选分支 ${cleanBranch} 当前提交为 ${branchHeadSha.slice(0, 10)}（与验收提交 ${String(expectedBranchCommit).slice(0, 10)} 不一致），请重新验收后再合并。`,
    );
  }
}

/**
 * Safely merge an accepted candidate worktree branch back into the host repository's current branch.
 * Fail-closed: requires clean host working tree, checks expected HEAD if supplied, and aborts cleanly on conflicts.
 * @param {any} [options]
 */
export async function mergeWorktreeBranch({
  repoPath,
  branchName,
  targetBranch = null,
  expectedHeadCommit = null,
  expectedBranchCommit = null,
} = {}) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: expectedHeadCommit || undefined });
  const cwd = inspection.repoPath;
  const cleanBranch = String(branchName || '').trim();
  if (!cleanBranch || /[\s~^:?*[\]\\]/u.test(cleanBranch)) {
    throw new HttpError(400, '无效的候选分支名称。');
  }
  await verifyCandidateBranchHead(cwd, cleanBranch, expectedBranchCommit);

  if (targetBranch && inspection.defaultBranch !== targetBranch) {
    throw new HttpError(
      409,
      `宿主仓库当前分支为 ${inspection.defaultBranch}（预期 ${targetBranch}），请先切换回目标分支再执行合并。`,
    );
  }

  const statusRes = await runGit(cwd, ['status', '--porcelain']);
  if (statusRes.stdout.trim()) {
    throw new HttpError(409, '宿主仓库存在未提交改动，为避免覆盖本地工作区已拒绝自动合并；请先提交或暂存后再试。');
  }

  const mergeRes = await runGit(
    cwd,
    ['merge', '--no-ff', cleanBranch, '-m', `merge(taskflow): integrate ${cleanBranch}`],
    { allowFailure: true },
  );
  if (!mergeRes.ok) {
    const conflictRes = await runGit(cwd, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
    const conflicts = conflictRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
    await runGit(cwd, ['merge', '--abort'], { allowFailure: true });
    throw new HttpError(
      409,
      `自动合并分支 ${cleanBranch} 时出现冲突（已自动中止并保持宿主仓库洁净）：${conflicts.join(', ') || mergeRes.stderr.trim().slice(0, 200)}`,
    );
  }

  const headAfter = (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  return {
    merged: true,
    mergeCommitSha: headAfter,
    targetBranch: inspection.defaultBranch,
    branchName: cleanBranch,
  };
}

/**
 * Return true iff `ancestorSha` is an ancestor of (or equal to) `descendantSha` in `worktreePath`.
 * Fail-closed: returns false for missing/invalid SHAs or non-repo paths.
 */
export async function isCommitAncestor(worktreePath, ancestorSha, descendantSha) {
  if (!worktreePath || !GIT_COMMIT_SHA_RE.test(String(ancestorSha ?? '')) || !GIT_COMMIT_SHA_RE.test(String(descendantSha ?? ''))) {
    return false;
  }
  const cwd = canonicalizeWithExistingAncestors(worktreePath);
  const res = await runGit(cwd, ['merge-base', '--is-ancestor', String(ancestorSha), String(descendantSha)], { allowFailure: true });
  return res.ok;
}
