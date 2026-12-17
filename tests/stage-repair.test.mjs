import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';
import { analyzeStageImpact, stageFailureType } from '../lib/agentic/review/impact.mjs';

test('T03 late business failure recalls one owner, replays the case and rebases the untouched work', { timeout: 12000 }, async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const filters = { ...config.plan.tasks[2], id: 'filter', owner: 'Carol', title: '历史筛选',
    dependsOn: ['T0'], requirementIds: ['R3'], sharedEntities: [], writePaths: ['src/filters.mjs'] };
  config.plan.tasks.push(filters);
  const started = Promise.withResolvers();
  const filtered = Promise.withResolvers();
  const releaseScreen = Promise.withResolvers();
  const eventLog = [];
  const dev = io.develop;
  const check = io.verify;
  const oracle = { id: 'endpoints included', requests: ['1..5', '5..8'], expected: [201, 409] };
  let rejected;
  let rework = 0;
  io.develop = async job => {
    if (job.task.id === 'filter') {
      eventLog.push('filter');
      filtered.resolve();
      await releaseScreen.promise;
      assert.equal(job.signal.aborted, false);
      return dev(job);
    }
    if (job.task.id === 'T2' && !rework) {
      const draft = await dev(job);
      await job.saveDraft(draft);
      started.resolve();
      await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }));
      eventLog.push('old owner stopped');
      return draft;
    }
    if (job.task.id.startsWith('FIX-')) {
      assert.equal(job.base.digest, rejected);
      assert.equal(job.task.owner, 'Ada');
      assert.equal(job.base.files.some(f => f.path === 'src/f2.mjs' || f.path === 'src/filters.mjs'), false);
      eventLog.push('fix');
      rework++;
      releaseScreen.resolve();
    }
    if (job.task.id === 'T2' && rework) {
      assert.ok(job.draft?.files.some(f => f.path === 'src/f2.mjs'));
      assert.ok(job.base.files.some(f => f.content.includes('FIX-')));
      eventLog.push('resume');
    }
    return dev(job);
  };
  io.verify = async job => {
    if (job.stage.index !== 1) return check(job);
    if (rework) {
      assert.deepEqual(job.suite, oracle);
      assert.notEqual(job.base.digest, rejected);
      eventLog.push('counterexample replayed');
      return { ok: true, digest: job.base.digest, suite: job.suite, checks: [] };
    }
    await job.saveSuite(oracle);
    await Promise.all([started.promise, filtered.promise]);
    rejected = job.base.digest;
    return { ok: false, suite: oracle, digest: rejected, error: 'overlap accepted', issue: { requirementIds: ['R1'] } };
  };
  const { state, candidate } = await runStageSchedule({ ...config, io });
  assert.deepEqual(eventLog, ['filter', 'old owner stopped', 'fix', 'counterexample replayed', 'resume']);
  assert.equal(state.issues[0].status, 'resolved');
  assert.deepEqual(state.issues[0].impact.recalled, ['T2']);
  assert.equal(state.issues[0].after.version, 'V1.1');
  assert.ok(candidate.files.some(f => f.path === 'src/filters.mjs'));
  assert.ok(candidate.files.some(f => f.content.includes('FIX-')));
  assert.equal(state.stages[2].base.commit, state.stages[1].candidate.commit);
});

test('T03 fixture and infrastructure do not become business repairs', async () => {
  assert.equal(stageFailureType({ error: 'after hook failed: EBUSY' }), 'environment');
  assert.equal(stageFailureType({ error: 'fixture teardown' }), 'fixture');
  const io = stageAdapters();
  io.quick = async job => ({ ok: false, digest: job.base.digest, error: 'EBUSY: application.sqlite' });
  const result = await runStageSchedule({ ...stageFixture(), io });
  assert.ok(result.paused);
  assert.equal(result.state.stable, null);
  assert.equal(result.state.issues[0].status, 'needs_review');
  assert.equal(result.state.stages[0].repair, null);
});

test('T04 review a consumer of the same state even in another file', () => {
  const { plan } = stageFixture();
  plan.tasks[2] = { ...plan.tasks[2], owner: 'Z', dependsOn: [], sharedEntities: [], consumes: ['slot'] };
  const impact = analyzeStageImpact({ tasks: plan.tasks, index: 1, issue: { paths: ['src/f1.mjs'] } });
  assert.equal(impact.owner, 'Ada');
  assert.deepEqual(impact.recalled, ['T2']);
  assert.deepEqual(impact.writePaths, ['src/f1.mjs']);
});

test('T04 a worker cannot write an unassigned file even with a valid-looking completion', async () => {
  const io = stageAdapters();
  io.develop = async () => ({ ok: true, files: [{ path: 'src/foreign.mjs', content: 'no' }] });
  await assert.rejects(runStageSchedule({ ...stageFixture(), io }), /outside|越界/u);
  assert.equal(io.saved.at(-1).stable, null);
});

test('T05 a QA result for the wrong version or a substituted oracle is not evidence', async () => {
  for (const wrongDigest of [false, true]) {
    const io = stageAdapters();
    io.verify = async job => {
      await job.saveSuite({ id: 'frozen' });
      return { ok: true, digest: wrongDigest ? 'old' : job.base.digest, suite: { id: 'swapped' } };
    };
    await assert.rejects(runStageSchedule({ ...stageFixture(), io }), /回执|用例/u);
    assert.equal(io.saved.at(-1).stable, null);
  }
});
