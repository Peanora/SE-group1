// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SNAPSHOT_VERSION = 1;
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_FILES = 400;

function sha256(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function safeRunFileName(runId) {
  return `${sha256(String(runId)).slice(0, 32)}.json`;
}

function resolveSnapshotDirs(reviewDataDir) {
  if (typeof reviewDataDir !== 'string' || !path.isAbsolute(reviewDataDir)) return null;
  const resolved = path.resolve(reviewDataDir);
  if (resolved === path.parse(resolved).root) return null;
  const root = path.join(resolved, 'review-snapshots');
  return {
    root,
    blobsDir: path.join(root, 'blobs'),
    runsDir: path.join(root, 'runs'),
  };
}

function blobPath(blobsDir, hashHex) {
  return path.join(blobsDir, hashHex.slice(0, 2), `${hashHex}.blob`);
}

async function writeBlobOnce(blobsDir, content) {
  const text = String(content ?? '');
  const hashHex = sha256(text);
  const target = blobPath(blobsDir, hashHex);
  const existing = await lstat(target).catch(() => null);
  if (existing?.isFile() && !existing.isSymbolicLink()) {
    return { sha256: hashHex, bytes: Buffer.byteLength(text, 'utf8') };
  }
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    if (err?.code !== 'EEXIST') throw err;
  }
  return { sha256: hashHex, bytes: Buffer.byteLength(text, 'utf8') };
}

async function readVerifiedBlob(blobsDir, entry) {
  if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.sha256)) {
    return null;
  }
  const target = blobPath(blobsDir, entry.sha256);
  const info = await lstat(target).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_SNAPSHOT_FILE_BYTES) return null;
  const content = await readFile(target, 'utf8').catch(() => null);
  if (typeof content !== 'string' || sha256(content) !== entry.sha256) return null;
  return { path: entry.path, content };
}

function isValidSavePayload(payload) {
  return Boolean(
    payload.complete
    && typeof payload.runId === 'string' && payload.runId.trim()
    && Array.isArray(payload.files) && payload.files.length > 0 && payload.files.length <= MAX_SNAPSHOT_FILES,
  );
}

async function storeSnapshotFiles(blobsDir, files) {
  const fileEntries = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string') continue;
    const body = String(file.content ?? '');
    if (Buffer.byteLength(body, 'utf8') > MAX_SNAPSHOT_FILE_BYTES) return null;
    const meta = await writeBlobOnce(blobsDir, body);
    fileEntries.push({ path: file.path, sha256: meta.sha256, bytes: meta.bytes });
  }
  return fileEntries;
}

/**
 * Persist a completed review's candidate + test file snapshot using content-addressed
 * blobs so incremental review survives process restarts and can be reused across
 * iterate runs via `parentRunId`.
 * @param {string|null|undefined} reviewDataDir
 * @param {{ runId?: string|null, candidateCommit?: string, sourceHash?: string, complete?: boolean, verdict?: string, routing?: string, files?: Array<{ path: string, content: string }> }} payload
 */
export async function saveReviewSnapshot(reviewDataDir, payload = {}) {
  const dirs = resolveSnapshotDirs(reviewDataDir);
  if (!dirs || !isValidSavePayload(payload)) return false;
  try {
    await mkdir(dirs.runsDir, { recursive: true, mode: 0o700 });
    const fileEntries = await storeSnapshotFiles(dirs.blobsDir, payload.files || []);
    if (!fileEntries) return false;
    const record = {
      version: SNAPSHOT_VERSION,
      runId: String(payload.runId).trim(),
      candidateCommit: String(payload.candidateCommit || ''),
      sourceHash: String(payload.sourceHash || ''),
      complete: true,
      verdict: String(payload.verdict || ''),
      routing: String(payload.routing || ''),
      savedAt: new Date().toISOString(),
      files: fileEntries,
    };
    const metaPath = path.join(dirs.runsDir, safeRunFileName(record.runId));
    const tmp = `${metaPath}.${randomUUID().slice(0, 8)}.tmp`;
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, metaPath);
    return true;
  } catch {
    return false;
  }
}

async function readSnapshotMetaFile(metaPath) {
  const info = await lstat(metaPath).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > MAX_SNAPSHOT_FILE_BYTES) return null;
  try {
    return JSON.parse(await readFile(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

function isUsableSnapshotRecord(record, requireAccepted) {
  if (!record || record.version !== SNAPSHOT_VERSION || record.complete !== true || !Array.isArray(record.files)) {
    return false;
  }
  return !requireAccepted || (record.verdict === 'pass' && record.routing === 'accepted');
}

async function hydrateSnapshotFiles(blobsDir, entries) {
  const files = [];
  for (const entry of entries) {
    const hydrated = await readVerifiedBlob(blobsDir, entry);
    if (!hydrated) return null; // Fail-closed on any missing or tampered blob.
    files.push(hydrated);
  }
  return files;
}

async function readRunSnapshotRecord(dirs, runId, requireAccepted) {
  if (typeof runId !== 'string' || !runId.trim()) return null;
  const record = await readSnapshotMetaFile(path.join(dirs.runsDir, safeRunFileName(runId.trim())));
  if (!isUsableSnapshotRecord(record, requireAccepted)) return null;
  const files = await hydrateSnapshotFiles(dirs.blobsDir, record.files);
  if (!files) return null;
  return {
    files,
    candidateCommit: record.candidateCommit || null,
    sourceHash: record.sourceHash || null,
    sourceRunId: record.runId,
    savedAt: record.savedAt || null,
  };
}

/**
 * Restore a verified review snapshot from disk: first for the same `runId`
 * (cross-process resume/retry), then for an accepted `parentRunId` (cross-run
 * incremental iteration). Returns `null` on miss or integrity error (fail-closed
 * fallback to full review).
 * @param {string|null|undefined} reviewDataDir
 * @param {{ runId?: string|null, parentRunId?: string|null }} [identity]
 */
export async function loadReviewSnapshot(reviewDataDir, identity = {}) {
  const dirs = resolveSnapshotDirs(reviewDataDir);
  if (!dirs) return null;
  const own = await readRunSnapshotRecord(dirs, identity?.runId, false);
  if (own) return { ...own, baselineSource: 'persisted_run' };
  const parent = await readRunSnapshotRecord(dirs, identity?.parentRunId, true);
  if (parent) return { ...parent, baselineSource: 'parent_run' };
  return null;
}

export async function clearReviewSnapshot(reviewDataDir, runId) {
  const dirs = resolveSnapshotDirs(reviewDataDir);
  if (!dirs || typeof runId !== 'string' || !runId.trim()) return false;
  await rm(path.join(dirs.runsDir, safeRunFileName(runId.trim())), { force: true }).catch(() => {});
  return true;
}
