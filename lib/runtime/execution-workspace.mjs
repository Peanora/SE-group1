import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { cacheName, includeSource, privateName, unsafeName } from './git-snapshot.mjs';
import {
  buildWorkspaceChangeSet,
  DEFAULT_MAX_CHANGE_BYTES,
  DEFAULT_MAX_DELETIONS,
  hashFileStreaming,
  toLegacyNativeChanges,
} from './workspace-change-set.mjs';
import { mountApprovedDependencies } from './worktree-deps.mjs';

export const LARGE_REPO_MAX_FILES = 200_000;
export const LARGE_REPO_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_SCAN_TIMEOUT_MS = 60_000;

const UNITY_RUNNER = 'scripts/run-unity-tests.mjs';
const TRANSIENT_CLEANUP_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function isMountedDependencyPath(rel, mountedPaths) {
  if (!mountedPaths || mountedPaths.size === 0) return false;
  for (const dep of mountedPaths) {
    if (rel === dep || rel.startsWith(`${dep}/`)) return true;
  }
  return false;
}

function assertNotTimedOut(deadline) {
  if (Date.now() > deadline) {
    throw Object.assign(new Error('大仓库源码扫描超时，请缩小扫描范围或检查磁盘状态。'), { code: 'workspace_scan_timeout' });
  }
}

function checkProjectedEntry(name, stat, rel, mountedPaths) {
  if (isMountedDependencyPath(rel, mountedPaths)) return;
  if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink > 1)) || unsafeName.test(name)) {
    throw Object.assign(
      new Error(`工作区包含符号链接、特殊文件或不安全文件名，已拒绝：${rel}`),
      { code: 'unsafe_workspace_entry', path: rel },
    );
  }
}

async function copyFileAndHash(src, dst, signal) {
  await mkdir(path.dirname(dst), { recursive: true });
  const hash = createHash('sha256');
  let size = 0;
  const reader = createReadStream(src);
  reader.on('data', chunk => {
    size += chunk.length;
    hash.update(chunk);
  });
  const writer = createWriteStream(dst, { flags: 'wx' });
  await pipeline(reader, writer, { signal });
  return { hash: hash.digest('hex'), size };
}

/**
 * Stream-project allowed source files from `sourceRoot` into `targetDir` WITHOUT loading
 * full repo bytes into Node.js RAM and WITHOUT exposing `.git`, secrets, or agent config dirs (C01 / R1 / R3).
 * @param {string} sourceRoot
 * @param {string} targetDir
 * @param {any} [options]
 */
export async function projectSourceStreaming(sourceRoot, targetDir, options = {}) {
  const {
    maxFiles = LARGE_REPO_MAX_FILES,
    maxBytes = LARGE_REPO_MAX_BYTES,
    scanTimeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
    signal,
  } = options;
  const root = await realpath(sourceRoot);
  const deadline = Date.now() + scanTimeoutMs;
  const index = new Map();
  let count = 0;
  let bytes = 0;

  async function visit(relative, depth) {
    if (depth > 64) throw new Error('工作区目录过深（超过 64 层）。');
    assertNotTimedOut(deadline);
    const names = (await readdir(path.join(root, relative))).sort();
    for (const name of names) {
      signal?.throwIfAborted();
      assertNotTimedOut(deadline);
      const rel = relative ? `${relative}/${name}` : name;
      if (rel === '.taskflow-tmp') continue;
      if (privateName.test(name) || cacheName.test(name)) continue;
      if (!includeSource(rel)) continue;
      const abs = path.join(root, rel);
      const st = await lstat(abs);
      checkProjectedEntry(name, st, rel, null);
      if (st.isDirectory()) {
        await visit(rel, depth + 1);
        continue;
      }
      if (++count > maxFiles) {
        throw Object.assign(new Error(`工作区文件数超过流式投影上限（${maxFiles}）。`), { code: 'workspace_file_limit' });
      }
      bytes += st.size;
      if (bytes > maxBytes) {
        throw Object.assign(new Error('工作区源码体积超过流式投影上限。'), { code: 'workspace_size_limit' });
      }
      const meta = await copyFileAndHash(abs, path.join(targetDir, rel), signal);
      index.set(rel, { ...meta, absolutePath: path.join(targetDir, rel) });
    }
  }

  await visit('', 0);
  return { index, stats: { files: count, bytes } };
}

/**
 * Stream-hash every regular file currently inside `dirPath` (excluding `.taskflow-tmp` and
 * platform-mounted dependency paths) so change detection NEVER trusts mtime/size alone (E02).
 * @param {string} dirPath
 * @param {any} [options]
 */
export async function scanDirectoryContentIndex(dirPath, options = {}) {
  const {
    mountedPaths = new Set(),
    sourceMode = false,
    maxFiles = LARGE_REPO_MAX_FILES,
    maxBytes = LARGE_REPO_MAX_BYTES,
    scanTimeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
    signal,
  } = options;
  const deadline = Date.now() + scanTimeoutMs;
  const index = new Map();
  let count = 0;
  let bytes = 0;

  async function visit(relative, depth) {
    if (depth > 64) throw new Error('执行目录过深（超过 64 层）。');
    assertNotTimedOut(deadline);
    const names = (await readdir(path.join(dirPath, relative))).sort();
    for (const name of names) {
      signal?.throwIfAborted();
      assertNotTimedOut(deadline);
      const rel = relative ? `${relative}/${name}` : name;
      if (rel === '.taskflow-tmp') continue;
      if (isMountedDependencyPath(rel, mountedPaths)) continue;
      if (privateName.test(name)) {
        if (sourceMode) continue;
        throw Object.assign(new Error(`原生 Agent 创建了受保护文件，未导入：${rel}`), { code: 'protected_file_created', path: rel });
      }
      const abs = path.join(dirPath, rel);
      const st = await lstat(abs);
      checkProjectedEntry(name, st, rel, mountedPaths);
      if (st.isDirectory()) {
        if (sourceMode && cacheName.test(name)) continue;
        await visit(rel, depth + 1);
        continue;
      }
      if (++count > maxFiles) {
        throw Object.assign(new Error(`执行目录文件数超过上限（${maxFiles}）。`), { code: 'workspace_file_limit' });
      }
      bytes += st.size;
      if (bytes > maxBytes) {
        throw Object.assign(new Error('执行目录总字节数超过上限。'), { code: 'workspace_size_limit' });
      }
      const meta = await hashFileStreaming(abs, signal);
      index.set(rel, { ...meta, absolutePath: abs });
    }
  }

  await visit('', 0);
  return { index, stats: { files: count, bytes } };
}

function indexesMatch(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, metaA] of a) {
    const metaB = b.get(key);
    if (!metaB || metaA.hash !== metaB.hash) return false;
  }
  return true;
}

async function cleanupDisposableDir(dirPath) {
  try {
    await rm(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  } catch (err) {
    if (!TRANSIENT_CLEANUP_CODES.has(err?.code)) throw err;
  }
}

const DEFAULT_PROJECTED_CONFIG = Object.freeze({
  allowDeleteRename: true,
  allowBinaryAssets: false,
  sharedPaths: [],
  hostRepoRoot: null,
  cacheRoot: null,
  grantStore: null,
  requireDepGrant: true,
  maxFiles: LARGE_REPO_MAX_FILES,
  maxBytes: LARGE_REPO_MAX_BYTES,
  maxChangeBytes: DEFAULT_MAX_CHANGE_BYTES,
  maxDeletions: DEFAULT_MAX_DELETIONS,
  scanTimeoutMs: DEFAULT_SCAN_TIMEOUT_MS,
});

function parseProjectedWorkspaceConfig(config) {
  const merged = { ...DEFAULT_PROJECTED_CONFIG, ...(config || {}) };
  if (!merged.workspace || !path.isAbsolute(merged.workspace) || typeof merged.canWrite !== 'function') {
    throw new Error('缺少有效的流式执行工作区或写入权限校验函数。');
  }
  merged.sharedPaths = Array.isArray(merged.sharedPaths) ? merged.sharedPaths : [];
  return merged;
}

async function installUnityRunnerGuard(execDir, baselineIndex) {
  if (!baselineIndex.has('ProjectSettings/ProjectVersion.txt') || !baselineIndex.has(UNITY_RUNNER)) {
    return null;
  }
  const stub = Buffer.from("console.error('TASKFLOW_HOST_ONLY: Unity tests run on the Taskflow host.'); process.exit(2);");
  const target = path.join(execDir, UNITY_RUNNER);
  await writeFile(target, stub);
  const runnerGuardHash = createHash('sha256').update(stub).digest('hex');
  baselineIndex.set(UNITY_RUNNER, { hash: runnerGuardHash, size: stub.length, absolutePath: target });
  return runnerGuardHash;
}

async function verifyDependencyIntegrity(depMount) {
  if (!depMount) return;
  const integrity = await depMount.verifyIntegrity();
  if (!integrity.ok) {
    const details = integrity.violations.map(v => `${v.path}(${v.reason})`).join('、');
    throw Object.assign(
      new Error(`共享依赖完整性校验失败，已拒绝导入：${details}`),
      { code: 'shared_dependency_tampered', violations: integrity.violations },
    );
  }
}

async function assertUnchangedCanonicalSource(canonicalRoot, projectedIndex, scanOpts) {
  const currentSource = await scanDirectoryContentIndex(canonicalRoot, { ...scanOpts, sourceMode: true });
  if (!indexesMatch(projectedIndex, currentSource.index)) {
    throw Object.assign(
      new Error('执行期间原始候选工作区已发生变化，已拒绝导入原生变更。'),
      { code: 'concurrent_source_mutation' },
    );
  }
}

/**
 * Large-repo streaming execution workspace (C01, C03, C04, E02):
 * - Separates Taskflow's canonical Git worktree from the CLI's disposable execution dir (no `.git`).
 * - Streams filtered source disk-to-disk (eliminating the 64 MiB / 10,000-file RAM copy cap).
 * - Optionally mounts approved dependencies via `DependencyGrant` (`isolated-copy` / `readonly-cache`).
 * - Collects verified atomic change sets with dual-end `canWrite` enforcement on writes/deletes/renames.
 * @param {any} config
 * @param {AbortSignal | undefined} signal
 * @param {(cwd: string, meta: any) => Promise<any>} execute
 */
export async function withProjectedExecutionWorkspace(config, signal, execute) {
  const opts = parseProjectedWorkspaceConfig(config);
  const canonicalRoot = await realpath(opts.workspace);
  const execDir = await mkdtemp(path.join(tmpdir(), 'tf-exec-'));
  const scanOpts = { maxFiles: opts.maxFiles, maxBytes: opts.maxBytes, scanTimeoutMs: opts.scanTimeoutMs, signal };
  let depMount = null;

  try {
    await mkdir(path.join(execDir, '.taskflow-tmp'), { recursive: true });
    const projected = await projectSourceStreaming(canonicalRoot, execDir, scanOpts);
    const baselineIndex = new Map(projected.index);
    const runnerGuardHash = await installUnityRunnerGuard(execDir, baselineIndex);

    if (opts.sharedPaths.length) {
      depMount = await mountApprovedDependencies({
        hostRepoRoot: opts.hostRepoRoot || canonicalRoot,
        executionDir: execDir,
        sharedPaths: opts.sharedPaths,
        cacheRoot: opts.cacheRoot,
        grantStore: opts.grantStore,
        requireGrant: opts.requireDepGrant,
        signal,
      });
    }

    const mountedDependencies = depMount ? depMount.mounted.map(m => ({ path: m.path, mode: m.mode })) : [];
    const result = await execute(execDir, {
      projectedFiles: projected.stats.files,
      projectedBytes: projected.stats.bytes,
      mountedDependencies,
    });
    signal?.throwIfAborted();
    await verifyDependencyIntegrity(depMount);

    const after = await scanDirectoryContentIndex(execDir, {
      ...scanOpts,
      mountedPaths: depMount?.mountedPaths || new Set(),
    });
    if (runnerGuardHash && after.index.get(UNITY_RUNNER)?.hash !== runnerGuardHash) {
      throw new Error('不能在执行目录中改写宿主 Unity 验证入口。');
    }

    const changeSet = await buildWorkspaceChangeSet({
      baselineIndex,
      afterIndex: after.index,
      canWrite: opts.canWrite,
      allowDeleteRename: opts.allowDeleteRename,
      allowBinaryAssets: opts.allowBinaryAssets,
      maxChangeBytes: opts.allowBinaryAssets ? Math.max(opts.maxChangeBytes, 24 * 1024 * 1024) : opts.maxChangeBytes,
      maxDeletions: opts.maxDeletions,
      signal,
    });
    await assertUnchangedCanonicalSource(canonicalRoot, projected.index, scanOpts);

    return { ...result, changeSet, changes: toLegacyNativeChanges(changeSet.operations) };
  } finally {
    if (depMount) await depMount.cleanup().catch(() => {});
    await cleanupDisposableDir(execDir);
  }
}
