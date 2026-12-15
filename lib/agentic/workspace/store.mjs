import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { digest, hashJson } from './library.mjs';
import { sealedInput, taskById } from './tickets.mjs';

export function logEvent(job, id, message, type = 'decision') {
  job.events.push({ time: new Date().toISOString(), id, message, type });
  if (job.events.length > 360) job.events.shift();
}
export function createLedger(base) {
  mkdirSync(base, { recursive: true });
  const db = new DatabaseSync(path.join(base, 'tickets.sqlite'));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;' +
      'CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, owner TEXT NOT NULL, updated TEXT NOT NULL, state TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS outcomes(run TEXT NOT NULL, node TEXT NOT NULL, digest TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY(run,node,digest))',
  );
  const save = db.prepare(
    'INSERT INTO sessions VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,updated=excluded.updated',
  );
  const put = db.prepare('INSERT OR IGNORE INTO outcomes VALUES(?,?,?,?)');
  const get = db.prepare('SELECT value FROM outcomes WHERE run=? AND node=? AND digest=?');
  const lookup = db.prepare('SELECT state FROM sessions WHERE owner=? AND id=?');
  const list = db.prepare(
    "SELECT id,updated,json_extract(state,'$.name') AS name,json_extract(state,'$.status') AS status,json_extract(state,'$.request') AS request FROM sessions WHERE owner=? ORDER BY updated DESC LIMIT 80",
  );

  function persist(job) {
    job.updated = new Date().toISOString();
    job.revision++;
    save.run(job.id, job.owner, job.updated, JSON.stringify(job));
  }

  function finish(job, t, result, summary) {
    const value = JSON.stringify(result);
    if (!value || Buffer.byteLength(value) > 80 * 1024 * 1024) throw Error('任务结果超出容量，请分批处理资料。');
    const output = digest(value);
    const input = sealedInput(job, t);
    const proof = hashJson([job.id, t.id, t.attempt, input, output]);
    put.run(job.id, t.id, proof, deflateRawSync(value, { level: 2 }));
    t.evidence = { digest: proof, input, output, time: new Date().toISOString(), summary };
    t.status = 'completed';
    t.ended = t.evidence.time;
    logEvent(job, t.id, summary, 'result');
  }

  function read(job, id) {
    const t = taskById(job, id);
    const e = t.evidence;
    if (
      t.status !== 'completed' ||
      !e ||
      e.input !== sealedInput(job, t) ||
      hashJson([job.id, id, t.attempt, e.input, e.output]) !== e.digest
    )
      throw Error('任务已变更，验收依据过期 · ' + t.title);
    const row = get.get(job.id, id, e.digest);
    if (!row) throw Error('缺少保存的验收依据 · ' + t.title);
    const bytes = inflateRawSync(row.value, { maxOutputLength: 80 * 1024 * 1024 });
    if (digest(bytes) !== e.output) throw Error('验收依据内容不一致 · ' + t.title);
    return JSON.parse(bytes.toString('utf8'));
  }
  function load(owner, id) {
    const row = lookup.get(owner, id);
    if (!row) throw Error('本目录没有这次任务，可能已切换资料目录。');
    const job = JSON.parse(row.state);
    if (job.id !== id || job.owner !== owner) throw Error('任务归属已变化。');
    return job;
  }
  function recover() {
    const unfinished = db
      .prepare(
        "SELECT state FROM sessions WHERE json_extract(state,'$.status') IN ('running','pausing','stopping')",
      )
      .all();
    for (const row of unfinished) {
      const job = JSON.parse(row.state);
      job.status = job.status === 'stopping' ? 'stopped' : 'interrupted';
      for (const t of job.tasks) if (t.status === 'running') t.status = 'interrupted';
      for (const c of job.calls) if (c.status === 'sent') c.status = 'unknown';
      logEvent(job, 'router', '控制器已重启。仅保留已核验结果，未自动重发请求。', 'recovery');
      persist(job);
    }
  }
  recover();
  return {
    persist,
    finish,
    read,
    load,
    list: (owner) => list.all(owner),
    close: () => db.close(),
    newJob: (fields) => ({
      id: randomUUID(),
      revision: 0,
      events: [],
      calls: [],
      history: [],
      versions: [],
      status: 'running',
      ...fields,
    }),
  };
}
