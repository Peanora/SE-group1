import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createCliConfig } from '../desktop/cli/model.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { executeOneParallelWorker } from '../lib/agentic/coder/parallel-layer.mjs';
import { runStageSchedule, stageProjection } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';

const secret = 'never-copy-this-unparsed-reply';
const bad = '{"calls":[{"name":"write_file","arguments":{"path":"src/f0.mjs","content":"' + secret +
  '"}},{"name":"write_file","arguments":{"path":"src/g.mjs","content":"x\\.css"}}]}';
const put = (file, content) => ({ name: 'write_file', arguments: { path: file, content } });
const first = JSON.stringify({ calls: [put('src/f0.mjs', 'export const part = 7;')] });
const last = JSON.stringify({ calls: [put('src/g.mjs', 'export const next = 8;'), { name: 'finish', arguments: { summary: 'done' } }] });
const forbidden = JSON.stringify({ calls: [put('src/f0.mjs', 'export const x = 4;'), { name: 'shell', arguments: {} }] });

async function harness(t, replies, failFast = false, stageMaxTurns = 8) {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-correct-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const requests = [], receipts = [], jobs = [];
  const config = stageFixture();
  config.policy.failFast = failFast;
  config.plan.tasks[0].writePaths.push('src/g.mjs');
  const cli = createCliConfig({ key: 'agy', model: 'offline', command: 'never-launched', prefix: [] }, async (_, _args, opts) => {
    requests.push(JSON.parse(JSON.parse(opts.input).message.content.split('\n').at(-1)).messages);
    const response = replies[requests.length - 1];
    if (!response) throw Error('unexpected request ' + requests.length);
    return { terminationConfirmed: true, exitCode: 0, stdout: JSON.stringify({
      event: 'result', result: { status: 'SUCCESS', response, usage: { input_tokens: 11, output_tokens: 3 } },
    }) };
  });
  const rawLlm = createAgenticLlm({ config: cli, onReceipt: r => receipts.push(r) });
  const io = stageAdapters();
  const other = io.develop;
  io.develop = async job => {
    if (job.task.id !== 'T0') return other(job);
    jobs.push(job);
    const ctx = { rawLlm, workspace: path.join(root, 'main'), signal: job.signal, combinedSignal: job.signal,
      attempt: 1, taskPlan: config.plan, spec: { title: 'Demo', requirements: [] }, requirements: 'Demo', onProgress() {},
      stageHooks: job, retryNote: job.note, lastCommittedSha: job.base.commit };
    return executeOneParallelWorker(ctx, { task: job.task, layer: 0, index: 1, total: 3, baseFiles: job.base.files,
      stageMaxTurns: stageMaxTurns - (job.correctionTurns ?? 0) });
  };
  return { config, io, jobs, requests, receipts, rawLlm, run: (resume, signal) => runStageSchedule({ ...config, io, resume, signal }) };
}

test('the same worker corrects one rejected batch without repeating a previous write or publishing the broken text', async t => {
  const h = await harness(t, [first, bad, last]);
  const { state } = await h.run();
  assert.equal(state.status, 'completed');
  assert.equal(h.jobs.length, 1);
  assert.equal(h.requests.length, 3);
  assert.match(h.requests[2].at(-1).content, /JSON.*列/u);
  assert.match(h.requests[2].at(-1).content, /一个文件/u);
  assert.equal(h.receipts.filter(r => r.usageKnown).length, 3);
  assert.equal(state.events.filter(e => e.type === 'reply_correction').length, 1);
  assert.equal(state.events.filter(e => e.type === 'draft' && e.taskId === 'T0').length, 2);
  assert.ok(!JSON.stringify([h.requests, state, stageProjection(state)]).includes(secret));
  assert.ok(Object.values(state.blobs).includes('export const part = 7;'));
});

test('a repeated malformed reply releases the lease and the supervisor restarts only this card with the saved files', async t => {
  const h = await harness(t, [first, bad, bad, last]);
  const { state } = await h.run();
  assert.equal(state.status, 'completed');
  assert.equal(h.jobs.length, 2);
  assert.equal(h.jobs[1].task.owner, 'Ada');
  assert.equal(h.jobs[1].draft.files.length, 1);
  assert.equal(h.jobs[1].seedFiles.length, 1);
  assert.deepEqual(h.jobs[1].task.writePaths, h.jobs[0].task.writePaths);
  assert.match(h.jobs[1].note, /一个文件/u);
  assert.equal(state.events.filter(e => e.type === 'supervisor_reassign').length, 1);
  assert.equal(state.leases.filter(l => l.taskId === 'T1').length, 1);
  const files = state.trees[state.stable.digest].map(f => f.path);
  assert.ok(files.includes('src/f0.mjs') && files.includes('src/g.mjs'));
  assert.equal(h.receipts.length, 4);
  assert.ok(!JSON.stringify(state).includes(secret));
});

test('bad replies remain bounded and keep an unrelated branch, the handoff survives a checkpoint', async t => {
  const h = await harness(t, [first, bad, bad, bad, bad]);
  h.config.plan.tasks.push({ ...h.config.plan.tasks[0], id: 'U', owner: 'Other', sharedEntities: [],
    writePaths: ['src/u.mjs'], requirementIds: ['R3'] });
  const { state, paused } = await h.run();
  assert.ok(paused);
  assert.equal(h.requests.length, 5);
  assert.equal(state.stages[0].tasks[0].status, 'held');
  assert.equal(state.stages[0].tasks[1].status, 'integrated');
  assert.ok(state.stages[0].tasks[0].draft);
  assert.equal(state.stable, null);
  const restored = await h.run(state);
  assert.ok(restored.paused);
  assert.equal(h.requests.length, 5);
  assert.equal(restored.state.events.filter(e => e.type === 'supervisor_reassign').length, 1);
  assert.equal(restored.state.events.filter(e => e.type === 'correction_exhausted').length, 1);
});

test('fail-fast, a forbidden tool, and an ambiguous provider failure never authorize reissue', async t => {
  for (const [reply, fast] of [[bad, true], [forbidden, false], [null, false]]) {
    const h = await harness(t, [reply], fast);
    await assert.rejects(h.run());
    assert.equal(h.jobs.length, 1);
    assert.equal(h.requests.length, 1);
    assert.equal(h.io.saved.at(-1).status, 'stopped');
    assert.ok(!h.io.saved.at(-1).events.some(e => e.type === 'reply_correction'));
  }
});

test('the supervisor recognizes idle loops without treating them as malformed replies or reissuing arbitrary failures', async t => {
  const text = JSON.stringify({ content: 'I will do this.' });
  const read = JSON.stringify({ calls: [{ name: 'read_file', arguments: { path: 'src/f0.mjs' } }] });
  for (const [turns, code] of [[[text, text], 'no_tool_progress'], [Array(12).fill(read), 'read_only_loop']]) {
    const h = await harness(t, [first, ...turns, last], false, 16);
    const { state } = await h.run();
    assert.equal(state.status, 'completed', code);
    assert.equal(h.jobs.length, 2);
    const event = state.events.find(e => e.type === 'supervisor_reassign');
    assert.equal(event.code, code);
    assert.equal(event.executed, undefined);
    assert.equal(stageProjection(state).activity.corrections, 0);
    assert.equal(stageProjection(state).activity.reassignments, 1);
  }
  const h = await harness(t, [first, text, text, text, text]);
  const stopped = await h.run();
  assert.equal(stopped.paused, true);
  assert.equal(h.jobs.length, 2);
  assert.equal(stopped.state.events.at(-2).type, 'correction_exhausted');
});

test('a scoped saved draft can be verified after a checkpoint without dummy edits; locked owners remain assigned', async t => {
  const finish = JSON.stringify({ calls: [{ name: 'finish', arguments: { summary: 'verified saved edit' } }] });
  const h = await harness(t, [first, bad, bad, finish]);
  h.config.policy.stages = [{ tasks: [{ title: 'feature 0', owner: 'Bob' }] }];
  const { state } = await h.run();
  assert.equal(state.status, 'completed');
  assert.equal(h.jobs[1].task.owner, 'Bob');
  assert.equal(h.requests.length, 4);
  const pending = h.io.saved.find(s => s.events.at(-1).type === 'supervisor_reassign');
  assert.ok(pending.stages[0].tasks[0].draft.digest);
  const resumed = await harness(t, [finish]);
  resumed.config.policy = h.config.policy;
  const result = await resumed.run(pending);
  assert.equal(result.state.stable.digest, state.stable.digest);
  assert.equal(resumed.jobs.length, 1);
  assert.equal(resumed.jobs[0].task.owner, 'Bob');
  assert.equal(resumed.jobs[0].lease.generation, 2);
  assert.equal(resumed.requests.length, 1);
  assert.equal(resumed.jobs[0].correctionTurns, 3);
  const forged = structuredClone(pending);
  forged.stages[0].tasks[0].recovery.turnsSpent = -10;
  await assert.rejects(resumed.run(forged), /轮次/u);
  assert.equal(resumed.requests.length, 1);
});

test('cancellation during the correction checkpoint suppresses every subsequent request', async t => {
  const h = await harness(t, [bad, last]);
  const controller = new AbortController();
  const save = h.io.save;
  h.io.save = async (state, projection, event) => {
    await save(state, projection, event);
    if (event.type === 'reply_correction') controller.abort(new Error('user cancellation'));
  };
  await assert.rejects(h.run(null, controller.signal));
  assert.equal(controller.signal.aborted, true);
  assert.ok(h.io.saved.at(-1).events.some(e => e.type === 'reply_correction'));
  assert.equal(h.requests.length, 1);
  assert.ok(!h.io.saved.at(-1).events.some(e => e.type === 'supervisor_reassign'));
});

test('reassignment prefers a related idle author and treats case variants of an owner as one seat', async t => {
  const h = await harness(t, [bad, bad, last]);
  h.config.plan.tasks[1].owner = 'BOB';
  h.config.plan.tasks.push({ ...h.config.plan.tasks[2], id: 'T3', owner: 'Pat', sharedEntities: [],
    writePaths: ['src/g.mjs'], dependsOn: ['T1'] });
  const { state } = await h.run();
  assert.equal(state.status, 'completed');
  assert.equal(h.jobs[1].task.owner, 'Pat');
});

test('repeated local syntax failures hand the actual defect and draft to a fresh worker', async t => {
  const syntax = JSON.stringify({ calls: [put('src/f0.mjs', 'export const part = ;')] });
  const check = JSON.stringify({ calls: [{ name: 'run_self_check', arguments: {} }] });
  const h = await harness(t, [syntax, check, check, check, first, last]);
  const { state } = await h.run();
  assert.equal(state.status, 'completed');
  assert.equal(h.jobs.length, 2);
  assert.equal(h.jobs[1].seedFiles[0].content, 'export const part = ;');
  assert.ok(h.jobs[1].note.includes('上次检查'));
  assert.equal(state.events.find(e => e.type === 'supervisor_reassign').code, 'repeated_check_failure');
});

test('a fresh lease cannot reset the task limit or spend the last delivery call twice', async t => {
  const exhausted = await harness(t, [bad, last], false, 1);
  assert.equal((await exhausted.run()).paused, true);
  assert.equal(exhausted.requests.length, 1);
  assert.equal(exhausted.jobs.length, 1);
  const capped = await harness(t, [bad, bad, first, last], false, 3);
  const r = await capped.run();
  assert.equal(r.paused, true);
  assert.equal(capped.jobs[1].correctionTurns, 2);
  assert.equal(capped.requests.length, 3);
  const shared = await harness(t, [bad, last]);
  shared.rawLlm.hasCallBudget = () => shared.requests.length < 1;
  const { state } = await shared.run();
  assert.equal(shared.requests.length, 1);
  assert.equal(shared.jobs.length, 1);
  assert.equal(state.status, 'paused');
  assert.match(state.stages[0].tasks[0].reason, /用量不足/u);
  assert.ok(!state.events.some(e => e.type === 'reply_correction'));
});
