import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLifecycleHandlers } from '../lib/agentic/delivery/lifecycle.mjs';
import { createPreviewAndArchiveHandlers } from '../lib/agentic/delivery/preview-service.mjs';
import { executeDeliveryTask } from '../lib/agentic/delivery/lifecycle-runner.mjs';

test('a terminal delivery remains registered until the final state is durable', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-terminal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const run = { id: 'run', automaticDelivery: { status: 'running' } };
  const state = {
    previews: { serialize: () => null }, verifyingRuns: new Set(),
    activeRuns: new Map(), inFlightTasks: new Set(), pausedRuns: new Set(),
    archivePaths: () => ({ dir, report: path.join(dir, 'report.json') }),
    scratchWorkDir: dir, emitSse() {},
    runDelivery: async () => ({ status: 'completed', phase: 'release' }),
    persistRunState: async (_project, _id, patch) => {
      run.automaticDelivery = patch;
      entered.resolve(patch.status);
      await pending.promise;
    },
  };
  executeDeliveryTask(state, { projectId: 'project', runId: 'run' });
  const task = state.activeRuns.get('run').promise;
  try {
    assert.equal(await entered.promise, 'completed');
    assert.equal(state.activeRuns.get('run')?.promise, task);
    const status = createLifecycleHandlers(state).status(null, run);
    const verify = createPreviewAndArchiveHandlers(state).verifyArchive(null, run).catch(e => e.status);
    const nextTick = new Promise(resolve => setImmediate(() => resolve('waiting')));
    assert.equal(await Promise.race([status, verify, nextTick]), 'waiting');
    pending.resolve();
    assert.equal((await status).status, 'completed');
    // A completed fixture without a ZIP must still be rejected after the write.
    assert.equal(await verify, 409);
  } finally {
    pending.resolve();
    await task;
  }
  assert.equal(state.activeRuns.size, 0);
  assert.equal(state.inFlightTasks.size, 0);
});
