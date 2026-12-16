import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

function databaseFile(workspace) {
  const base = realpathSync(workspace);
  const file = path.join(base, '.platform', 'tmp', 'app.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const target = file + suffix;
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat && suffix) continue;
    if (!stat?.isFile() || stat.nlink !== 1 || realpathSync(target) !== target)
      throw Error('Requires an isolated, initialized SQLite test database.');
  }
  return file;
}

function installAbort(db, triggers) {
  const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'").all();
  if (!tables.length || tables.length > 64) throw Error('No suitable test tables for abort fixture.');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { name } of tables) {
      const table = '"' + name.replaceAll('"', '""') + '"';
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        const trigger = 'tf_check_' + randomBytes(12).toString('hex');
        db.exec("CREATE TRIGGER " + trigger + " AFTER " + operation + " ON " + table +
          " BEGIN SELECT RAISE(ABORT,'taskflow_fixture_abort'); END");
        triggers.push(trigger);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// The only inputs are a host-owned, disposable execution workspace and an
// enum. Test authors never get a path, a DB handle or a SQL command channel.
export function createSqliteFixture(workspace) {
  let active;
  function start(mode) {
    if (active || !['busy', 'abort'].includes(mode)) throw Error('Invalid SQLite fixture state.');
    const db = new DatabaseSync(databaseFile(workspace), { allowExtension: false });
    const triggers = [];
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;');
      if (mode === 'busy') db.exec('BEGIN IMMEDIATE');
      else installAbort(db, triggers);
      const version = db.prepare('PRAGMA data_version').get().data_version;
      active = { db, mode, triggers, version };
      return { mode };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  function end() {
    if (!active) throw Error('No active SQLite fixture.');
    const { db, mode, triggers, version } = active;
    active = undefined;
    try {
      if (mode === 'busy') db.exec('ROLLBACK');
      const unchanged = db.prepare('PRAGMA data_version').get().data_version === version;
      for (const trigger of triggers) db.exec('DROP TRIGGER ' + trigger);
      return { mode, unchanged };
    } finally {
      db.close();
    }
  }
  return { start, end, busy: () => Boolean(active), close() { if (active) end(); } };
}
