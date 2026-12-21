import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import { privateName, unsafeName } from './git-snapshot.mjs';
import { resolveInsideWorktree } from './git-worktree.mjs';
import {
  DEFAULT_MAX_BINARY_ASSET_BYTES,
  decodeNativeChangePayload,
  isAllowedBinaryAssetPath,
  validateBinaryAssetBuffer,
} from './binary-assets.mjs';

export const DEFAULT_MAX_CHANGE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_DELETIONS = 500;
const PROTECTED_HOST_PATHS = new Set(['scripts/run-unity-tests.mjs']);
const NTFS_ADS_RE = /:[^/\\]/u;

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export async function hashFileStreaming(filePath, signal) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    const stream = createReadStream(filePath);
    const onAbort = () => {
      stream.destroy(signal.reason ?? new Error('aborted'));
    };
    if (signal?.aborted) {
      onAbort();
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('data', chunk => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    stream.on('end', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ hash: hash.digest('hex'), size });
    });
  });
}

export function normalizeRepoRelativePath(raw) {
  const clean = String(raw ?? '').replace(/\\/gu, '/').replace(/^\/+/u, '').trim();
  if (!clean || clean === '.' || clean === '..' || clean.includes('\0') || NTFS_ADS_RE.test(clean)) {
    return null;
  }
  const segments = clean.split('/');
  if (segments.length > 64) return null;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || unsafeName.test(seg)) return null;
  }
  return clean;
}

export function assertSafeChangePath(rel) {
  const clean = normalizeRepoRelativePath(rel);
  if (!clean) {
    throw Object.assign(new Error(`非法路径：${String(rel || '')}`), { code: 'invalid_change_path' });
  }
  const segments = clean.split('/');
  if (segments.some(seg => privateName.test(seg))) {
    throw Object.assign(new Error(`禁止变更受保护路径：${clean}`), { code: 'protected_change_path' });
  }
  if (PROTECTED_HOST_PATHS.has(clean)) {
    throw Object.assign(new Error(`禁止修改宿主验证入口：${clean}`), { code: 'protected_change_path' });
  }
  return clean;
}

function detectCaseCollisions(paths) {
  const seen = new Map();
  for (const rel of paths) {
    const lower = rel.toLowerCase();
    const prev = seen.get(lower);
    if (prev && prev !== rel) {
      throw Object.assign(
        new Error(`变更集存在大小写冲突路径：${prev} 与 ${rel}`),
        { code: 'case_collision', paths: [prev, rel] },
      );
    }
    seen.set(lower, rel);
  }
}

function collectDeletedEntries({ baselineIndex, afterIndex, canWrite, allowDeleteRename, maxDeletions, signal }, outOfScope) {
  const deletedEntries = [];
  for (const [rel, baseMeta] of baselineIndex) {
    signal?.throwIfAborted();
    if (afterIndex.has(rel)) continue;
    assertSafeChangePath(rel);
    if (!allowDeleteRename) {
      throw Object.assign(
        new Error('当前策略未开启安全删除或重命名导入，请保留原文件。'),
        { code: 'delete_rename_forbidden', path: rel },
      );
    }
    if (!canWrite(rel)) {
      outOfScope.push(rel);
      continue;
    }
    deletedEntries.push({ op: 'delete', path: rel, expectedBaseHash: baseMeta.hash, size: baseMeta.size });
  }
  if (deletedEntries.length > maxDeletions) {
    throw Object.assign(
      new Error(`单次删除文件数量（${deletedEntries.length}）超过上限 ${maxDeletions}，已拒绝导入。`),
      { code: 'deletion_budget_exceeded' },
    );
  }
  return deletedEntries;
}

function indexDeletedByHash(deletedEntries) {
  const deletedByHash = new Map();
  for (const del of deletedEntries) {
    const bucket = deletedByHash.get(del.expectedBaseHash) || [];
    bucket.push(del.path);
    deletedByHash.set(del.expectedBaseHash, bucket);
  }
  return deletedByHash;
}

function buildWriteOperation({ rel, raw, baseMeta, renamedFrom, allowBinaryAssets, maxBinaryAssetBytes }) {
  const contentHash = sha256Buffer(raw);
  const isText = isUtf8(raw) && !raw.includes(0);
  if (isText) {
    return {
      op: 'write',
      path: rel,
      content: raw.toString('utf8'),
      contentHash,
      expectedBaseHash: baseMeta ? baseMeta.hash : null,
      ...(renamedFrom ? { renamedFrom } : {}),
    };
  }
  if (!allowBinaryAssets || !isAllowedBinaryAssetPath(rel)) {
    throw Object.assign(new Error(`仅支持导入 UTF-8 文本变更：${rel}`), { code: 'non_utf8_change', path: rel });
  }
  validateBinaryAssetBuffer(rel, raw, maxBinaryAssetBytes);
  return {
    op: 'write',
    path: rel,
    encoding: 'base64',
    contentBase64: raw.toString('base64'),
    contentHash,
    expectedBaseHash: baseMeta ? baseMeta.hash : null,
    ...(renamedFrom ? { renamedFrom } : {}),
  };
}

async function collectWrittenCandidates({
  baselineIndex,
  afterIndex,
  canWrite,
  maxChangeBytes,
  allowBinaryAssets = false,
  maxBinaryAssetBytes = DEFAULT_MAX_BINARY_ASSET_BYTES,
  signal,
}, deletedByHash, outOfScope) {
  const writtenCandidates = [];
  let totalBytes = 0;
  for (const [rel, afterMeta] of afterIndex) {
    signal?.throwIfAborted();
    const baseMeta = baselineIndex.get(rel);
    if (baseMeta && baseMeta.hash === afterMeta.hash) continue;
    assertSafeChangePath(rel);
    if (!canWrite(rel)) {
      outOfScope.push(rel);
      continue;
    }
    const raw = afterMeta.buffer ?? await readFile(afterMeta.absolutePath, { signal });
    const contentHash = sha256Buffer(raw);
    totalBytes += raw.length;
    if (totalBytes > maxChangeBytes) {
      throw Object.assign(
        new Error(`变更总字节数超过上限（${Math.round(maxChangeBytes / (1024 * 1024))} MiB），未导入。`),
        { code: 'change_budget_exceeded' },
      );
    }
    const renameCandidates = !baseMeta ? deletedByHash.get(contentHash) : null;
    const renamedFrom = renameCandidates?.length ? renameCandidates.shift() : null;
    writtenCandidates.push(buildWriteOperation({
      rel,
      raw,
      baseMeta,
      renamedFrom,
      allowBinaryAssets,
      maxBinaryAssetBytes,
    }));
  }
  return { writtenCandidates, totalBytes };
}

function computeOperationsDigest(operations) {
  return sha256Buffer(Buffer.from(JSON.stringify(operations.map(o => ({
    op: o.op,
    path: o.path,
    hash: o.op === 'write' ? o.contentHash : null,
    expectedBaseHash: o.expectedBaseHash,
  })))));
}

/**
 * Build a verified atomic NativeChange[] set from baseline content hashes (`Map<rel, { hash, size }>`)
 * and post-execution files (`Map<rel, { hash, size, absolutePath }>`).
 * Always uses content hashes (never trusts mtime/size alone - E02), enforces dual-end `canWrite`
 * on deletions/renames (C04), and counts deletions against change budgets.
 * @param {any} input
 */
export async function buildWorkspaceChangeSet({
  baselineIndex,
  afterIndex,
  canWrite,
  allowDeleteRename = false,
  allowBinaryAssets = false,
  maxBinaryAssetBytes = DEFAULT_MAX_BINARY_ASSET_BYTES,
  maxChangeBytes = DEFAULT_MAX_CHANGE_BYTES,
  maxDeletions = DEFAULT_MAX_DELETIONS,
  signal,
}) {
  if (typeof canWrite !== 'function') {
    throw new Error('构建变更集需要提供 canWrite 权限校验函数。');
  }

  detectCaseCollisions([...afterIndex.keys()]);
  const outOfScope = [];
  const deletedEntries = collectDeletedEntries(
    { baselineIndex, afterIndex, canWrite, allowDeleteRename, maxDeletions, signal },
    outOfScope,
  );
  const deletedByHash = indexDeletedByHash(deletedEntries);
  const { writtenCandidates, totalBytes } = await collectWrittenCandidates(
    { baselineIndex, afterIndex, canWrite, maxChangeBytes, allowBinaryAssets, maxBinaryAssetBytes, signal },
    deletedByHash,
    outOfScope,
  );

  if (outOfScope.length) {
    throw Object.assign(
      new Error('原生 Agent 的变更超出任务写入范围，未导入。文件 ' + outOfScope.slice(0, 8).join('、')),
      { code: 'native_out_of_scope', outOfScopePaths: outOfScope.slice(0, 16) },
    );
  }

  const operations = [
    ...deletedEntries.map(({ op, path: rel, expectedBaseHash }) => ({ op, path: rel, expectedBaseHash })),
    ...writtenCandidates,
  ];
  return {
    operations,
    digest: computeOperationsDigest(operations),
    stats: {
      writes: writtenCandidates.length,
      deletes: deletedEntries.length,
      renames: writtenCandidates.filter(c => Boolean(c.renamedFrom)).length,
      totalBytes,
    },
  };
}

/**
 * Convert unified atomic change-set operations into legacy `{ path, content | deleted: true }` array.
 * @param {any[]} operations
 */
export function toLegacyNativeChanges(operations) {
  return (operations || []).map(op => {
    if (op.op === 'delete') return { path: op.path, deleted: true };
    if (op.encoding === 'base64') {
      return {
        path: op.path,
        encoding: 'base64',
        contentBase64: op.contentBase64,
        ...(op.renamedFrom ? { renamedFrom: op.renamedFrom } : {}),
      };
    }
    return { path: op.path, content: op.content, ...(op.renamedFrom ? { renamedFrom: op.renamedFrom } : {}) };
  });
}

async function prepareAtomicOperation(worktreePath, op, canWrite) {
  const clean = assertSafeChangePath(op.path);
  if (!canWrite(clean)) {
    throw Object.assign(new Error(`变更路径超出允许写入范围：${clean}`), { code: 'native_out_of_scope', outOfScopePaths: [clean] });
  }
  const target = resolveInsideWorktree(worktreePath, clean);
  if (!existsSync(target)) {
    if (op.expectedBaseHash) {
      const action = op.op === 'delete' ? '待删除' : '待修改';
      throw Object.assign(new Error(`${action}文件 ${clean} 已不存在，基线不一致，已中止原子导入。`), { code: 'base_hash_mismatch', path: clean });
    }
    return { op, clean, target, existed: false, previousContent: null };
  }
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw Object.assign(new Error(`目标不是普通文件，拒绝写入：${clean}`), { code: 'unsafe_target_file' });
  }
  const previousContent = await readFile(target);
  if (op.expectedBaseHash !== undefined && op.expectedBaseHash !== null && sha256Buffer(previousContent) !== op.expectedBaseHash) {
    throw Object.assign(
      new Error(`文件 ${clean} 在执行期间已发生变化（基线哈希不匹配），已中止原子导入。`),
      { code: 'base_hash_mismatch', path: clean },
    );
  }
  return { op, clean, target, existed: true, previousContent };
}

async function rollbackAppliedOperations(applied) {
  for (let i = applied.length - 1; i >= 0; i -= 1) {
    const item = applied[i];
    try {
      if (item.existed && item.previousContent !== null) {
        await mkdir(path.dirname(item.target), { recursive: true });
        await writeFile(item.target, item.previousContent);
      } else if (existsSync(item.target)) {
        await rm(item.target, { force: true });
      }
    } catch {
      /* best-effort rollback continues for remaining files */
    }
  }
}

/**
 * Atomically apply a verified `NativeChange[]` batch onto a canonical worktree (E03).
 * Pre-validates ALL paths, permissions, and `expectedBaseHash` before mutating disk;
 * rolls back every earlier write/delete if any step fails so partial edits NEVER persist.
 * @param {string} worktreePath
 * @param {any[]} operations
 * @param {{ canWrite?: (rel: string) => boolean, injectFailureAt?: number }} [options]
 */
export async function applyChangeSetAtomically(worktreePath, operations, options = {}) {
  const canWrite = typeof options.canWrite === 'function' ? options.canWrite : () => true;
  const list = Array.isArray(operations) ? operations : [];
  const prepared = [];
  for (const op of list) {
    prepared.push(await prepareAtomicOperation(worktreePath, op, canWrite));
  }

  const applied = [];
  try {
    for (let i = 0; i < prepared.length; i += 1) {
      if (Number.isInteger(options.injectFailureAt) && options.injectFailureAt === i) {
        throw new Error(`injected atomic apply failure at index ${i}`);
      }
      const item = prepared[i];
      if (item.op.op === 'delete') {
        if (existsSync(item.target)) await unlink(item.target);
      } else {
        await mkdir(path.dirname(item.target), { recursive: true });
        await writeFile(item.target, decodeNativeChangePayload(item.op));
      }
      applied.push(item);
    }
  } catch (err) {
    await rollbackAppliedOperations(applied);
    throw err;
  }

  return {
    appliedCount: applied.length,
    writtenPaths: applied.filter(a => a.op.op === 'write').map(a => a.clean),
    deletedPaths: applied.filter(a => a.op.op === 'delete').map(a => a.clean),
  };
}
