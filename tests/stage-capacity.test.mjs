import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStagePolicy } from '../lib/core/stage-policy.mjs';
import { compileStagePlan, generateStagePlan } from '../lib/agentic/workflow/stage-plan.mjs';
import { runStageSchedule } from '../lib/agentic/workflow/stage-coordinator.mjs';
import { stageAdapters, stageFixture } from './helpers/stage-fixture.mjs';

const spec = { title: 'Demo', requirements: ['Record', 'Query', 'View', 'Filter'].map((title, i) => ({ id: 'REQ-00' + (i + 1), title })) };
function input(split = false) {
  const stages = [{ goal: 'Record', contract: 'minimal' }, { goal: 'Query and view', contract: 'GET /api/list' }];
  if (split) stages.push({ goal: 'Filter', contract: 'GET /api/list?q' });
  const tasks = spec.requirements.map((r, i) => ({
    id: 'TASK-00' + (i + 1), title: r.title, stageIndex: i === 3 && split ? 2 : Number(i > 0),
    description: r.title, owner: ['A', 'A', 'B', 'A'][i], requirementIds: [r.id], acceptance: [r.title + ' works'],
    writePaths: [['src/app.mjs', 'public/index.html', 'tests/app.test.mjs'], ['src/query.mjs'], ['public/index.html', 'public/app.js'],
      ['src/app.mjs', 'tests/app.test.mjs']][i],
    dependsOn: [[], ['TASK-001'], ['TASK-001'], ['TASK-002', 'TASK-003']][i],
  }));
  return { stages, tasks };
}
function configuration(settings = {}, parsed = input()) {
  const policy = normalizeStagePolicy({ enabled: true, maxDevelopers: 2, ...settings });
  const plan = compileStagePlan({ parsed, spec, policy });
  return { plan, policy };
}

test('the supervisor analyzes actual dependencies, slots and conflicts, not a generic shared-entry veto', () => {
  const { plan } = configuration();
  assert.equal(plan.parallelPlan.parallelTaskCount, 2);
  assert.deepEqual(plan.parallelPlan.parallelEligibleGroups[0].taskIds.sort(), ['TASK-002', 'TASK-003']);
  assert.equal(plan.parallelPlan.maxSuggestedConcurrency, 2);
  assert.deepEqual(plan.parallelPlan.overlapTaskIds, []);
  assert.equal(configuration({ maxDevelopers: 1 }).plan.parallelPlan.eligible, false);
  for (const mutate of [
    p => { p.tasks[2].owner = p.tasks[1].owner; },
    p => { p.tasks[2].reads = ['src/query.mjs']; },
    p => { p.tasks[2].sharedEntities = p.tasks[1].sharedEntities = ['list']; },
    p => { p.tasks[2].dependsOn.push('TASK-002'); },
  ]) {
    const parsed = input();
    mutate(parsed);
    assert.equal(configuration({}, parsed).plan.parallelPlan.eligible, false);
  }
  const constrained = input(true);
  constrained.tasks[3].highRisk = true;
  assert.deepEqual(configuration({}, constrained).plan.parallelPlan.overlapTaskIds, []);
  assert.deepEqual(configuration({}, input(true)).plan.parallelPlan.overlapTaskIds, ['TASK-004']);
});

test('two-stage overlap is opt-in and never admits risky cards or promotes V1 ahead of V0', async () => {
  assert.throws(() => normalizeStagePolicy({ enabled: true, allowMvpOverlap: 'yes' }));
  for (const allowMvpOverlap of [true, false]) {
    const parsed = input();
    parsed.tasks[2].highRisk = true;
    const cfg = configuration({ allowMvpOverlap }, parsed);
    assert.deepEqual(normalizeStagePolicy(cfg.policy), cfg.policy);
    assert.equal(cfg.plan.tasks[1].startWhen, allowMvpOverlap ? 'quick' : 'verified');
    assert.equal(cfg.plan.tasks[2].startWhen, 'verified');
    assert.deepEqual(cfg.plan.parallelPlan.overlapTaskIds, allowMvpOverlap ? ['TASK-002'] : []);
    const io = stageAdapters();
    const verify = io.verify;
    let speculative = false;
    io.verify = async job => {
      if (!job.stage.index) await new Promise(resolve => setTimeout(resolve, 35));
      return verify(job);
    };
    const { state } = await runStageSchedule({ ...cfg, io });
    const passed = state.events.find(e => e.type === 'stage_passed' && e.stageIndex === 0);
    const assigned = id => state.events.find(e => e.type === 'dispatched' && e.taskId === id);
    speculative = assigned('TASK-002').sequence < passed.sequence;
    assert.equal(speculative, allowMvpOverlap);
    assert.ok(assigned('TASK-003').sequence > passed.sequence);
    assert.ok(assigned('TASK-004').sequence > passed.sequence);
    assert.equal(state.stable.version, 'V1');
  }
});

test('the supervisor revisits a collapsed automatic roadmap once, preserves locked goals and honors fail-fast', async () => {
  for (const policy of [{}, { stages: input().stages }, { failFast: true }, { startWhen: 'verified' }, { allowMvpOverlap: true }]) {
    const requests = [];
    const llm = { async chat({ purpose }) { requests.push(purpose); return { content: JSON.stringify(input(requests.length > 1)) }; } };
    const plan = await generateStagePlan({ policy: { enabled: true, ...policy }, spec, llm, requirements: 'Demo' });
    if (!Object.keys(policy).length) {
      assert.deepEqual(requests, ['supervisor_stage_plan', 'supervisor_stage_overlap_review']);
      assert.equal(plan.stages.length, 3);
      assert.deepEqual(plan.parallelPlan.overlapTaskIds, ['TASK-004']);
    } else assert.equal(requests.length, 1);
  }
});

test('a planning optimization cannot replace a valid plan with a malformed reply or shed requirements', async () => {
  let calls = 0;
  const llm = { async chat() { return { content: ++calls === 1 ? JSON.stringify(input()) : '{}' }; } };
  const plan = await generateStagePlan({ policy: { enabled: true }, spec, llm, requirements: 'Demo' });
  assert.equal(calls, 2);
  assert.equal(plan.tasks.length, 4);
  assert.ok(plan.structure.ok);
  assert.match(plan.parallelPlan.summary, /保留|未安排/u);
});

test('overlap cannot be obtained by downgrading risk, dropping conditions, exchanging owners or extending write permissions', async () => {
  for (const change of ['risk', 'verified', 'scope', 'acceptance', 'actor', 'dependency']) {
    const base = input(), next = input(true);
    if (change === 'risk') base.tasks[3].highRisk = true;
    if (change === 'verified') base.tasks[3].startWhen = 'verified';
    if (change === 'scope') next.tasks[3].writePaths.push('src/unauthorized.mjs');
    if (change === 'acceptance') next.tasks[3].acceptance = ['TODO'];
    if (change === 'actor') next.tasks[3].owner = 'Someone else';
    if (change === 'dependency') next.tasks[3].dependsOn = ['TASK-002'];
    const llm = { async chat({ purpose }) { return { content: JSON.stringify(purpose === 'supervisor_stage_plan' ? base : next) }; } };
    const plan = await generateStagePlan({ policy: { enabled: true }, spec, llm, requirements: 'Demo' });
    assert.equal(plan.planRevision, configuration({}, base).plan.planRevision, change);
    assert.deepEqual(plan.parallelPlan.overlapTaskIds, []);
  }
});

test('a failed MVP recalls its consumer, keeps the independent branch, and cannot leak the old parent into V1', async () => {
  const config = stageFixture();
  config.policy.allowMvpOverlap = true;
  config.plan.stages.pop();
  config.plan.tasks[2] = { ...config.plan.tasks[2], stageIndex: 1, owner: 'Lin', dependsOn: [], sharedEntities: [] };
  const ready = Promise.withResolvers();
  const io = stageAdapters(), { save, verify, develop } = io;
  const seen = [];
  io.save = async state => {
    await save(state);
    if (state.stages[1].tasks.every(t => t.status === 'integrated')) ready.resolve();
  };
  io.develop = async job => {
    seen.push([job.task.id, job.base.version, job.task.owner]);
    if (job.task.id === 'T1' && job.lease.attempt === 2) {
      assert.ok(job.draft);
      assert.match(job.note, /已修复/u);
      assert.ok(job.base.files.some(f => f.content.includes('FIX-D1')));
    }
    return develop(job);
  };
  io.verify = async job => {
    if (job.base.version !== 'V0') return verify(job);
    const timer = setTimeout(() => ready.reject(new Error('V1 工作分支未能与 V0 验收交叠。')), 3000);
    try { await ready.promise; } finally { clearTimeout(timer); }
    return { ok: false, error: 'invalid stored note', suite: { id: 'V0' }, digest: job.base.digest, issue: { paths: ['src/f0.mjs'] } };
  };
  const { state } = await runStageSchedule({ ...config, io, signal: AbortSignal.timeout(5000) });
  assert.equal(state.status, 'completed');
  const [issue] = state.issues;
  assert.deepEqual(issue.impact.recalled, ['T1']);
  assert.deepEqual(issue.impact.continues, ['T2']);
  assert.equal(issue.assignedTo, 'Bob');
  assert.equal(issue.after.suiteHash, issue.before.suiteHash);
  assert.notEqual(issue.after.digest, issue.before.digest);
  assert.equal(seen.filter(([id]) => id === 'T1').length, 2);
  assert.equal(seen.filter(([id]) => id === 'T2').length, 1);
  assert.equal(state.stages[1].base.commit, issue.after.commit);
  assert.equal(state.stable.version, 'V1');
  assert.deepEqual(state.trees[state.stable.digest].map(f => f.path).sort(), ['src/f0.mjs', 'src/f1.mjs', 'src/f2.mjs']);
  const promoted = state.events.find(e => e.type === 'stage_passed' && e.stageIndex === 0);
  assert.ok(state.events.filter(e => e.type === 'dispatched' && e.taskId === 'T1')[1].sequence > promoted.sequence);
  assert.ok(io.saved.every(s => s.stable || !s.stages[1].candidate));
});

test('unspecified migration risk cannot be accelerated and malformed risk flags do not silently become low risk', () => {
  for (const description of ['数据库迁移', 'schema migration', 'ALTER TABLE records']) {
    const draft = input();
    draft.tasks[1].description = description;
    const { plan } = configuration({ allowMvpOverlap: true }, draft);
    assert.equal(plan.tasks[1].startWhen, 'verified');
    assert.deepEqual(plan.parallelPlan.overlapTaskIds, ['TASK-003']);
  }
  const invalid = input();
  invalid.tasks[1].highRisk = 'false';
  assert.throws(() => configuration({}, invalid), /高风险/u);
});
