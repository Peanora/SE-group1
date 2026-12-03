import { chmodSync, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const RUN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const SELECT = 'SELECT revision, run_id, body FROM delivery_checkpoint WHERE id = 1';

function checkedFilename(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) {
    throw new Error('交付日志需要可信的绝对目录。');
  }
  const root = path.resolve(directory);
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(root, realpathSync(root))) {
    throw new Error('交付日志目录必须是无链接的普通目录。');
  }
  const filename = path.join(root, 'journal.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try {
      const entry = lstatSync(filename + suffix);
      if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) {
        throw new Error('交付日志及其附属文件必须是无链接的普通文件。');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return filename;
}

function parseRecord(body, runId) {
  const record = JSON.parse(body);
  if (record?.version !== 2 || typeof record.runId !== 'string' || !RUN_ID.test(record.runId)
      || (runId !== undefined && record.runId !== runId)) {
    throw new Error('交付日志记录的版本或运行编号无效。');
  }
  return record;
}

function snapshot(row) {
  return row ? parseRecord(row.body, row.run_id) : null;
}

/** The caller owns the private run directory and any compatibility run.json projection. */
export function openDeliveryJournal(directory) {
  const filename = checkedFilename(directory);
  const db = new DatabaseSync(filename, { allowExtension: false });
  try {
    chmodSync(filename, 0o600);
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA trusted_schema=OFF;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS delivery_checkpoint (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL CHECK (revision > 0),
        run_id TEXT NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
    `);
    const select = db.prepare(SELECT);
    const insert = db.prepare(`INSERT INTO delivery_checkpoint (id, revision, run_id, body)
      VALUES (1, 1, ?, ?) ON CONFLICT(id) DO NOTHING`);
    const update = db.prepare(`UPDATE delivery_checkpoint SET revision = revision + 1, body = ?
      WHERE id = 1 AND revision = ? AND run_id = ?`);
    const initial = select.get();
    let revision = initial?.revision ?? 0;
    let runId = snapshot(initial)?.runId;
    let closed = false;
    return {
      snapshot() { return snapshot(select.get()); },
      checkpoint(record) {
        const body = JSON.stringify(record);
        const next = parseRecord(body, runId);
        // One SQLite statement commits the snapshot and its event/intent history together.
        const { changes } = revision === 0 ? insert.run(next.runId, body) : update.run(body, revision, next.runId);
        if (changes !== 1) throw Object.assign(new Error('交付日志已被另一写入者更新。'), { code: 'delivery_journal_conflict' });
        revision++;
        runId = next.runId;
      },
      close() {
        if (closed) return;
        db.close();
        closed = true;
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function readDeliveryJournal(directory) {
  let filename;
  try {
    filename = checkedFilename(directory);
    lstatSync(filename);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const db = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;');
    return snapshot(db.prepare(SELECT).get());
  } finally { db.close(); }
}
