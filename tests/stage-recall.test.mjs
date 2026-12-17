import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as yieldToScheduler } from 'node:timers/promises';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';

function isolated(config, id, owner, after = []) {
  const task = { ...config.plan.tasks[2], id, title: id, owner, dependsOn: after, sharedEntities: [],
    writePaths: ['src/' + id + '.mjs'], requirementIds: ['R-' + id] };
  config.plan.tasks.push(task);
}

async function until(job, ready) {
  job.signal.throwIfAborted();
  const stop = Promise.withResolvers();
  const abort = () => stop.reject(job.signal.reason);
  job.signal.addEventListener('abort', abort, { once: true });
  try { await Promise.race([ready, stop.promise]); }
  finally { job.signal.removeEventListener('abort', abort); }
}

function lateFailure(io, ready) {
  const check = io.verify;
  io.verify = async job => {
    if (job.base.version !== 'V1') return check(job);
    await until(job, ready);
    return { ok: false, digest: job.base.digest, error: 'invalid note', issue: { paths: ['src/f1.mjs'] }, suite: { id: 'V1' } };
  };
}

test('a completed independent branch stays reusable when its substitute author is called back', async () => {
  const config = stageFixture(), io = stageAdapters();
  config.plan.tasks[2].owner = 'Bob';
  isolated(config, 'helper', 'Lin');
  const integrated = Promise.withResolvers();
  const { save, develop } = io;
  io.save = async state => {
    await save(state);
    if (state.stages[2].tasks.find(r => r.id === 'helper').status === 'integrated') integrated.resolve();
  };
  io.develop = async job => {
    if (job.task.id === 'helper' && job.lease.attempt === 1) {
      const reply = { code: 'cli_tool_json', executed: 0, line: 1, column: 12 };
      await job.saveDraft(await develop(job));
      await job.requestCorrection(reply);
      return { ok: false, thrown: true, rejectedReply: reply, turns: 3, error: 'malformed tool request' };
    }
    if (job.task.id === 'T2' && job.lease.attempt === 1) await until(job, integrated.promise);
    return develop(job);
  };
  lateFailure(io, integrated.promise);
  const { state, candidate } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  assert.equal(state.status, 'completed');
  const [issue] = state.issues;
  assert.equal(issue.assignedTo, 'Ada');
  assert.deepEqual(issue.impact.recalled, ['T2']);
  assert.deepEqual(issue.impact.continues, ['helper']);
  assert.deepEqual(state.leases.filter(l => l.taskId === 'helper').map(l => l.owner), ['Lin', 'Ada']);
  const merges = state.events.filter(e => e.type === 'integrated' && e.taskId === 'helper');
  assert.equal(merges.length, 2);
  assert.equal(merges[0].source, merges[1].source);
  assert.notEqual(merges[0].base, merges[1].base);
  assert.ok(candidate.files.some(f => f.path === 'src/helper.mjs'));
  assert.ok(candidate.files.some(f => f.content.includes('FIX-D1')));
});

test('a pending unrelated card cannot take a repair seat while another developer hands off', async () => {
  const config = stageFixture(), io = stageAdapters();
  config.plan.tasks[2].owner = 'Bob';
  isolated(config, 'input', 'Lin');
  isolated(config, 'later', 'aDA', ['input']);
  const active = Promise.withResolvers(), released = Promise.withResolvers(), merged = Promise.withResolvers();
  const { develop, save } = io;
  io.save = async (state, view, event) => {
    await save(state);
    if (event.type === 'integrated' && event.taskId === 'input') merged.resolve();
  };
  io.develop = async job => {
    if (job.task.id === 'input') await released.promise;
    if (job.task.id === 'T2' && job.lease.attempt === 1) {
      active.resolve();
      await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }));
      released.resolve();
      await merged.promise;
      await yieldToScheduler();
    }
    return develop(job);
  };
  lateFailure(io, active.promise);
  const { state } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  const [issue] = state.issues;
  assert.equal(state.status, 'completed');
  assert.deepEqual(issue.impact.recalled, ['T2']);
  assert.deepEqual(issue.impact.continues, ['input', 'later']);
  const seq = (type, task) => state.events.find(e => e.type === type && e.taskId === task).sequence;
  assert.ok(seq('integrated', 'input') < seq('withdrawn', 'T2'));
  assert.ok(seq('withdrawn', 'T2') < seq('dispatched', 'FIX-D1'));
  assert.ok(seq('integrated', 'FIX-D1') < seq('dispatched', 'later'));
  assert.equal(state.leases.filter(l => l.taskId === 'later').length, 1);
});

test('an unrelated live assignment yields its author with a draft and cannot land a stale reply', async () => {
  const config = stageFixture(), io = stageAdapters();
  config.plan.tasks[2].owner = 'Bob';
  isolated(config, 'label', 'ADA');
  const active = Promise.withResolvers(), { develop } = io;
  io.develop = async job => {
    if (job.task.id === 'label' && job.lease.attempt === 1) {
      const draft = await develop(job);
      await job.saveDraft(draft);
      active.resolve();
      await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }));
      return draft;
    }
    if (job.task.id === 'label') {
      assert.ok(job.draft.files.some(f => f.path === 'src/label.mjs'));
      assert.ok(job.base.files.some(f => f.content.includes('FIX-D1')));
    }
    return develop(job);
  };
  lateFailure(io, active.promise);
  const { state } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  const [issue] = state.issues;
  assert.deepEqual(issue.impact.recalled, ['T2', 'label']);
  assert.ok(!issue.impact.related.includes('label'));
  assert.deepEqual(state.leases.filter(l => l.taskId === 'label').map(l => l.status), ['revoked', 'completed']);
  assert.equal(state.events.filter(e => e.type === 'branch_saved' && e.taskId === 'label').length, 1);
  assert.equal(issue.before.suiteHash, issue.after.suiteHash);
  const checkpoint = io.saved.find(s => s.events.at(-1).type === 'defect');
  const calls = [];
  const held = await runStageSchedule({ ...config, io: stageAdapters(calls), resume: checkpoint });
  assert.ok(held.paused);
  assert.deepEqual(calls, []);
  const next = stageAdapters(calls);
  next.resumeAuthorized = true;
  const resumed = await runStageSchedule({ ...config, io: next, resume: held.state });
  assert.equal(resumed.state.stable.digest, state.stable.digest);
  assert.equal(resumed.state.events.filter(e => e.type === 'recall').length, 1);
  assert.equal(calls.filter(c => c === 'start:FIX-D1').length, 1);
});

test('a broken QA environment does not preempt an independent developer for a nonexistent business fix', async () => {
  const config = stageFixture(), io = stageAdapters();
  const later = config.plan.tasks[2];
  later.dependsOn = [];
  later.sharedEntities = [];
  const active = Promise.withResolvers(), blocked = Promise.withResolvers();
  const { save, verify, develop } = io;
  io.verify = async job => {
    if (job.base.version !== 'V1') return verify(job);
    await until(job, active.promise);
    return { ok: false, digest: job.base.digest, suite: { id: 'V1' }, error: 'EACCES: sandbox launch failed',
      issue: { kind: 'environment', paths: ['src/f1.mjs'] } };
  };
  io.save = async (state, view, event) => {
    await save(state);
    if (event.type === 'review_needed') blocked.resolve();
  };
  io.develop = async job => {
    if (job.task.id === later.id) {
      active.resolve();
      await until(job, blocked.promise);
    }
    return develop(job);
  };
  const { state, paused } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  assert.ok(paused);
  assert.equal(state.stable.version, 'V0');
  assert.equal(state.stages[1].repair, null);
  assert.deepEqual(state.issues[0].impact.recalled, []);
  assert.equal(state.stages[2].tasks[0].status, 'integrated');
  assert.equal(state.stages[2].candidate, null);
});

async function savedDefect(gate = 'verify') {
  const config = stageFixture(), io = stageAdapters();
  const check = io[gate];
  io[gate] = async job => job.base.version === 'V0'
    ? { ok: false, digest: job.base.digest, suite: { id: 'V0' }, error: 'invalid text', issue: { paths: ['src/f0.mjs'] } }
    : check(job);
  const original = await runStageSchedule({ ...config, io });
  const resume = io.saved.find(s => s.events.at(-1).type === 'defect');
  return { config, original, resume };
}

for (const gate of ['quick', 'verify']) test(gate + ' failure resumes its decided repair exactly once before the recall notice', async () => {
  const { config, original, resume } = await savedDefect(gate);
  const calls = [], io = stageAdapters(calls);
  const { state } = await runStageSchedule({ ...config, io, resume });
  assert.equal(state.status, 'completed');
  assert.equal(state.stable.digest, original.state.stable.digest);
  assert.equal(calls.filter(c => c === 'start:FIX-D1').length, 1);
  assert.ok(!calls.includes('start:T0'));
  assert.equal(state.events.filter(e => e.type === 'defect').length, 1);
  assert.equal(state.events.filter(e => e.type === 'recall').length, 1);
  const notice = io.saved.find(s => s.events.at(-1).type === 'recall');
  const again = await runStageSchedule({ ...config, io: stageAdapters(), resume: notice });
  assert.equal(again.state.stable.digest, state.stable.digest);
  assert.equal(again.state.events.filter(e => e.type === 'recall').length, 1);
});

test('an undecided legacy defect still pauses, and a mismatched repair cannot authorize new calls', async () => {
  const { config, resume } = await savedDefect();
  const legacy = structuredClone(resume);
  legacy.stages[0].repair = null;
  legacy.stages[0].status = 'rejected';
  legacy.issues[0].status = 'open';
  const calls = [];
  const held = await runStageSchedule({ ...config, io: stageAdapters(calls), resume: legacy });
  assert.ok(held.paused);
  assert.equal(held.state.issues[0].status, 'needs_review');
  assert.ok(resume.stages[0].repair);
  for (const tamper of [
    s => { s.issues[0].digest = s.initialDigest; },
    s => { s.issues[0].impact.kind = 'fixture'; },
    s => { s.stages[0].repair.writePaths = ['src/foreign.mjs']; },
    s => { s.issues[0].impact.writePaths.push('src/foreign.mjs'); },
  ]) {
    const altered = structuredClone(resume);
    tamper(altered);
    await assert.rejects(runStageSchedule({ ...config, io: stageAdapters(calls), resume: altered }), /修复派单/u);
  }
  assert.deepEqual(calls, []);
});
