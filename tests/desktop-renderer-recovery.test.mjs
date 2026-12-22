import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { watchRenderer } from '../desktop/renderer-recovery.mjs';

function fixture() {
  const webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const state = { stopped: false, time: 100, loads: 0, dialogs: 0, records: [] };
  const gate = Promise.withResolvers();
  watchRenderer({ webContents, isDestroyed: () => false }, {
    stopping: () => state.stopped,
    now: () => state.time,
    record: info => state.records.push(info),
    prompt: () => { state.dialogs++; return gate.promise; },
    load: async () => { state.loads++; if (state.fail) throw Error('offline'); },
  });
  return { state, resume: gate.resolve, crash: (reason = 'crashed') =>
    webContents.emit('render-process-gone', {}, { reason, exitCode: 9 }) };
}

test('renderer restarts once, repeated crashes require interaction and quiet periods reset the limit', async () => {
  const { state, crash, resume } = fixture();
  crash();
  await tick();
  assert.equal(state.loads, 1);
  assert.equal(state.records[0].exitCode, 9);
  crash('oom');
  await tick();
  assert.equal(state.dialogs, 1);
  assert.equal(state.loads, 1);
  resume();
  await tick();
  assert.equal(state.loads, 2);
  state.time += 61000;
  crash();
  await tick();
  assert.equal(state.dialogs, 1);
  assert.equal(state.loads, 3);
});

test('normal shutdown and quitting during dialog never relaunch the view', async () => {
  const { state, crash, resume } = fixture();
  crash('clean-exit');
  assert.equal(state.records.length, 0);
  state.fail = true;
  crash();
  await tick();
  assert.equal(state.dialogs, 1);
  state.stopped = true;
  resume();
  crash();
  await tick();
  assert.equal(state.loads, 1);
  assert.equal(state.records.length, 1);
});
