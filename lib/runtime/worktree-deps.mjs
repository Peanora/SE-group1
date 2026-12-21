import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, realpath, rm, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../core/documents.mjs';
import { privateName, unsafeName } from './git-snapshot.mjs';

export const ALLOWED_DEP_MODES = Object.freeze(['none', 'isolated-copy', 'readonly-cache', 'readonly-mount']);
const FORBIDDEN_HOST_WRITABLE_MODES = new Set(['host-writable-junction', 'writable-junction', 'symlink']);
const SAFE_SHARED_TOP_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  'vendor',
  '.pnpm-store',
  'bower_components',
  'packages',
]);

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

function normalizeSharedEntryPath(raw) {
  const clean = String(raw ?? '').trim().replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
  if (!clean || clean.includes('..') || clean.includes('\0')) return null;
  const parts = clean.split('/');
  if (parts.length > 3) return null;
  if (parts.some(p => !p || privateName.test(p) || unsafeName.test(p))) return null;
  if (!SAFE_SHARED_TOP_DIRS.has(parts[parts.length - 1])) return null;
  return clean;
}

function normalizeLockfilePath(raw) {
  const clean = String(raw ?? '').trim().replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
  if (!clean || clean.includes('..') || clean.includes('\0')) return null;
  const parts = clean.split('/');
  if (parts.some(p => !p || privateName.test(p) || unsafeName.test(p))) return null;
  return clean;
}

/**
 * Normalize `worktree.sharedPaths` entries from `.taskflow/project.json`.
 * Rejects host-writable junction modes so shared deps can never silently poison host or acceptance (C03).
 * @param {any} rawList
 */
export function normalizeSharedPaths(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const rawObj = typeof item === 'string' ? { path: item, mode: 'isolated-copy' } : item;
    if (!rawObj || typeof rawObj !== 'object') continue;
    const rel = normalizeSharedEntryPath(rawObj.path);
    if (!rel || seen.has(rel.toLowerCase())) continue;
    const mode = String(rawObj.mode || 'isolated-copy').trim();
    if (FORBIDDEN_HOST_WRITABLE_MODES.has(mode)) {
      throw new HttpError(403, `禁止在受信任执行与验收中使用可写宿主依赖链接模式（${mode}），请改用 isolated-copy 或 readonly-cache。`);
    }
    if (!ALLOWED_DEP_MODES.includes(mode)) continue;
    seen.add(rel.toLowerCase());
    out.push({
      path: rel,
      mode,
      lockfile: normalizeLockfilePath(rawObj.lockfile),
    });
  }
  return out;
}

export function computeDependencyPolicyFingerprint(sharedPaths = []) {
  return sha256Hex(JSON.stringify(normalizeSharedPaths(sharedPaths)));
}

async function hashLockfile(repoRoot, lockfile) {
  if (!lockfile) return '';
  const target = path.resolve(repoRoot, lockfile);
  if (!existsSync(target)) return '';
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isFile()) return '';
  return sha256Hex(await readFile(target));
}

async function computeDirectorySentinel(dirPath, maxEntries = 200) {
  if (!existsSync(dirPath)) return '';
  const hash = createHash('sha256');
  let count = 0;
  async function visit(current, depth) {
    if (depth > 3 || count >= maxEntries) return;
    const names = (await readdir(current)).sort();
    for (const name of names) {
      if (count >= maxEntries) break;
      const full = path.join(current, name);
      const st = await lstat(full);
      count += 1;
      hash.update(`${depth}:${name}:${st.size}:${st.isDirectory() ? 'd' : 'f'}\n`);
      if (st.isDirectory() && depth < 2) await visit(full, depth + 1);
    }
  }
  await visit(dirPath, 0);
  return hash.digest('hex');
}

/**
 * Out-of-repo trust grant store for `worktree.sharedPaths` (C03 / R2).
 * A repo manifest can request dependency sharing, but execution permission is ONLY
 * granted by Taskflow's out-of-repo control plane.
 * @param {string} storeFilePath
 */
export function openDependencyGrantStore(storeFilePath) {
  const resolved = path.resolve(storeFilePath);
  mkdirSync(path.dirname(resolved), { recursive: true });

  const load = () => {
    if (!existsSync(resolved)) return { grants: {} };
    try {
      const parsed = JSON.parse(readFileSync(resolved, 'utf8'));
      return parsed && typeof parsed === 'object' && parsed.grants ? parsed : { grants: {} };
    } catch {
      return { grants: {} };
    }
  };

  const save = data => {
    writeFileSync(resolved, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  };

  const repoKey = repoPath => path.resolve(String(repoPath || '')).toLowerCase();

  return {
    approve({ projectId = '', repoPath, sharedPaths, approvedBy = 'local-owner', lockfileHash = '' }) {
      const normalized = normalizeSharedPaths(sharedPaths);
      const manifestFingerprint = computeDependencyPolicyFingerprint(normalized);
      const data = load();
      const key = repoKey(repoPath);
      const record = {
        projectId: String(projectId || ''),
        repoPath: path.resolve(repoPath),
        manifestFingerprint,
        lockfileHash: String(lockfileHash || ''),
        sharedPaths: normalized,
        approvedBy: String(approvedBy || 'local-owner'),
        approvedAt: new Date().toISOString(),
      };
      data.grants[key] = record;
      save(data);
      return record;
    },
    isApproved({ repoPath, sharedPaths, lockfileHash = '' }) {
      const normalized = normalizeSharedPaths(sharedPaths);
      if (!normalized.length) return { approved: true, reason: 'none_requested', grant: null };
      const data = load();
      const grant = data.grants[repoKey(repoPath)] || null;
      const manifestFingerprint = computeDependencyPolicyFingerprint(normalized);
      if (!grant) return { approved: false, reason: 'grant_missing', manifestFingerprint, grant: null };
      if (grant.manifestFingerprint !== manifestFingerprint) {
        return { approved: false, reason: 'fingerprint_mismatch', manifestFingerprint, grant };
      }
      if (grant.lockfileHash && lockfileHash && grant.lockfileHash !== lockfileHash) {
        return { approved: false, reason: 'lockfile_changed', manifestFingerprint, grant };
      }
      return { approved: true, reason: 'approved', manifestFingerprint, grant };
    },
    revoke(repoPath) {
      const data = load();
      delete data.grants[repoKey(repoPath)];
      save(data);
      return { revoked: true };
    },
  };
}

function assertDependencyGrantApproved({ requireGrant, grantStore, resolvedHost, entries, combinedLockHash }) {
  if (!requireGrant) return;
  if (!grantStore) {
    throw new HttpError(403, '依赖共享需要仓库外依赖授权存储（DependencyGrant）确认。');
  }
  const check = grantStore.isApproved({ repoPath: resolvedHost, sharedPaths: entries, lockfileHash: combinedLockHash });
  if (!check.approved) {
    throw new HttpError(403, `依赖共享未获授权或清单/锁文件已变更（${check.reason}），拒绝挂载。`);
  }
}

async function mountSingleDependencyEntry(entry, { resolvedHost, executionDir, cacheRoot, combinedLockHash }) {
  const src = path.resolve(resolvedHost, entry.path);
  const relFromHost = path.relative(resolvedHost, src);
  if (relFromHost.startsWith('..') || path.isAbsolute(relFromHost) || !existsSync(src)) {
    return { skipped: { path: entry.path, reason: 'source_missing' } };
  }
  const srcStat = await lstat(src);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new HttpError(403, `宿主依赖路径 ${entry.path} 是符号链接或非目录，已拒绝共享挂载。`);
  }

  const hostSentinelBefore = await computeDirectorySentinel(src);
  const dst = path.resolve(executionDir, entry.path);
  await mkdir(path.dirname(dst), { recursive: true });

  if (entry.mode === 'readonly-cache' && cacheRoot) {
    const cacheKey = sha256Hex(`${resolvedHost}:${entry.path}:${combinedLockHash || hostSentinelBefore}`).slice(0, 16);
    const cacheDir = path.join(path.resolve(cacheRoot), `dep-${cacheKey}`);
    if (!existsSync(cacheDir)) {
      await mkdir(path.dirname(cacheDir), { recursive: true });
      await cp(src, cacheDir, { recursive: true, dereference: false });
    }
    const cacheSentinelBefore = await computeDirectorySentinel(cacheDir);
    await symlink(cacheDir, dst, process.platform === 'win32' ? 'junction' : 'dir');
    return {
      mounted: {
        path: entry.path,
        mode: entry.mode,
        target: dst,
        backingDir: cacheDir,
        hostSource: src,
        hostSentinelBefore,
        backingSentinelBefore: cacheSentinelBefore,
        isLink: true,
      },
    };
  }

  await cp(src, dst, { recursive: true, dereference: false });
  return {
    mounted: {
      path: entry.path,
      mode: 'isolated-copy',
      target: dst,
      backingDir: dst,
      hostSource: src,
      hostSentinelBefore,
      backingSentinelBefore: hostSentinelBefore,
      isLink: false,
    },
  };
}

function createDependencyMountHandle(mounted, skipped) {
  return {
    mounted,
    skipped,
    mountedPaths: new Set(mounted.map(m => m.path)),
    async verifyIntegrity() {
      const violations = [];
      for (const item of mounted) {
        const hostAfter = await computeDirectorySentinel(item.hostSource);
        if (hostAfter !== item.hostSentinelBefore) {
          violations.push({ path: item.path, reason: 'host_dependency_mutated' });
        }
        if (item.isLink) {
          const st = await lstat(item.target).catch(() => null);
          if (!st || !st.isSymbolicLink()) {
            violations.push({ path: item.path, reason: 'mount_link_replaced' });
          } else if (await computeDirectorySentinel(item.backingDir) !== item.backingSentinelBefore) {
            violations.push({ path: item.path, reason: 'readonly_cache_mutated' });
          }
        }
      }
      return { ok: violations.length === 0, checked: mounted.length, violations };
    },
    async cleanup() {
      for (const item of mounted) {
        try {
          if (item.isLink) {
            const st = await lstat(item.target).catch(() => null);
            if (st?.isSymbolicLink()) await unlink(item.target);
          } else if (existsSync(item.target)) {
            await rm(item.target, { recursive: true, force: true, maxRetries: 4 });
          }
        } catch {
          /* cleanup is best-effort inside disposable dir */
        }
      }
    },
  };
}

/**
 * Materialize approved shared dependencies into an execution directory without
 * exposing writable junctions to the user's live host `node_modules` (C03).
 * @param {any} options
 */
export async function mountApprovedDependencies({
  hostRepoRoot,
  executionDir,
  sharedPaths = [],
  cacheRoot,
  grantStore = null,
  requireGrant = true,
  signal,
}) {
  const entries = normalizeSharedPaths(sharedPaths).filter(e => e.mode !== 'none');
  if (!entries.length) {
    return { mounted: [], skipped: [], mountedPaths: new Set(), verifyIntegrity: async () => ({ ok: true, checked: 0 }), cleanup: async () => {} };
  }

  const resolvedHost = await realpath(hostRepoRoot);
  const lockHashes = [];
  for (const e of entries) {
    lockHashes.push(`${e.path}:${await hashLockfile(resolvedHost, e.lockfile)}`);
  }
  const combinedLockHash = sha256Hex(lockHashes.join('|'));
  assertDependencyGrantApproved({ requireGrant, grantStore, resolvedHost, entries, combinedLockHash });

  const mounted = [];
  const skipped = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    const res = await mountSingleDependencyEntry(entry, { resolvedHost, executionDir, cacheRoot, combinedLockHash });
    if (res.skipped) skipped.push(res.skipped);
    else if (res.mounted) mounted.push(res.mounted);
  }
  return createDependencyMountHandle(mounted, skipped);
}
