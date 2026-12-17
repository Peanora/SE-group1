import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { stageFixture, stageAdapters } from './helpers/stage-fixture.mjs';
import { initialStageState, openTree, stageProjection } from '../lib/agentic/workflow/stage-ledger.mjs';
import { StageIntegration } from '../lib/agentic/workflow/stage-integration.mjs';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { summarizeCoordination } from '../lib/agentic/workflow/stage-summary.mjs';
import { stageControlHandlers, stageControlBridge, stageRequirements } from '../lib/agentic/delivery/stage-control.mjs';
import { evaluateRequirementCoverage } from '../lib/agentic/requirement-coverage.mjs';
import { createSsePayload } from '../lib/core/contracts.mjs';
import { analyzeStageImpact } from '../lib/agentic/review/impact.mjs';

test('T10 · the scope heading is context, both the original clause and each change still require mapping', () => {
  const original = '管理员可以导入本地通讯录。';
  const note = '将便签长度上限从 80 改为 60 个字符。60 个允许保存，61 个必须拒绝，列表计数不受影响。';
  const source = stageRequirements(original, { note });
  assert.equal(stageRequirements(original, null), original);
  const spec = { requirements: [{ id: 'REQ-001', title: original }] };
  const incomplete = evaluateRequirementCoverage(source, { spec });
  assert.deepEqual(incomplete.uncoveredClauses.map(c => c.text), ['将便签长度上限从 80 改为 60 个字符。',
    '60 个允许保存，61 个必须拒绝，列表计数不受影响。']);
  spec.requirements.push({ id: 'REQ-002', title: note });
  const full = evaluateRequirementCoverage(source, { spec });
  assert.equal(full.totalTrackableClauses, 3);
  assert.equal(full.uncoveredCount, 0);
  const missingOld = evaluateRequirementCoverage(source, { spec: { requirements: spec.requirements.slice(1) } });
  assert.deepEqual(missingOld.uncoveredClauses.map(c => c.text), [original]);
});

test('T04 · a later writer or reader cannot overwrite the incoming branch or advance its integration ref', async () => {
  for (const readOnly of [false, true]) {
    const { plan } = stageFixture();
    const primary = { path: 'src/f0.mjs', content: 'export const name = "before"' };
    const state = initialStageState(plan, [primary]);
    const events = [];
    const session = { state, io: stageAdapters(), signal: new AbortController().signal,
      record: async type => { events.push(type); }, policy: { failFast: false } };
    const integration = new StageIntegration(session);
    await integration.restore();
    const stage = state.stages[0];
    const row = stage.tasks[0];
    const task = { ...plan.tasks[0], reads: readOnly ? [primary.path] : [], writePaths: [readOnly ? 'public/ui.js' : primary.path] };
    const updated = { ...primary, content: 'export const title = "after"' };
    const files = readOnly ? [primary, { path: 'public/ui.js', content: 'display(row.name)' }]
      : [{ ...primary, content: 'export const name = "other"' }];
    await integration.saveBranch(stage, row, task, { id: 'G1-L1', base: state.initial }, { files });
    const target = await integration.commit([updated], [state.initial.commit], 'task/G1-L2', stage);
    stage.work = target;
    assert.equal(await integration.merge(stage, row, task), false);
    assert.deepEqual(openTree(state, stage.work.digest), [updated]);
    assert.equal(row.status, 'pending');
    assert.equal(row.draft.digest, row.branch.digest);
    assert.ok(events.includes('merge_conflict'));
    assert.ok(!events.includes('integrated'));
  }
});

test('T04 · shared state and file consumption propagate beyond the first receiver', () => {
  const { plan } = stageFixture();
  plan.tasks.push({ ...plan.tasks[2], id: 'report', owner: 'Lin', dependsOn: [],
    reads: ['src/f2.mjs'], writePaths: ['public/table.js'], sharedEntities: [] });
  const impact = analyzeStageImpact({ tasks: plan.tasks, index: 1, issue: { paths: ['src/f1.mjs'] } });
  assert.ok(impact.related.includes('report'));
});

test('a supervisor can only quote a confirmed source, repeated requests go to the user', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  let consults = 0;
  io.develop = async () => ({ ok: false, question: '字段名已确定吗？' });
  io.consult = async () => {
    consults++;
    return { ok: true, selection: { needsUser: false, sourceId: 'V0', text: 'discard untrusted answer' } };
  };
  const { state, paused } = await runStageSchedule({ ...config, io });
  assert.ok(paused);
  assert.equal(consults, 1);
  assert.equal(state.questions[0].answer, config.plan.stages[0].contract);
  assert.equal(state.questions[1].answer, null);
  assert.equal(state.stages[0].tasks[0].lease, null);
  assert.ok(!JSON.stringify(summarizeCoordination(state)).includes('discard untrusted answer'));
});

test('T05 · an ordinary worker setback retains a draft, disjoint work finishes before pausing', async () => {
  const config = stageFixture();
  config.plan.tasks.push({ ...config.plan.tasks[0], id: 'other', owner: 'Lin', sharedEntities: [],
    writePaths: ['src/extra.mjs'], requirementIds: ['R3'] });
  const io = stageAdapters();
  const develop = io.develop;
  io.develop = async job => job.task.id === 'T0'
    ? { ...await develop(job), ok: false, error: 'needs clarification' } : develop(job);
  const { paused, state } = await runStageSchedule({ ...config, io });
  assert.ok(paused);
  const [held, done] = state.stages[0].tasks;
  assert.equal(held.status, 'held');
  assert.ok(held.draft.digest);
  assert.equal(done.status, 'integrated');
  assert.equal(state.stable, null);
});

test('T07 · QA and two in-flight workers stop before a late success can publish', { timeout: 10000 }, async () => {
  const config = stageFixture();
  config.policy.failFast = true;
  config.plan.tasks.push({ ...config.plan.tasks[2], id: 'other', owner: 'Lin', dependsOn: ['T0'],
    writePaths: ['public/other.js'], sharedEntities: [] });
  const idle = Promise.withResolvers();
  let active = 0;
  const io = stageAdapters();
  const dev = io.develop;
  const verify = io.verify;
  io.develop = async job => {
    if (job.task.stageIndex !== 2) return dev(job);
    if (++active === 2) idle.resolve();
    await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }));
    return dev(job);
  };
  io.verify = async job => {
    if (job.stage.index !== 1) return verify(job);
    await idle.promise;
    job.reportFailure(new Error('first failure'));
    throw Error('later cancellation');
  };
  await assert.rejects(runStageSchedule({ ...config, io }), /first failure/u);
  const state = io.saved.at(-1);
  const stop = state.events.findIndex(e => e.type === 'stop');
  assert.equal(state.events[stop].inFlight.length, 3);
  assert.equal(state.stable.index, 0);
  assert.ok(!state.events.slice(stop).some(e => ['dispatched', 'integrated', 'stage_passed', 'candidate'].includes(e.type)));
  assert.equal(state.leases.filter(l => l.status === 'active').length, 0);
});

test('T05 · a stage event preserves its SSE envelope and only follows the stored snapshot', async () => {
  const run = {};
  const messages = [];
  const bridge = stageControlBridge({
    store: {},
    async applyRunMutation(projectId, runId, mutate) { mutate(run, 'now'); },
    emitSse(projectId, runId, eventType, nodeId, data) {
      assert.equal(run.coordination.sequence, data.sequence);
      messages.push(createSsePayload({ seq: 74, projectId, runId, nodeId, eventType, data }));
    },
  }, { projectId: 'project', runId: 'run' });
  await bridge.hooks.publish({ sequence: 38, planRevision: 'plan' },
    { sequence: 38, type: 'integrated', text: 'V2 draft integrated' }, []);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].eventType, 'node.log');
  assert.equal(messages[0].kind, 'stage_event');
  assert.equal(messages[0].stageEventType, 'integrated');
  assert.equal(messages[0].seq, 74);
});

test('T05 · a command is idempotent, bound to the current assignment, and cannot be repurposed', async () => {
  const { plan } = stageFixture();
  const run = { status: 'running', stagePolicy: { enabled: true }, coordination: initialStageState(plan, []) };
  const control = stageControlHandlers({ activeRuns: new Map(), store: { getRun: () => ({ run }) },
    async applyRunMutation(_project, _id, change) { change(run, 'now'); } });
  const send = input => control.stageCommand('p', 'r', input);
  const cmd = { kind: 'assign', taskId: 'T0', id: 'one', owner: 'Uma', expectedAttempt: 0, planRevision: 'fixture',
    sessionId: run.coordination.sessionId };
  await send(cmd);
  await send(cmd);
  assert.equal(run.stageCommands.length, 1);
  await assert.rejects(send({ ...cmd, owner: 'Maya' }));
  await assert.rejects(send({ ...cmd, id: 'two', expectedAttempt: 1 }));
  await assert.rejects(send({ ...cmd, id: 'three', planRevision: 'other' }));
  await assert.rejects(send({ ...cmd, id: 'four', sessionId: 'prior' }));
  run.coordination.stages[0].tasks[0].controlRevision = 1;
  await assert.rejects(send({ ...cmd, id: 'stale', expectedTaskRevision: 0 }), { status: 409 });
  await send({ ...cmd, id: 'updated', expectedTaskRevision: 1 });
  assert.equal(run.stageCommands.length, 2);
});

test('T05 · a queued edit may not overwrite a newer handoff on the same pending card', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const edit = { kind: 'assign', id: 'one', taskId: 'T0', expectedAttempt: 0, expectedRevision: 0,
    expectedTaskRevision: 0, owner: 'Uma', priority: 1, note: 'Use the accepted schema', planRevision: 'fixture' };
  io.commands = () => [edit, { ...edit, id: 'two', priority: 3, owner: 'Old' },
    { ...edit, id: 'other', taskId: 'T1', owner: 'Lee' }];
  const { state } = await runStageSchedule({ ...config, io });
  const view = stageProjection(state);
  assert.equal(view.stages[0].tasks[0].owner, 'Uma');
  assert.equal(view.stages[0].tasks[0].priority, 1);
  assert.equal(view.stages[0].tasks[0].controlRevision, 1);
  assert.match(state.controls[1].error, /刷新/u);
  assert.equal(view.stages[1].tasks[0].owner, 'Lee');
  assert.equal(view.scheduleRevision, 0);
  assert.equal(view.appliedCommands, 2);
});
