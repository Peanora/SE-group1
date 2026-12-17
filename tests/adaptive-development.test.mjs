import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessScopeProfile, formatScopeGuidance } from '../lib/agentic/spec/scope-profile.mjs';
import { buildPmPlanSystemPrompt } from '../lib/agentic/prompts/planning.mjs';
import { captureStageSnapshot, createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { meetingNode } from '../lib/agentic/nodes/meeting.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const decide = async options => (await import('../lib/agentic/workflow/strategy.mjs')).chooseStrategy(options);
const requirements = '管理员在一个工作台维护日程。无需登录，不得擅自增加登录、审批。要求 SQLite 持久化，避免并发冲突。';
const prd = { inScope: Array.from({ length: 9 }, () => ({})) };
const spec = { requirements: [{ id: 'REQ-001', title: 'schedule', description: '维护日程' }], persistenceRequired: true,
  apiRoutes: ['GET /api/calendar', 'POST /api/calendar'], dataModel: ['record'], uiFlows: [] };

test('a single operator and explicit exclusions do not imply auth or approvals. Generated length is not independent business complexity', () => {
  const verbose = requirements + '登记内容必须保持完整。'.repeat(45);
  const result = assessScopeProfile({ requirements: verbose, prd, spec });
  assert.equal(result.signals.hasAuthOrRoles, false);
  assert.equal(result.signals.hasComplexWorkflow, true);
  assert.equal(result.tier, 'medium');
  assert.equal(assessScopeProfile({ requirements: '无需登录，不得擅自增加登录、审批。' }).tier, 'light');
  assert.ok(assessScopeProfile({ requirements: '访客无需登录，但管理员需要登录并审批。' }).signals.hasAuthOrRoles);
  assert.equal(assessScopeProfile({ requirements: '管理员审核账户，要求审批' }).tier, 'medium');
});

test('a coherent plan has no six-layer mandate. Complex guidance cannot silently report medium', () => {
  const mid = assessScopeProfile({ requirements });
  assert.doesNotMatch(buildPmPlanSystemPrompt(mid), /Double-diamond topology/);
  const large = assessScopeProfile({ requirements: '服务涵盖多模块、权限隔离、审批工作流和库存。' + '详细描述。'.repeat(80), prd, spec });
  assert.equal(large.tier, 'complex');
  for (const stage of ['meeting', 'planning', 'design_review', 'e2e', 'spec']) assert.match(formatScopeGuidance(large, stage), /COMPLEX/);
});

test('only a confirmed linked greenfield plan may take the adaptive path. Keep explicit versions, templates, repo and approval', async () => {
  const input = { requirements, adaptive: true, template: 'standard' };
  const decision = await decide(input);
  assert.equal(decision.mode, 'modular');
  assert.equal(decision.intake, 'source');
  assert.equal((await decide({ ...input, requirements: '计算器。' })).mode, 'direct');
  for (const override of [{ adaptive: false }, { workflowGraph: { nodes: [] } }, { versionId:'locked' },
    { template: 'fast' }, { repository: true }, { customStack: true }, { approach: 'deliberate' }]) {
    assert.equal((await decide({ ...input, ...override })).mode, 'configured');
  }
  for (const critical of ['新建多租户系统，涉及权限隔离', '审批规则待确认', '涉及退款', '第三方支付']) {
    assert.equal((await decide({ ...input, requirements: critical, approach: 'direct' })).mode, 'deliberate');
  }
  assert.equal((await decide({ ...input, approach: 'direct' })).mode, 'modular');
});

test('small approved scopes share the spec, cover every requirement, avoid fabricated estimates, and keep integration tests', async () => {
  const { buildAdaptivePlan } = await import('../lib/agentic/planning.mjs');
  const medium = buildAdaptivePlan(spec, await decide({ requirements, adaptive: true }));
  const light = buildAdaptivePlan(spec, await decide({ requirements: '计算器', adaptive: true }));
  for (const plan of [medium, light]) {
    assert.ok(plan.structure.ok);
    assert.ok(plan.tasks.every(t => t.requirementIds.includes('REQ-001')));
    assert.ok(plan.tasks.flatMap(t => t.writePaths).includes('tests/app.test.mjs'));
    assert.ok(!plan.delphi?.seats?.length);
  }
  assert.equal(medium.tasks.length, 3);
  assert.equal(light.tasks.length, 1);
  assert.equal(light.executionMode, 'single_dev');
});

test('adaptive intake retains original human approval and source even without role calls', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'adaptive-source-'));
  const ctx = await createDeliveryContext({ requirements, rootDir, workflowTemplate: 'standard',
    adaptive: true, requirePrdApproval: true, llmForRole: () => { throw Error('unexpected seat cost'); } });
  t.after(async () => { await cleanupDeliveryContext(ctx); await rm(rootDir, { force: true, recursive: true }); });
  await meetingNode.run(ctx);
  assert.equal(ctx.terminalResult?.status, 'awaiting_prd_approval');
  assert.equal(ctx.meetingResult.mode, 'source');
  assert.equal(ctx.meetingResult.seatOutputs.length, 0);
  assert.ok(ctx.meetingResult.prdHash);
  assert.equal(ctx.runDesignReview, true);
});

test('modular assignments cover evidence, true dependencies and layout without granting a protected or arbitrary path', async () => {
  const { buildAdaptivePlan } = await import('../lib/agentic/planning.mjs');
  const source = '提供验证记录。不得修改 src/server.js。';
  const expanded = { ...spec, dataModel: ['按功能模块拆分，后端负责持久化'] };
  const plan = buildAdaptivePlan(expanded, { mode: 'modular' }, source);
  assert.equal(plan.structure.ok, true);
  const paths = plan.tasks.flatMap(t => t.writePaths);
  for (const p of ['docs/verification.md', 'public/api.js', 'src/domain.mjs']) assert.ok(paths.includes(p), p);
  assert.ok(!paths.includes('src/server.js'));
  assert.ok(plan.tasks.every(task => task.writePaths.length <= 3));
  const extra = buildAdaptivePlan(expanded, { mode: 'modular' }, '新增 src/export.mjs 文件');
  assert.equal(extra.structure.ok, false);
  assert.deepEqual(extra.structure.unmapped, ['src/export.mjs']);
  const lookup = '登记记录并支持 GET /api/list?status=pending';
  assert.equal((await decide({ requirements: lookup, adaptive: true })).intake, 'source');
  assert.equal((await decide({ requirements: '将表单改成多人录入并处理写冲突', adaptive: true })).intake, 'focused_roundtable');
});

test('disabled seat calls prevent second-round costs even on divergent embedded estimates', async () => {
  const { runWidebandDelphi } = await import('../lib/agentic/planning.mjs');
  const calls = [];
  const providedSeats = [1, 5, 20].map((n, index) => ({
    seat: 'estimator-' + (index + 1),
    estimates: [{ taskId: 'TASK-001', metrics: Object.fromEntries(['modelCalls', 'codingRounds', 'changedLoc']
      .map(key => [key, { optimistic: n, mostLikely: n, pessimistic: n }])) }],
  }));
  const result = await runWidebandDelphi({
    tasks: [{ id: 'TASK-001', title: 'A' }], providedSeats, allowSeatCalls: false,
    llm: { async chat({ purpose }) { calls.push(purpose); throw Error('unexpected cost'); } },
  });
  assert.deepEqual(calls, []);
  assert.equal(result.summary.llmCalls, 0);
  assert.deepEqual(result.summary.skippedSecondRoundTaskIds, ['TASK-001']);
  assert.deepEqual(result.summary.secondRoundTaskIds, []);
  assert.equal(result.tasks[0].final.sourceRound, 1);
});

test('planning and developer tools agree on verification documents and protected paths', async () => {
  const { sanitizePlannedFilePath } = await import('../lib/agentic/planning.mjs');
  const prompt = buildPmPlanSystemPrompt(assessScopeProfile({ requirements }));
  assert.match(prompt.split('\n').find(line => line.includes('valid writable workspace path')), /docs\//u);
  assert.equal(sanitizePlannedFilePath('docs/verification.md'), 'docs/verification.md');
  assert.equal(sanitizePlannedFilePath('src/server.js'), null);
});

test('a paused adaptive run retains the reviewed decision only while its original plan and source are current', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'adaptive-resume-'));
  t.after(async () => rm(rootDir, { force: true, recursive: true }));
  const make = async (snapshot, override) => {
    const ctx = await createDeliveryContext({ requirements, rootDir, workflowTemplate: 'standard', adaptive: true,
      ...(snapshot ? { resumeFrom: { mode: 'resume_greenfield_gate', greenfieldSnapshot: snapshot } } : {}), ...override });
    await cleanupDeliveryContext(ctx);
    return ctx;
  };
  const current = await make();
  current.taskPlan = { planRevision: 'plan-2' };
  current.strategy = { ...current.strategy, mode: 'deliberate', reason: '经设计评审重排任务' };
  const saved = structuredClone(captureStageSnapshot(current));
  const resumed = await make(saved);
  assert.deepEqual(resumed.strategy, current.strategy);
  assert.equal((await make({ ...saved, taskPlan: undefined })).strategy.mode, 'modular');
  assert.equal((await make({ ...saved, intakeHash: 'stale' })).strategy.mode, 'modular');
  assert.equal((await make(saved, { adaptive: false })).strategy.mode, 'configured');
  assert.equal((await make(saved, { workflowVersionId: 'locked' })).strategy.mode, 'configured');
});
