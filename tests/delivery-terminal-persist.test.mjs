import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeDeliveryTask } from '../lib/agentic/delivery/lifecycle-runner.mjs';

test('a terminal delivery remains registered until the final state is durable', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-terminal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const state = {
    activeRuns: new Map(), inFlightTasks: new Set(), pausedRuns: new Set(),
    archivePaths: () => ({ dir, report: path.join(dir, 'report.json') }),
    scratchWorkDir: dir, emitSse() {},
    runDelivery: async () => ({ status: 'completed', phase: 'release' }),
    persistRunState: async (_project, _id, patch) => {
      entered.resolve(patch.status);
      await pending.promise;
    },
  };
  executeDeliveryTask(state, { projectId: 'project', runId: 'run' });
  const task = state.activeRuns.get('run').promise;
  try {
    assert.equal(await entered.promise, 'completed');
    assert.equal(state.activeRuns.get('run')?.promise, task);
  } finally {
    pending.resolve();
    await task;
  }
  assert.equal(state.activeRuns.size, 0);
  assert.equal(state.inFlightTasks.size, 0);
});
