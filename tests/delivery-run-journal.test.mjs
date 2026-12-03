import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDeliveryJournal, readDeliveryJournal } from '../lib/delivery-run-journal.mjs';
import { minimalEnv } from '../lib/managed-process.mjs';

function fixture(t) {
  const prefix = 'taskflow-delivery-journal-';
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith(prefix));
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, open() {
    const handle = openDeliveryJournal(directory);
    handles.push(handle);
    return handle;
  } };
}

test('a read never creates a missing journal, and a checkpoint survives reopening', t => {
  const { directory, open } = fixture(t);
  assert.equal(readDeliveryJournal(directory), null);
  assert.equal(readDeliveryJournal(path.join(directory, 'missing')), null);
  assert.deepEqual(readdirSync(directory), []);
  const journal = open();
  assert.equal(journal.snapshot(), null);
  const record = { version: 2, runId: randomUUID(), phase: 'implement', calls: [],
    events: [{ phase: 'implement' }], operations: [{ id: 'implement', status: 'intent' }] };
  journal.checkpoint(record);
  assert.deepEqual(journal.snapshot(), record);
  assert.deepEqual(readDeliveryJournal(directory), record);
  journal.close();

  // The SQLite checkpoint remains authoritative even with a stale legacy projection.
  writeFileSync(path.join(directory, 'run.json'), JSON.stringify({ ...record, phase: 'source' }));
  const reopened = open();
  const completed = { ...record, phase: 'verify', events: [...record.events, { phase: 'verify' }],
    operations: [{ id: 'implement', status: 'completed' }] };
  assert.deepEqual(reopened.snapshot(), record);
  reopened.checkpoint(completed);
  assert.deepEqual(readDeliveryJournal(directory), completed);
  reopened.close();
});

test('a stale writer or a different run cannot overwrite the checkpoint', t => {
  const { directory, open } = fixture(t);
  const first = open();
  const second = open();
  const record = { version: 2, runId: randomUUID(), phase: 'source' };
  assert.throws(() => first.checkpoint({ ...record, version: 1 }), /版本或运行编号/);
  first.checkpoint(record);
  assert.throws(() => second.checkpoint(record), { code: 'delivery_journal_conflict' });
  assert.throws(() => first.checkpoint({ ...record, runId: randomUUID() }), /版本或运行编号/);

  const nextWriter = open();
  const newer = { ...record, phase: 'plan' };
  nextWriter.checkpoint(newer);
  assert.deepEqual(first.snapshot(), newer);
  assert.throws(() => first.checkpoint({ ...record, phase: 'implement' }), { code: 'delivery_journal_conflict' });
  assert.deepEqual(readDeliveryJournal(directory), newer);
  nextWriter.close();
  second.close();
  first.close();
});

test('a read after process exit recovers committed intent and ignores an incomplete write', t => {
  const { directory } = fixture(t);
  const moduleUrl = new URL('../lib/delivery-run-journal.mjs', import.meta.url).href;
  const record = { version: 2, runId: randomUUID(), calls: [{ id: 'paid-operation', receipt: null }] };
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import path from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    import { openDeliveryJournal } from ${JSON.stringify(moduleUrl)};
    const [directory, body] = process.argv.slice(1);
    openDeliveryJournal(directory).checkpoint(JSON.parse(body));
    const db = new DatabaseSync(path.join(directory, 'journal.sqlite'));
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE delivery_checkpoint SET body = ? WHERE id = 1').run('{}');
    process.exit(29);
  `, directory, JSON.stringify(record)], { encoding: 'utf8', env: minimalEnv(), timeout: 10_000 });
  assert.equal(child.status, 29, child.error?.message ?? child.stderr);
  assert.deepEqual(readDeliveryJournal(directory), record);
});

test('a present corrupt journal fails instead of returning a missing checkpoint', t => {
  const { directory } = fixture(t);
  writeFileSync(path.join(directory, 'journal.sqlite'), 'damaged journal');
  assert.throws(() => readDeliveryJournal(directory), { code: 'ERR_SQLITE_ERROR' });
});
