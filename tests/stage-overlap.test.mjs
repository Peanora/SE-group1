import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runStageSchedule, stageSourceHash } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageFixture, stageAdapters } from './helpers/stage-fixture.mjs';

test('T01 QA holds a sealed V1 while an isolated V2 worker writes to disk', { timeout: 10000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'taskflow-overlap-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const reading = Promise.withResolvers();
  const written = Promise.withResolvers();
  const io = stageAdapters();
  const dev = io.develop;
  const verify = io.verify;
  const order = [];
  io.develop = async job => {
    if (job.task.stageIndex !== 2) return dev(job);
    await reading.promise;
    const folder = await mkdtemp(path.join(root, 'dev-'));
    const result = await dev(job);
    await writeFile(path.join(folder, 'files.json'), JSON.stringify(result.files));
    order.push('V2 writes');
    written.resolve(folder);
    return result;
  };
  io.verify = async job => {
    if (job.stage.index !== 1) return verify(job);
    const folder = await mkdtemp(path.join(root, 'qa-'));
    const source = path.join(folder, 'files.json');
    await writeFile(source, JSON.stringify(job.base.files));
    order.push('V1 starts');
    reading.resolve();
    const devFolder = await written.promise;
    assert.notEqual(folder, devFolder);
    const hash = async file => stageSourceHash(JSON.parse(await readFile(file, 'utf8')));
    assert.equal(await hash(source), job.base.digest);
    assert.notEqual(await hash(path.join(devFolder, 'files.json')), job.base.digest);
    order.push('V1 ends');
    return verify(job);
  };
  const result = await runStageSchedule({ ...stageFixture(), io });
  assert.deepEqual(order, ['V1 starts', 'V2 writes', 'V1 ends']);
  assert.equal(result.state.stable.index, 2);
  assert.equal(result.state.status, 'completed');
  assert.equal(result.state.stages[1].qa.status, 'passed');
});

test('T02 a strict predecessor and the MVP gate never borrow a quick-check receipt', async () => {
  const config = stageFixture();
  config.plan.tasks[2].startWhen = 'verified';
  const log = [];
  const io = stageAdapters(log);
  await runStageSchedule({ ...config, io });
  assert.ok(log.indexOf('pass:0') < log.indexOf('start:T1'));
  assert.ok(log.indexOf('pass:1') < log.indexOf('start:T2'));
});

test('T07 the first error revokes all leases, including late successful results', async () => {
  const config = stageFixture();
  config.policy.failFast = true;
  const log = [];
  const io = stageAdapters(log);
  const started = Promise.withResolvers();
  const verify = io.verify;
  io.verify = async job => {
    if (job.stage.index !== 1) return verify(job);
    await started.promise;
    return { ok: false, error: 'EBUSY original', digest: job.base.digest };
  };
  const dev = io.develop;
  io.develop = async job => {
    if (job.task.stageIndex === 2) {
      started.resolve();
      await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }));
    }
    return dev(job);
  };
  await assert.rejects(runStageSchedule({ ...config, io }), /EBUSY original/u);
  const state = io.saved.at(-1);
  assert.equal(state.status, 'stopped');
  assert.equal(state.stable.index, 0);
  assert.equal(state.stages[2].tasks[0].status, 'cancelled');
  assert.ok(!log.includes('pass:2'));
});
