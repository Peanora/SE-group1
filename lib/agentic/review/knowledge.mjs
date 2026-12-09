import { readFile, mkdir, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const fingerprint = value => createHash('sha256').update(value).digest('hex');
const seed = JSON.parse(await readFile(new URL('./checklist-seed.json', import.meta.url), 'utf8'));

export async function readReviewKnowledge(directory) {
  if (!directory) return { version: seed.version, items: seed.items.map(item => ({ ...item, hits: 0 })), closed: [], reviews: [] };
  const filename = path.join(directory, 'checklists.json');
  try {
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error('Unsafe review knowledge file.');
    const data = JSON.parse(await readFile(filename, 'utf8'));
    if (data.version !== seed.version || !Array.isArray(data.items) || !Array.isArray(data.closed) || !Array.isArray(data.reviews)) throw new Error('Invalid review knowledge.');
    return data;
  } catch (error) { if (error.code === 'ENOENT') return readReviewKnowledge(); throw error; }
}

async function ensureSafeKnowledgeDir(directory, reviewId, review) {
  if (!path.isAbsolute(directory || '') || path.resolve(directory) === path.parse(directory).root
    || typeof reviewId !== 'string' || !reviewId.trim() || typeof review?.runId !== 'string' || !review.runId) {
    throw new Error('Review requires an absolute data directory and stable run-scoped reviewId.');
  }
  await mkdir(directory, { recursive: true });
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Unsafe review knowledge directory.');
}

async function acquireKnowledgeLock(lock) {
  for (let index = 0; index < 100; index++) {
    try { await mkdir(lock); return; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  throw new Error('Review knowledge locked; owner must be reconciled.');
}

function isLearnableClosedBug(item) {
  return item.status === 'closed' && item.closureEvidence && item.rootCause && item.rootCause !== '未提供';
}

function recordClosedBugs(data, runId, closedBugs) {
  for (const bug of closedBugs.filter(isLearnableClosedBug)) {
    const id = fingerprint(JSON.stringify([runId, bug.originCommit, bug.key, bug.closureEvidence.candidateCommit, bug.closureEvidence.sourceHash]));
    if (data.closed.includes(id)) continue;
    const itemId = bug.checklistId || `CAND-${fingerprint(bug.rootCause).slice(0, 12)}`;
    let item = data.items.find(entry => entry.id === itemId || entry.rootCauses.includes(bug.rootCause));
    if (!item) {
      item = { id: itemId, title: bug.rootCause, rootCauses: [bug.rootCause], ruleIds: [], candidate: true, hits: 0 };
      data.items.push(item);
    }
    item.hits++;
    data.closed.push(id);
  }
}

/** Atomic process-safe append, exact event identities make retries idempotent.
 * A stale lock is reported, never guessed safe or automatically deleted. */
export async function recordReviewKnowledge(directory, { reviewId, review, closedBugs = [] }) {
  await ensureSafeKnowledgeDir(directory, reviewId, review);
  const lock = path.join(directory, '.checklists.lock');
  await acquireKnowledgeLock(lock);
  const temporary = path.join(directory, `.checklists-${randomUUID()}.tmp`);
  try {
    const data = await readReviewKnowledge(directory);
    const existing = data.reviews.find(item => item.id === reviewId);
    const event = { id: reviewId, ...review };
    if (existing && JSON.stringify(existing) !== JSON.stringify(event)) throw new Error('Same review identity has different evidence.');
    if (!existing) data.reviews.push(event);
    recordClosedBugs(data, review.runId, closedBugs);
    const serialized = JSON.stringify(data, null, 2);
    if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) throw new Error('Review knowledge is full; archive it explicitly before continuing.');
    await writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path.join(directory, 'checklists.json'));
    return data;
  } finally {
    await rm(temporary, { force: true });
    await rm(lock, { recursive: true });
  }
}
