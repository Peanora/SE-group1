import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessScopeProfile, formatScopeGuidance } from '../lib/agentic/spec/scope-profile.mjs';
import { buildPmPlanSystemPrompt } from '../lib/agentic/prompts/planning.mjs';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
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
