import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { GIT_COMMIT_SHA_RE, RESCUE_REF_PREFIX } from '../core/contracts.mjs';
import { HttpError } from '../core/documents.mjs';

const execFileAsync = promisify(execFile);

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

const WIN_MAX_CHECKOUT_GIT_DIR_BYTES = 215;
const WIN_MAX_COMMON_GIT_DIR_BYTES = 220;
const WIN_MAX_REF_LOCK_BYTES = 235;

function utf8Bytes(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8');
}

function resolveCanonicalParentLeaf(targetPath) {
  const abs = path.resolve(targetPath);
  const parent = canonicalizeWithExistingAncestors(path.dirname(abs));
  return path.join(parent, path.basename(abs));
}

function isWithinOwnedRoot(ownedRoot, rawTarget) {
  const canonicalRoot = canonicalizeWithExistingAncestors(ownedRoot);
  const rel = path.relative(canonicalRoot, rawTarget);
  const crossDrive = process.platform === 'win32'
    && canonicalRoot[0]?.toLowerCase() !== rawTarget[0]?.toLowerCase();
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && !crossDrive;
}

function checkWorktreePathBudget(commonDir, canonicalRoot, dirName, branchName) {
  const worktreePath = path.join(canonicalRoot, dirName);
  const checkoutGitDir = path.join(worktreePath, '.git');
  const commonWorktreeDir = path.join(commonDir, 'worktrees', dirName);
  const refLockPath = `${path.join(commonDir, 'refs', 'heads', ...branchName.split('/'))}.lock`;
  return {
    worktreePath,
    checkoutOver: utf8Bytes(checkoutGitDir) > WIN_MAX_CHECKOUT_GIT_DIR_BYTES,
    commonOver: utf8Bytes(commonWorktreeDir) > WIN_MAX_COMMON_GIT_DIR_BYTES,
    refOver: utf8Bytes(refLockPath) > WIN_MAX_REF_LOCK_BYTES,
  };
}

function resolveWorktreeNaming(commonDir, canonicalRoot, cleanRun) {
  const defaultDir = `wt-${cleanRun}`;
  const defaultBranch = `taskflow/${cleanRun}`;
  if (process.platform !== 'win32') {
    return { worktreePath: path.join(canonicalRoot, defaultDir), branchName: defaultBranch, shortened: false };
  }
  const initial = checkWorktreePathBudget(commonDir, canonicalRoot, defaultDir, defaultBranch);
  if (!initial.checkoutOver && !initial.commonOver && !initial.refOver) {
    return { worktreePath: initial.worktreePath, branchName: defaultBranch, shortened: false };
  }
  const shortId = createHash('sha256').update(cleanRun).digest('hex').slice(0, 16);
  const dirName = `w-${shortId}`;
  const branchName = initial.refOver ? `taskflow/${shortId}` : defaultBranch;
  const shortened = checkWorktreePathBudget(commonDir, canonicalRoot, dirName, branchName);
  if (shortened.checkoutOver || shortened.commonOver || shortened.refOver) {
    throw new HttpError(422, 'Worktree 根路径过长，超出 Windows Git $GIT_DIR 220 字节限制，请缩短工作目录路径。');
  }
  return { worktreePath: shortened.worktreePath, branchName, shortened: true };
}

const ZERO_OID = '0'.repeat(40);

async function resolveCommonGitDir(repoPath) {
  const res = await runGit(repoPath, ['rev-parse', '--git-common-dir']);
  const raw = res.stdout.trim();
  if (!raw) throw new HttpError(500, '无法解析 Git 公共元数据目录。');
  return canonicalizeWithExistingAncestors(path.resolve(repoPath, raw));
}

async function tryReserveShortWorktree(repoPath, worktreePath, branchName, baseCommitSha) {
  try {
    await mkdir(worktreePath);
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
  const refRes = await runGit(repoPath, ['update-ref', `refs/heads/${branchName}`, baseCommitSha, ZERO_OID], { allowFailure: true });
  if (refRes.ok) return true;
  await rm(worktreePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  return false;
}

async function allocateUniqueShortWorktree(repoPath, commonDir, canonicalRoot, baseName, baseCommitSha) {
  const candidate = { worktreePath: baseName.worktreePath, branchName: baseName.branchName };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await tryReserveShortWorktree(repoPath, candidate.worktreePath, candidate.branchName, baseCommitSha)) {
      return candidate;
    }
    const salt = randomBytes(4).toString('hex');
    const dirName = `w-${salt}${attempt}`;
    const branchName = `taskflow/${salt}${attempt}`;
    const budget = checkWorktreePathBudget(commonDir, canonicalRoot, dirName, branchName);
    if (budget.checkoutOver || budget.commonOver || budget.refOver) {
      throw new HttpError(422, 'Worktree 根路径过长，无法分配唯一短路径。');
    }
    candidate.worktreePath = budget.worktreePath;
    candidate.branchName = branchName;
  }
  throw new HttpError(409, '无法分配不冲突的短 Worktree 路径或分支。');
}

async function runGit(cwd, args, { timeoutMs = 20_000, allowFailure = false } = {}) {
  const gitArgs = process.platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : args;
  try {
    const { stdout = '', stderr = '' } = await execFileAsync('git', gitArgs, {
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

async function detectRepoStack(resolvedTop, sourceCommit, existingPaths, notes) {
  let packageJson = null;
  let techStack = 'unknown';
  const testCommands = [];
  if (existingPaths.includes('package.json')) {
    techStack = 'node';
    packageJson = await detectNodeScripts(resolvedTop, sourceCommit, testCommands, notes);
  }
  const stackRules = [
    { match: () => existingPaths.some(p => ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py'].includes(p)), stack: 'python', command: 'pytest', source: 'python-manifest' },
    { match: () => existingPaths.includes('go.mod'), stack: 'go', command: 'go test ./...', source: 'go.mod' },
    { match: () => existingPaths.includes('Cargo.toml'), stack: 'rust', command: 'cargo test', source: 'Cargo.toml' },
    { match: () => existingPaths.includes('pom.xml'), stack: 'java-maven', command: 'mvn test', source: 'pom.xml' },
  ];
  for (const rule of stackRules) {
    if (!rule.match()) continue;
    if (techStack === 'unknown') techStack = rule.stack;
    testCommands.push({ directory: '.', command: rule.command, source: rule.source });
  }
  return { packageJson, techStack, testCommands };
}

async function resolveVerifiedRepoRoot(repoPath) {
  const rawPath = String(repoPath ?? '').trim();
  if (!rawPath || rawPath.includes('\0')) {
    throw new HttpError(400, '请提供有效的本地 Git 仓库路径。');
  }
  const absPath = path.resolve(rawPath);
  if (!existsSync(absPath)) {
    throw new HttpError(404, `本地目录不存在：${absPath}`);
  }
  const topRes = await runGit(absPath, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (!topRes.ok) {
    throw new HttpError(422, '目标目录不是有效的 Git 仓库，请先初始化 Git 仓库。');
  }
  const resolvedTop = canonicalizeWithExistingAncestors(topRes.stdout.trim());
  const resolvedInput = canonicalizeWithExistingAncestors(absPath);
  if (resolvedTop.toLowerCase() !== resolvedInput.toLowerCase()) {
    throw new HttpError(422, `请填写 Git 仓库根目录（当前仓库根路径为：${resolvedTop}）。`);
  }
  return resolvedTop;
}

/**
 * Inspect an existing local Git repository before brownfield execution (Contract C.2).
 * @param {any} [options]
 */
export async function inspectLocalGitRepo({ repoPath, expectedCommit = undefined } = {}) {
  const resolvedTop = await resolveVerifiedRepoRoot(repoPath);

  const headRes = await runGit(resolvedTop, ['rev-parse', '--verify', 'HEAD^{commit}'], { allowFailure: true });
  if (!headRes.ok || !GIT_COMMIT_SHA_RE.test(headRes.stdout.trim())) {
    throw new HttpError(422, '目标 Git 仓库尚无任何提交，请先创建初始提交后再接入增量研发。');
  }
  const sourceCommit = headRes.stdout.trim();
  if (expectedCommit !== undefined && expectedCommit !== null && expectedCommit !== sourceCommit) {
    throw new HttpError(409, `目标仓库 HEAD 已变更为 ${sourceCommit.slice(0, 10)}（预期 ${String(expectedCommit).slice(0, 10)}），请刷新后重试。`);
  }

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
  };
}

/**
 * Provision an isolated Git Worktree for a run (Contract C.2).
 * @param {any} [options]
 */
export async function provisionWorktree({ repoPath, worktreesRoot, runId, baseCommit = null, byteExactCheckout = false } = {}) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: baseCommit || undefined });
  const root = path.resolve(worktreesRoot);
  await mkdir(root, { recursive: true });
  const canonicalRoot = canonicalizeWithExistingAncestors(root);
  const commonDir = await resolveCommonGitDir(inspection.repoPath);

  const cleanRun = sanitizeSegment(runId, `run-${Date.now()}`);
  const initialNaming = resolveWorktreeNaming(commonDir, canonicalRoot, cleanRun);
  const baseCommitSha = inspection.sourceCommit;
  const { worktreePath, branchName } = initialNaming.shortened
    ? await allocateUniqueShortWorktree(inspection.repoPath, commonDir, canonicalRoot, initialNaming, baseCommitSha)
    : initialNaming;

  await runGit(inspection.repoPath, ['worktree', 'prune'], { allowFailure: true });
  if (!initialNaming.shortened && existsSync(worktreePath)) {
    if (lstatSync(worktreePath).isSymbolicLink()) {
      throw new HttpError(403, '目标 Worktree 路径为符号链接或联接目录，已拒绝清理。');
    }
    await runGit(inspection.repoPath, ['worktree', 'remove', '--force', worktreePath], { allowFailure: true });
    await rm(worktreePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  const checkoutConfig = byteExactCheckout
    ? ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.platform/no-hooks', '-c', 'core.attributesFile=.platform/no-attributes']
    : [];
  const addArgs = initialNaming.shortened
    ? [...checkoutConfig, 'worktree', 'add', '--force', worktreePath, branchName]
    : [...checkoutConfig, 'worktree', 'add', '--force', '-B', branchName, worktreePath, baseCommitSha];
  const addRes = await runGit(inspection.repoPath, addArgs, { allowFailure: true });
  if (!addRes.ok) {
    if (initialNaming.shortened || byteExactCheckout) {
      await removeWorktree({
        repoPath: inspection.repoPath,
        worktreePath,
        branchName,
        keepBranch: false,
        ownedRoot: canonicalRoot,
        ...(initialNaming.shortened ? { expectedBranchOid: baseCommitSha } : {}),
      });
    }
    throw new HttpError(500, `创建隔离 Git Worktree 失败：${addRes.stderr.trim()}`);
  }

  await runGit(worktreePath, ['config', 'user.name', 'Taskflow Agent'], { allowFailure: true });
  await runGit(worktreePath, ['config', 'user.email', 'taskflow-agent@local.invalid'], { allowFailure: true });

  return {
    worktreePath: canonicalizeWithExistingAncestors(worktreePath),
    branchName,
    baseCommitSha,
  };
}

/**
 * Commit current worktree state and create a physical Git checkpoint tag (Contract C.2).
 * @param {any} [options]
 */
export async function createCheckpoint({ worktreePath, runId, nodeId = 'coding', message = '' } = {}) {
  const cwd = canonicalizeWithExistingAncestors(worktreePath);
  await runGit(cwd, ['add', '-A']);
  const status = await runGit(cwd, ['status', '--porcelain']);
  const changedFiles = status.stdout
    .split(/\r?\n/u)
    .map(line => line.slice(3).trim())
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

function assertOwnedRootNotSymlink(ownedRoot) {
  const rawRoot = resolveCanonicalParentLeaf(ownedRoot);
  let rootStat = null;
  try {
    rootStat = lstatSync(rawRoot);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (rootStat?.isSymbolicLink()) {
    throw new HttpError(403, '工作树根目录已被替换为符号链接或联接目录，已拒绝清理。');
  }
}

function assertSafeRemovalTarget(rawTarget, ownedRoot) {
  if (ownedRoot) {
    assertOwnedRootNotSymlink(ownedRoot);
    if (!isWithinOwnedRoot(ownedRoot, rawTarget)) {
      throw new HttpError(403, `拒绝删除工作树根目录之外的路径：${rawTarget}`);
    }
  }
  let stat = null;
  try {
    stat = lstatSync(rawTarget);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stat?.isSymbolicLink()) {
    throw new HttpError(403, '拒绝递归删除符号链接或联接目录。');
  }
  return Boolean(stat);
}

/**
 * Cleanly detach and remove a provisioned Git worktree (Contract C.2).
 * @param {any} [options]
 */
export async function removeWorktree({ repoPath, worktreePath, keepBranch = true, branchName = null, expectedBranchOid = null, ownedRoot = null } = {}) {
  const cwd = canonicalizeWithExistingAncestors(repoPath);
  const rawTarget = resolveCanonicalParentLeaf(worktreePath);
  const existed = assertSafeRemovalTarget(rawTarget, ownedRoot);
  if (existed) {
    await runGit(cwd, ['worktree', 'remove', '--force', rawTarget], { allowFailure: true });
    if (assertSafeRemovalTarget(rawTarget, ownedRoot)) {
      await rm(rawTarget, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
  await runGit(cwd, ['worktree', 'prune'], { allowFailure: true });
  if (!keepBranch && branchName) {
    const deleteArgs = expectedBranchOid
      ? ['update-ref', '-d', `refs/heads/${branchName}`, expectedBranchOid]
      : ['branch', '-D', branchName];
    await runGit(cwd, deleteArgs, { allowFailure: true });
  }
  return { removed: !existsSync(rawTarget) };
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
} = {}) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: expectedHeadCommit || undefined });
  const cwd = inspection.repoPath;
  const cleanBranch = String(branchName || '').trim();
  if (!cleanBranch || /[\s~^:?*[\]\\]/u.test(cleanBranch)) {
    throw new HttpError(400, '无效的候选分支名称。');
  }

  const branchCheck = await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${cleanBranch}`], { allowFailure: true });
  if (!branchCheck.ok) {
    throw new HttpError(404, `未在宿主仓库找到候选分支：${cleanBranch}`);
  }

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
