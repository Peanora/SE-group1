import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { normalizeStagePolicy } from '../lib/core/stage-policy.mjs';
import { planChangeImpact } from '../lib/core/stage-impact.mjs';
import { compileStagePlan, generateStagePlan } from '../lib/agentic/workflow/stage-plan.mjs';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { requiresAuthBoundary } from '../lib/agentic/design-review.mjs';
import { stageFixture, stageAdapters } from './helpers/stage-fixture.mjs';

const spec = { title: '借用台', requirements: ['登记', '预约', '查询'].map((title, index) => ({ id: 'REQ-00' + (index + 1), title })) };
const planData = () => ({
  stages: spec.requirements.map(r => ({ goal: r.title, contract: r.title + '使用稳定设备编号' })),
  tasks: spec.requirements.map((req, i) => ({
    stageIndex: i, id: 'TASK-00' + (i + 1), title: req.title, description: req.title, owner: 'Agent ' + i,
    requirementIds: [req.id], acceptance: [req.title + '结果可核对'], dependsOn: [],
    writePaths: i ? ['src/items' + i + '.mjs'] : ['src/app.mjs', 'public/index.html', 'tests/items.test.mjs'],
  })),
});
const policy = { enabled: true, stages: [
  { goal: '最小登记' }, { goal: '处理预约' },
  { goal: '查询', startWhen: 'custom', tasks: [{ title: '查询', owner: 'Lee', priority: 1, startWhen: 'contract' }] },
] };

test('T02 · user-defined milestones survive generation, high risk may only tighten the gate', () => {
  const parsed = planData();
  const plan = compileStagePlan({ spec, policy, parsed });
  assert.deepEqual(plan.stages.map(s => s.goal), policy.stages.map(s => s.goal));
  assert.equal(plan.tasks[0].startWhen, 'verified');
  assert.equal(plan.tasks[1].startWhen, 'verified');
  assert.equal(plan.tasks[2].owner, 'Lee');
  assert.equal(plan.tasks[2].priority, 1);
  assert.equal(plan.tasks[2].startWhen, 'contract');
  assert.deepEqual(plan.tasks[2].dependsOn, []);
  parsed.tasks[2].highRisk = true;
  assert.equal(compileStagePlan({ spec, policy, parsed }).tasks[2].startWhen, 'verified');
  assert.deepEqual(normalizeStagePolicy(normalizeStagePolicy(policy)), normalizeStagePolicy(policy));
  assert.throws(() => normalizeStagePolicy({ ...policy, startWhen: 'released' }));
  assert.throws(() => normalizeStagePolicy({ enabled: true, stages: [{ goal: '登记', owner: 'QA' }] }));
  assert.equal(requiresAuthBoundary('管理员使用，无需登录或注册。'), false);
  assert.equal(requiresAuthBoundary('只有管理员能够删除设备，访客应返回 403。'), true);
});

test('T02 · a high-priority reader waits for a new file even when it was listed before its producer', () => {
  const parsed = planData();
  parsed.tasks.unshift({ ...parsed.tasks[1], id: 'TASK-004', title: '显示可预约日期',
    owner: 'Lee', priority: 1, reads: ['src/items1.mjs'], writePaths: ['src/dates.mjs'] });
  const plan = compileStagePlan({ spec, policy, parsed });
  assert.deepEqual(plan.tasks.find(t => t.id === 'TASK-004').dependsOn, ['TASK-002']);
  parsed.tasks[0].reads = ['src/items2.mjs'];
  assert.throws(() => compileStagePlan({ spec, policy, parsed }), /输入文件/u);
});

test('strict DAG validation does not silently add missing requirements, drop cycles or widen scope', () => {
  for (const edit of [
    p => { p.tasks[2].requirementIds = ['REQ-002']; },
    p => { p.tasks[1].dependsOn = ['TASK-003']; },
    p => { p.tasks[1].writePaths = ['../owner.mjs']; },
    p => { p.tasks[0].writePaths.pop(); },
    p => { p.tasks[2].id = 'TASK-002'; },
    p => { p.tasks[1].dependsOn = ['TASK-002']; },
    p => { p.tasks[2].title = '篡改'; },
    p => { p.stages.pop(); },
  ]) {
    const parsed = planData();
    edit(parsed);
    assert.throws(() => compileStagePlan({ spec, policy, parsed }));
  }
});

test('a rejected plan can receive one structural correction unless fail-fast was requested', async () => {
  for (const failFast of [true, false]) {
    let count = 0;
    const call = generateStagePlan({ spec, policy: { ...policy, failFast }, requirements: '借用台',
      llm: { chat: async () => ({ content: ++count === 1 ? '{}' : JSON.stringify(planData()) }) } });
    if (failFast) await assert.rejects(call);
    else assert.equal((await call).tasks.length, 3);
    assert.equal(count, failFast ? 1 : 2);
  }
});

test('T02 · contract work prepares an isolated branch on V0 before the V1 quick check, without integrating early', { timeout: 10000 }, async () => {
  const config = stageFixture();
  Object.assign(config.plan.tasks[2], { owner: 'Taylor', startWhen: 'contract', dependsOn: ['T0'], sharedEntities: [] });
  config.plan.stages[2].startWhen = 'custom';
  const hold = Promise.withResolvers();
  const io = stageAdapters();
  const develop = io.develop;
  io.develop = async job => {
    if (job.task.id === 'T1') await hold.promise;
    if (job.task.id === 'T2') {
      assert.equal(job.preparation.parent, 'V1');
      assert.equal(job.base.version, 'V0');
      assert.equal(job.base.files.length, 1);
      hold.resolve();
    }
    return develop(job);
  };
  const { state } = await runStageSchedule({ ...config, io });
  const events = state.events;
  const start = events.findIndex(e => e.type === 'dispatched' && e.taskId === 'T2');
  const quick = events.findIndex(e => e.type === 'quick_passed' && e.commit === state.stages[1].candidate.commit);
  const merged = events.findIndex(e => e.type === 'integrated' && e.taskId === 'T2');
  assert.ok(start >= 0 && start < quick && quick < merged);
});

test('T10 · insert one predecessor, keep its file grant narrow, persist it and reject stale edits', async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const cmd = { kind: 'insert', id: 'split', title: '接口整理', taskId: 'T1', path: 'src/f1.mjs', note: '稳定接口',
    expectedAttempt: 0, expectedRevision: 0, planRevision: 'fixture' };
  io.commands = () => [cmd, cmd, { ...cmd, id: 'stale', path: 'src/f0.mjs' }];
  const { state } = await runStageSchedule({ ...config, io });
  const [inserted, parent] = state.stages[1].tasks;
  assert.equal(inserted.parentId, 'T1');
  assert.deepEqual(inserted.writePaths, ['src/f1.mjs']);
  assert.ok(parent.dependsOn.includes(inserted.id));
  assert.ok(parent.mergeOrder > inserted.mergeOrder);
  assert.equal(state.scheduleRevision, 1);
  assert.equal(state.controls.length, 2);
  assert.match(state.controls.at(-1).error, /刷新/u);
  const done = await runStageSchedule({ ...config, resume: state, io: stageAdapters() });
  assert.equal(done.state.stages[1].tasks.length, 2);
});

test('T10 · changing the date rule while V2 is running holds publication, leaves V0 available, and retains drafts', { timeout: 10000 }, async () => {
  const config = stageFixture();
  const io = stageAdapters();
  const original = io.develop;
  let commands = [];
  let wake;
  io.commands = () => commands;
  io.listen = notify => { wake = notify; };
  io.develop = async job => {
    const result = await original(job);
    if (job.task.id !== 'T2') return result;
    await job.saveDraft(result);
    commands = [{ kind: 'scope', id: 'dates', taskId: 'T1', planRevision: 'fixture', expectedRevision: 0, note: '改为左闭右开' }];
    wake();
    await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }));
    return result;
  };
  const { state, paused } = await runStageSchedule({ ...config, io });
  assert.ok(paused);
  const impact = planChangeImpact(state.stages, 'T1');
  assert.equal(impact.base.version, 'V0');
  assert.deepEqual(impact.affected, ['T1', 'T2']);
  assert.equal(state.scopeChange.base.commit, impact.base.commit);
  assert.equal(state.stages[0].requiresRecheck, undefined);
  assert.ok(state.stages[2].tasks[0].draft);
  const untouched = [];
  const waiting = await runStageSchedule({ ...config, io: stageAdapters(untouched), resume: state });
  assert.ok(waiting.paused);
  assert.deepEqual(untouched, []);
  const cancel = stageAdapters();
  cancel.commands = () => [{ kind: 'withdraw_change', changeId: 'dates', id: 'cancel', expectedRevision: 1, planRevision: 'fixture' }];
  const done = await runStageSchedule({ ...config, io: cancel, resume: waiting.state });
  assert.equal(done.state.status, 'completed');
  assert.equal(done.state.stages[0].tasks[0].attempts, 1);
});
