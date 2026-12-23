import { randomUUID } from 'node:crypto';
import { rmSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const tails = new Map();
const waiters = new Map();

async function enqueue(key, signal) {
  const prior = tails.get(key) ?? Promise.resolve();
  let leave;
  const tail = prior.then(() => new Promise(resolve => { leave = resolve; }));
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  let cancel;
  const abort = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
  });
  try {
    signal?.throwIfAborted();
    await Promise.race([prior, abort]);
    return leave;
  } catch (error) {
    prior.then(() => leave());
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// Serialize compare-and-replace across processes. SQLite releases its guard on process death.
function guarded(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { return fn(); } finally { db.exec('ROLLBACK'); }
}

function readLease(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function replace(file, value) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx' });
  renameSync(temp, file);
}

function requestYield(file, lease) {
  if (!/^[a-f0-9-]{36}$/u.test(lease?.leaseId)) return;
  try { writeFileSync(path.join(path.dirname(file), 'yield-' + lease.leaseId), '', { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

function claim(file, stageDir, { staleMs = 30000, isProcessAlive = alive }) {
  const old = readLease(file);
  const now = Date.now();
  if (old) {
    const last = old.heartbeatAt ?? old.startedAt;
    const age = now - (typeof last === 'number' ? last : Date.parse(last));
    if (!(age > staleMs) || isProcessAlive(old.pid)) {
      requestYield(file, old);
      return null;
    }
    mkdirSync(path.join(stageDir, 'metadata'), { recursive: true });
    replace(path.join(stageDir, 'metadata/state.json'), { state: 'DIRTY' });
    unlinkSync(file);
  }
  const lease = { leaseId: randomUUID(), pid: process.pid, startedAt: now, heartbeatAt: now, state: 'HELD' };
  writeFileSync(file, JSON.stringify(lease), { flag: 'wx' });
  return lease;
}

function held(db, file, lease, leave, heartbeatMs) {
  const owned = () => readLease(file)?.leaseId === lease.leaseId;
  const timer = setInterval(() => {
    try {
      guarded(db, () => {
        if (owned()) replace(file, { ...lease, heartbeatAt: Date.now() });
      });
    } catch { /* A live PID still prevents reclamation. Retry next beat. */ }
  }, heartbeatMs);
  timer.unref();
  let released = false;
  return { ...lease, async release() {
    if (released) return;
    released = true;
    clearInterval(timer);
    try { guarded(db, () => { if (owned()) unlinkSync(file); }); }
    finally { db.close(); leave(); }
    rmSync(path.join(path.dirname(file), 'yield-' + lease.leaseId), { force: true });
  } };
}

export async function acquireVerifyStageLock(options) {
  const { stageDir, stageKey = path.resolve(stageDir), signal, pollMs = 50, heartbeatMs = 5000 } = options;
  const file = path.join(stageDir, 'lock/lease.json');
  waiters.set(stageKey, (waiters.get(stageKey) ?? 0) + 1);
  const leave = await enqueue(stageKey, signal).finally(() => {
    const count = waiters.get(stageKey) - 1;
    if (count) waiters.set(stageKey, count);
    else waiters.delete(stageKey);
  });
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const dir = path.join(stageDir, 'lock');
    mkdirSync(dir, { recursive: true });

    db = new DatabaseSync(path.join(dir, 'guard.sqlite'));
    db.exec('PRAGMA busy_timeout=1000');
    for (;;) {
      signal?.throwIfAborted();
      const lease = guarded(db, () => claim(file, stageDir, options));
      if (lease) return { ...held(db, file, lease, leave, heartbeatMs), queued: () => waiters.has(stageKey) };
      await delay(pollMs, undefined, { signal });
    }
  } catch (error) {
    db?.close();
    leave();
    throw error;
  }
}
