import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { digest, hashJson } from '../workspace/library.mjs';
import { encodeFile, validateFile, safePath } from './files.mjs';

export const now = () => new Date().toISOString();
export function addStep(turn, agent, title, detail = '', status = 'passed') {
  const row = { id: randomUUID(), agent, title, detail: String(detail).slice(0, 700), status, time: now() };
  turn.steps.push(row);
  return row;
}

function proof(turn, item) {
  return hashJson([
    turn.owner,
    turn.id,
    turn.scope,
    turn.goal,
    item.id,
    item.path,
    item.hash,
    item.size,
    item.agent,
    item.check,
    item.version,
    item.worker,
    item.origin,
    ...(item.acceptance ? [true] : []),
  ]);
}

// Bind the actual edition and its checks. Editing a summary or changing a condition cannot revive an old pass.
export function evidenceKey(turn, proofs = turn.verification?.proofs) {
  const edition = [...new Map(turn.files.map((item) => [item.path, item.proof])).values()];
  return hashJson([
    turn.owner,
    turn.id,
    turn.scope,
    turn.goal,
    turn.steering,
    ...(turn.clarifications?.length ? [turn.clarifications] : []),
    turn.required,
    turn.checks,
    turn.directories,
    turn.inputs,
    turn.references,
    turn.attachments,
    turn.calculations.map((c) => [c.codeHash, c.inputHash, c.outputHash]),
    ...(turn.runs?.length || turn.programChecks?.length ? [turn.execute, turn.runs, turn.programChecks] : []),
    ...(turn.routes?.length ? [turn.routes, turn.queue] : []),
    ...(turn.workflow ? [turn.workflow, turn.proposal] : []),
    ...(turn.developments?.length ? [turn.developments] : []),
    turn.extensionsLog,
    turn.pages,
    turn.pageTests,
    turn.publication,
    turn.workersLog.map((job) =>
      job.contract
        ? [
            job.evidence,
            job.contract,
            job.reads,
            job.runs,
            job.programChecks,
            ...(job.verdict ? [job.verdict] : []),
          ]
        : job.runs?.length
          ? [job.evidence, job.runs, job.programChecks]
          : job.evidence,
    ),
    edition,
    proofs,
  ]);
}

export function requireEvidence(turn) {
  if (turn.status !== 'completed' || !turn.verification?.key || evidenceKey(turn) !== turn.verification.key)
    throw Object.assign(Error('交付凭据缺失或已变化，请重新核对成果和条件。'), { drift: true });
}

function checkName(names, files, name) {
  safePath(name);
  const match = name.toLowerCase();
  const conflicts = (other) => other.startsWith(match + '/') || match.startsWith(other + '/');
  if (
    names.has(match) ||
    [...names].some(conflicts) ||
    files.some((f) => f.path !== name && (f.path.toLowerCase() === match || conflicts(f.path.toLowerCase())))
  )
    throw Error('文件或目录有同名冲突。');
  names.add(match);
}
function prepareFiles(turn, agent, entries, draft, worker) {
  const files = draft?.files ?? turn.files;
  const names = new Set();
  const all = [...turn.files, ...turn.workersLog.flatMap((job) => job.files ?? [])];
  let total = all.reduce((n, f) => n + f.size, 0);
  if (!entries.length || entries.length > 50 || all.length + entries.length > 160) throw Error('请拆分成果文件。');
  return entries.map(([name, contents, origin]) => {
    checkName(names, files, name);
    if (draft && !draft.outputs.includes(name)) throw Error('只允许生成委派时已声明的候选文件。');
    const bytes = worker && origin && Buffer.isBuffer(contents) ? contents : encodeFile(name, contents);
    total += bytes.length;
    if (total > 32 * 1024 * 1024) throw Error('本轮成果超过 32 MiB。');
    const check = validateFile(name, bytes);
    const item = {
      id: randomUUID(),
      path: name,
      hash: digest(bytes),
      size: bytes.length,
      agent,
      check,
      worker: draft?.id ?? worker,
      origin,
      version: files.filter((f) => f.path === name).length + 1,
    };
    item.proof = proof(turn, item);
    return { item, bytes };
  });
}
function interruptExecutions(turn) {
  for (const store of [turn, ...turn.workersLog]) {
    for (const run of store.runs ?? []) if (run.status === 'running') run.status = 'interrupted';
  }
  for (const route of turn.routes ?? []) if (route.status === 'running') route.status = 'interrupted';
}

export function createAgentLedger(base) {
  mkdirSync(base, { recursive: true });
  const db = new DatabaseSync(path.join(base, 'assistant.sqlite'));
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;' +
      'CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS thread ON turns(owner);' +
      'CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY, turn TEXT NOT NULL, body BLOB NOT NULL)',
  );
  const save = db.prepare('INSERT INTO turns VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state');
  const insert = db.prepare('INSERT INTO artifacts VALUES(?,?,?)');
  const pick = db.prepare('SELECT body FROM artifacts WHERE id=? AND turn=?');
  const one = db.prepare('SELECT state FROM turns WHERE owner=? AND id=?');
  const previous = db.prepare('SELECT state FROM turns WHERE owner=? ORDER BY rowid DESC LIMIT ?');
  function persist(turn) {
    turn.updated = now();
    save.run(turn.id, turn.owner, JSON.stringify(turn));
  }
  function load(owner, id) {
    const row = one.get(owner, id);
    if (!row) throw Error('当前会话中没有该任务。');
    return JSON.parse(row.state);
  }
  function history(owner, limit = 80) {
    return previous
      .all(owner, limit)
      .reverse()
      .map((row) => JSON.parse(row.state));
  }
  function recover() {
    for (const { state } of db
      .prepare("SELECT state FROM turns WHERE json_extract(state,'$.status') = 'running'")
      .all()) {
      const turn = JSON.parse(state);
      turn.status = 'interrupted';
      for (const call of turn.calls) if (call.status === 'sent') call.status = 'unknown';
      for (const step of turn.steps) if (step.status === 'running') step.status = 'interrupted';
      for (const job of turn.workersLog) if (job.status === 'running') job.status = 'interrupted';
      interruptExecutions(turn);
      for (const item of turn.extensionsLog ?? []) {
        if (item.status === 'pending') item.status = 'declined';
        if (item.status === 'sent') {
          item.status = 'unknown';
          turn.unsafe = true;
        }
      }
      delete turn.pending;
      turn.issue = '上次运行已中断，未自动重发。已发出的未知调用仍计入用量。';
      if (turn.unsafe) turn.issue += ' 外部操作状态未知，请先到目标服务核实。';
      persist(turn);
    }
  }
  function read(turn, item) {
    if (!item || proof(turn, item) !== item.proof) throw Error('缺少有效的成果凭据。');
    const row = pick.get(item.id, turn.id);
    if (!row || row.body.length !== item.size || digest(row.body) !== item.hash)
      throw Error('成果已变化，回读校验失败。');
    return Buffer.from(row.body);
  }
  function write(turn, agent, entries, draft, worker) {
    const files = draft?.files ?? turn.files;
    const outputs = prepareFiles(turn, agent, entries, draft, worker);
    const count = files.length;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { item, bytes } of outputs) {
        insert.run(item.id, turn.id, bytes);
        read(turn, item);
        files.push(item);
      }
      persist(turn);
      db.exec('COMMIT');
    } catch (err) {
      files.length = count;
      db.exec('ROLLBACK');
      throw err;
    }
    return outputs.map((o) => o.item);
  }
  function latest(turns) {
    const map = new Map();
    for (const t of turns) for (const f of t.files) map.set(f.path, { item: f, turn: t });
    return map;
  }
  function attach(turn, files, append = false) {
    if (!append) turn.attachments = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { path, bytes, acceptance } of files) {
        const item = {
          id: randomUUID(),
          path,
          hash: digest(bytes),
          size: bytes.length,
          agent: 'user',
          check: 'attachment',
          ...(acceptance ? { acceptance: true } : {}),
          version: 1,
        };
        item.proof = proof(turn, item);
        insert.run(item.id, turn.id, bytes);
        read(turn, item);
        turn.attachments.push(item);
      }
      persist(turn);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  function shot(turn, bytes) {
    const item = {
      id: randomUUID(),
      path: 'preview.png',
      hash: digest(bytes),
      size: bytes.length,
      agent: 'browser',
      check: 'screenshot',
      version: 1,
    };
    item.proof = proof(turn, item);
    insert.run(item.id, turn.id, bytes);
    return item;
  }
  recover();
  return { persist, history, load, latest, write, read, attach, shot, close: () => db.close() };
}
