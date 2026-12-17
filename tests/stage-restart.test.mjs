import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runStageSchedule, stageProjection } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';
import { recordStageInvocation, recordUsage, recoverUsage } from '../lib/agentic/delivery/usage-journal.mjs';

test('T06 restore after the intent for a completed branch without sending another coding request', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const old = await runStageSchedule({ ...config, io });
  const snapshot = io.saved.find(s => s.intent?.branch.startsWith('codex/task/'));
  assert.ok(snapshot.stages[0].tasks[0].pendingCommit);
  const calls = [];
  const recovered = await runStageSchedule({ ...config, resume: snapshot, io: stageAdapters(calls) });
  assert.ok(!calls.includes('start:T0'));
  assert.deepEqual(recovered.candidate.files, old.candidate.files);
  assert.equal(recovered.state.stages[0].tasks[0].attempts, 1);
  assert.equal(Object.hasOwn(stageProjection(recovered.state), 'blobs'), false);
});

test('T06 reconstitute an integrated tree and reject modified content on restore', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  await runStageSchedule({ ...config, io });
  const snapshot = io.saved.find(s => s.events.at(-1).type === 'integrated');
  const calls = [];
  const recovered = await runStageSchedule({ ...config, resume: snapshot, io: stageAdapters(calls) });
  assert.equal(recovered.state.events.filter(e => e.type === 'integrated' && e.taskId === 'T0').length, 1);
  assert.ok(!calls.includes('start:T0'));
  snapshot.blobs[Object.keys(snapshot.blobs)[0]] = 'stale';
  await assert.rejects(runStageSchedule({ ...config, resume: snapshot, io: stageAdapters() }), /摘要/u);
});

test('T06 · losing the promotion event replays the locked verification without rebuilding the repair', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const check = io.verify;
  let rejectOnce = true;
  io.verify = async job => {
    if (!rejectOnce) return check(job);
    rejectOnce = false;
    return { ok: false, suite: { id: job.stage.id }, digest: job.base.digest, error: 'invalid count',
      issue: { requirementIds: ['R0'] } };
  };
  await runStageSchedule({ ...config, io });
  const snapshot = io.saved.find(s => s.events.at(-1).type === 'reverified');
  assert.equal(snapshot.stable, null);
  const calls = [];
  const next = stageAdapters(calls);
  const qa = next.verify;
  next.verify = async job => {
    if (job.stage.index === 0) {
      assert.equal(job.base.commit, snapshot.stages[0].candidate.commit);
      assert.deepEqual(job.suite, snapshot.stages[0].suite);
    }
    return qa(job);
  };
  const restored = await runStageSchedule({ ...config, resume: snapshot, io: next });
  assert.equal(calls[0], 'pass:0');
  assert.equal(restored.state.status, 'completed');
  assert.equal(restored.state.issues.length, 1);
  assert.equal(restored.state.leases.filter(l => l.taskId === 'FIX-D1').length, 1);
});

test('T06 · after re-verification a recalled successor can only restart on the promoted repair', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const verify = io.verify;
  io.verify = async job => {
    if (job.stage.index !== 1 || job.base.version !== 'V1') return verify(job);
    // V2 already integrated its first draft when independent V1 QA rejects the parent.
    await nextTurn();
    return { ok: false, suite: { id: 'V1' }, digest: job.base.digest, error: 'invalid count', issue: { requirementIds: ['R1'] } };
  };
  const uninterrupted = await runStageSchedule({ ...config, io });
  const snapshot = io.saved.find(s => s.events.at(-1).type === 'reverified');
  assert.equal(snapshot.stable.version, 'V0');
  assert.equal(snapshot.stages[1].candidate.version, 'V1.1');
  assert.ok(snapshot.stages[2].tasks[0].draft);
  // Earlier journals could persist the release between reverified and stage_passed.
  const legacy = structuredClone(snapshot);
  const row = legacy.stages[2].tasks[0];
  Object.assign(row, { blocker: null, status: 'pending' });
  delete row.resumeStatus;
  delete row.integrated;
  delete row.mergeOrder;
  for (const resume of [snapshot, legacy]) {
    const restored = stageAdapters();
    const runQA = restored.verify;
    const develop = restored.develop;
    const dispatched = [];
    restored.verify = async job => {
      if (job.stage.index === 1) await nextTurn();
      return runQA(job);
    };
    restored.develop = async job => {
      dispatched.push([job.task.id, job.base.files.some(f => f.content.includes('FIX-D1'))]);
      return develop(job);
    };
    const result = await runStageSchedule({ ...config, io: restored, resume });
    assert.deepEqual(dispatched, [['T2', true]]);
    assert.equal(result.candidate.digest, uninterrupted.candidate.digest);
    assert.equal(result.state.stages[2].base.commit, snapshot.stages[1].candidate.commit);
    assert.equal(result.state.events.filter(e => e.type === 'reverified').length, 1);
  }
  assert.equal(snapshot.stages[2].tasks[0].blocker, 'D1');
});

test('T07 · a pause while saving the dispatch intent prevents the worker from starting', async () => {
  const calls = [];
  const io = stageAdapters(calls);
  const save = io.save;
  let pause = false;
  io.pauseRequested = () => pause;
  io.save = async state => {
    await save(state);
    if (state.events.at(-1).type === 'dispatched') pause = true;
  };
  const result = await runStageSchedule({ ...stageFixture(), io });
  assert.equal(result.paused, true);
  assert.deepEqual(calls, []);
  assert.equal(result.state.leases[0].status, 'revoked');
});

test('T06 unknown in-flight requests pause, a locked QA suite is reused on authorized resume', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const verify = io.verify;
  io.verify = async job => {
    await job.saveSuite({ id: job.stage.id });
    return verify(job);
  };
  await runStageSchedule({ ...config, io });
  const snapshot = io.saved.find(s => s.events.at(-1).type === 'suite_locked');
  const log = [];
  const pause = await runStageSchedule({ ...config, resume: snapshot, io: stageAdapters(log) });
  assert.ok(pause.paused);
  assert.deepEqual(log, []);
  const next = stageAdapters(log);
  next.resumeAuthorized = true;
  const qa = next.verify;
  next.verify = async job => {
    if (job.stage.index === 0) assert.deepEqual(job.suite, { id: 'V0' });
    return qa(job);
  };
  const result = await runStageSchedule({ ...config, resume: pause.state, io: next });
  assert.equal(result.state.status, 'completed');
  assert.ok(!log.includes('start:T0'));
});

test('T06 journal distinguishes out-of-order receipts from an unanswered call', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'taskflow-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = id => ({ dispatchId: id, role: 'coding', purpose: 'loop', model: 'local' });
  for (const id of ['a', 'b', 'c']) recordStageInvocation(dir, request(id));
  recordUsage(dir, 1, { ...request('c'), inputTokens: 7, outputTokens: 3 });
  recordUsage(dir, 2, { ...request('a'), inputTokens: 4, outputTokens: 2 });
  const recovered = recoverUsage(dir, { priorReceipts: [] });
  assert.deepEqual(recovered.priorReceipts.map(r => r.dispatchId), ['c', 'a', 'b']);
  assert.equal(recovered.priorReceipts.at(-1).unconfirmed, true);
  assert.deepEqual(recoverUsage(dir, recovered), recovered);
});

test('a durable question releases the worker and one reply only resumes it once', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  io.develop = async () => ({ question: '是否保留历史记录？', ok: false });
  const saved = await runStageSchedule({ ...config, io });
  assert.ok(saved.paused);
  const command = { kind: 'answer', id: 'cmd-1', planRevision: 'fixture', questionId: 'Q1', note: '保留' };
  const next = stageAdapters();
  next.commands = () => [command, command];
  const done = await runStageSchedule({ ...config, io: next, resume: saved.state });
  assert.equal(done.state.controls.length, 1);
  assert.equal(done.state.questions[0].answer, command.note);
  assert.equal(done.state.stages[0].tasks[0].attempts, 2);
});
