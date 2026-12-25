import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  resolveEfficientMeetingPlan,
  resolvePreparationMode,
} from '../lib/agentic/workflow/strategy.mjs';
import { resolvePreparationPolicy } from '../lib/agentic/workflow/repository-profile.mjs';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { meetingNode } from '../lib/agentic/nodes/meeting.mjs';
import { specNode } from '../lib/agentic/nodes/spec.mjs';
import { planningNode } from '../lib/agentic/nodes/planning.mjs';
import { designReviewNode } from '../lib/agentic/nodes/design-review.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { buildPmPlanMessages } from '../lib/agentic/prompts/planning.mjs';
import { needsOverlapReview } from '../lib/agentic/workflow/stage-capacity.mjs';
import { compileStagePlan } from '../lib/agentic/workflow/stage-plan.mjs';
import { createDesktopWorkflows, capReasoningEffort } from '../desktop/cli/workflow.mjs';
import { createNativeReader } from '../desktop/cli/native-coder.mjs';

const P1_COMPLEX_REQUIREMENTS = [
  '做一个多仓库库存调拨、采购退货与财务对账系统。角色包含管理员、仓库员和财务。',
  '1. 支持多仓库与 SKU 管理。所有金额字段必须用整数“分”存储和计算，禁止使用浮点数做金额加减乘除。',
  '2. 采购入库支持分批收货，退货金额尾差必须摊销到最后一笔退货，确保总退货金额与应退总额严格相等。',
  '3. 跨仓调拨采用三态流转：草稿 -> 已出库在途 -> 已签收或已拒收退回，禁止跳步。',
  '4. 并发扣减同一仓库同一 SKU 时必须保证不出现负库存，库存不足返回 409。',
  '5. 财务入账支持红冲：已过账流水禁止修改和物理删除，只能生成反向红字分录；相同 Idempotency-Key 重复提交禁止重复记账。',
  '6. 提供按日期区间与仓库的对账汇总报表，支持导出 CSV 并转义公式注入。',
  '7. 重启服务后，所有库存、在途数量、流水、幂等记录及对账汇总必须保持一致。',
].join('\n');

test('resolvePreparationMode & resolveEfficientMeetingPlan decouple business complexity from requirement ambiguity', () => {
  assert.equal(resolvePreparationMode({ adaptive: true }), 'efficient');
  assert.equal(resolvePreparationMode({ preparationMode: 'efficient' }), 'efficient');
  assert.equal(resolvePreparationMode({ approach: 'deliberate' }), 'deliberate');
  assert.equal(resolvePreparationMode({ workflowVersionId: 'v1' }), 'legacy');
  assert.equal(resolvePreparationMode({}), 'legacy');

  assert.equal(resolveEfficientMeetingPlan(P1_COMPLEX_REQUIREMENTS).mode, 'source');
  assert.equal(resolveEfficientMeetingPlan('做个库存系统，退款和红冲口径待确认？').mode, 'compact_kickoff');
  assert.equal(resolveEfficientMeetingPlan('需求冲突：A 要求物理删除，B 要求禁止删除').mode, 'discussion');
});

test('brownfield resolvePreparationPolicy keeps compact mode even when human approval gate is enabled', () => {
  const graph = {
    nodes: [
      { id: 'meeting', enabled: true, requireHumanApproval: true, kind: 'stage' },
      { id: 'spec', enabled: true, kind: 'stage' },
    ],
  };
  const policy = resolvePreparationPolicy({ requirements: '多模块库存与财务后台管理', graph, run: {} });
  assert.equal(policy.mode, 'compact');
  assert.equal(resolvePreparationPolicy({ requirements: '多模块库存与财务后台管理', graph, run: { workflowVersionId: 'v1' } }).mode, 'deliberate');
  assert.equal(resolvePreparationPolicy({ requirements: '多模块库存与财务后台管理', graph, run: { approach: 'deliberate' } }).mode, 'deliberate');
});

test('efficient greenfield pipeline runs complex P1 pre-coding in exactly 3 LLM calls (0 meeting + 1 spec + 1 planning + 1 design_review)', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'slim-p1-'));
  t.after(() => rm(rootDir, { force: true, recursive: true }));
  const calls = [];
  const llmForRole = () => ({
    async chat({ purpose }) {
      calls.push(purpose);
      const receipt = { purpose, model: 'stub', inputTokens: 1000, outputTokens: 500, usageKnown: true, durationMs: 10 };
      if (purpose === 'design_spec' || purpose === 'design_outline') {
        return {
          content: JSON.stringify({
            title: '多仓库库存调拨与财务对账系统',
            summary: '整数分记账、跨仓调拨、分批退货、红冲幂等与 SQLite 持久化。',
            persistenceRequired: true,
            requirements: [
              { id: 'REQ-001', title: '多仓库与整数分管理', description: '管理员、仓库员、财务管理多仓库与 SKU，金额必须整数分存储，禁止浮点加减乘除。', sourceQuote: '支持多仓库与 SKU 管理。所有金额字段必须用整数“分”存储和计算，禁止使用浮点数做金额加减乘除。' },
              { id: 'REQ-002', title: '分批采购收货与尾差退货', description: '分批收货与退货金额尾差摊销到最后一笔退货。', sourceQuote: '采购入库支持分批收货，退货金额尾差必须摊销到最后一笔退货，确保总退货金额与应退总额严格相等。' },
              { id: 'REQ-003', title: '三态调拨与并发防负库存', description: '草稿->在途->签收/拒收退回，禁止跳步，并发扣减防负库存返回409。', sourceQuote: '跨仓调拨采用三态流转：草稿 -> 已出库在途 -> 已签收或已拒收退回，禁止跳步。并发扣减同一仓库同一 SKU 时必须保证不出现负库存，库存不足返回 409。' },
              { id: 'REQ-004', title: '财务红冲、幂等与CSV对账报表', description: '已过账流水禁止修改删除，红字冲销、Idempotency-Key 防重复记账、按日期与仓库对账汇总及转义公式注入 CSV 导出。', sourceQuote: '财务入账支持红冲：已过账流水禁止修改和物理删除，只能生成反向红字分录；相同 Idempotency-Key 重复提交禁止重复记账。提供按日期区间与仓库的对账汇总报表，支持导出 CSV 并转义公式注入。' },
            ],
            nonFunctionalRequirements: [
              { id: 'NFR-001', category: 'reliability', requirement: '重启持久化一致', metric: '重启后库存/在途/流水/幂等记录一致', testableClause: '重启服务后所有库存、在途数量、流水、幂等记录及对账汇总一致', requiredChannel: 'http' },
            ],
            dataModel: ['warehouses(id, name)', 'stock_balances(warehouse_id, sku_id, qty, in_transit)', 'transfers(id, status)', 'ledger_entries(id, idempotency_key, amount_cents, reversal_of)'],
            apiRoutes: ['POST /api/auth/login', 'POST /api/transfers', 'POST /api/transfers/:id/dispatch', 'POST /api/ledger/post', 'POST /api/ledger/:id/reverse', 'GET /api/reports/reconcile'],
            uiFlows: ['管理员、仓库员和财务登录并操作调拨、退货、红冲与对账报表'],
            edgeCases: ['并发出库返回 409', '已过账流水删除返回 403/409'],
          }),
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'pm_task_plan') {
        return {
          content: JSON.stringify({
            executionMode: 'layered',
            architecture: { overview: 'Node 22 + SQLite 分层库存财务系统', layers: [{ name: '数据层', responsibility: 'SQLite schema 与事务', files: ['src/db.mjs', 'src/ledger.mjs'] }], dataFlow: 'REST -> SQLite', persistence: 'node:sqlite', verificationStrategy: 'HTTP + Edge' },
            tasks: [
              { id: 'TASK-001', title: '数据库与权限骨架', description: '建表与多角色认证', taskRole: 'foundation', phase: '基础层', owner: '后端01', dependsOn: [], requirementIds: ['REQ-001', 'REQ-002'], acceptance: ['单测通过'], writePaths: ['src/db.mjs', 'src/auth.mjs', 'tests/base.test.mjs'], sharedEntities: ['stock_balances'], inputs: [], outputs: ['src/db.mjs'] },
              { id: 'TASK-002', title: '调拨红冲与前端接入', description: '实现调拨状态机、红冲幂等、CSV导出与前端界面', taskRole: 'integration', phase: '集成层', owner: '后端01', dependsOn: ['TASK-001'], requirementIds: ['REQ-003', 'REQ-004'], acceptance: ['全部接口与重启检查通过'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/app.test.mjs'], sharedEntities: ['stock_balances', 'ledger_entries'], inputs: ['src/db.mjs'], outputs: ['src/app.mjs'] },
            ],
          }),
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'design_review_gate') {
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '设计检查通过',
            checklist: [],
            blockingFindings: [],
            testPlan: {
              testStrategy: { unit: 'node --test', api: 'HTTP+SQLite', e2e: 'Edge' },
              testMatrix: [
                { id: 'TM-001', reqId: 'REQ-001', dimension: '正负边界', scenario: '整数分记账', inputType: 'positive', viewport: 'api', expectedResult: '精确分值' },
                { id: 'TM-002', reqId: 'REQ-001', dimension: '负向', scenario: '浮点/非法金额拒绝', inputType: 'negative', viewport: 'api', expectedResult: '400' },
                { id: 'TM-003', reqId: 'REQ-001', dimension: '边界', scenario: '0分边界校验', inputType: 'boundary', viewport: 'api', expectedResult: '400' },
                { id: 'TM-004', reqId: 'REQ-002', dimension: '正向', scenario: '分批收货与尾差退货', inputType: 'positive', viewport: 'api', expectedResult: '合计相等' },
                { id: 'TM-005', reqId: 'REQ-002', dimension: '负向', scenario: '超量退货拒绝', inputType: 'negative', viewport: 'api', expectedResult: '409' },
                { id: 'TM-006', reqId: 'REQ-002', dimension: '边界', scenario: '100分分3次退尽尾差归末笔', inputType: 'boundary', viewport: 'api', expectedResult: '33+33+34=100' },
                { id: 'TM-007', reqId: 'REQ-003', dimension: '正向', scenario: '三态调拨流转', inputType: 'positive', viewport: 'api', expectedResult: '状态与在途准确' },
                { id: 'TM-008', reqId: 'REQ-003', dimension: '负向', scenario: '跳步与并发超卖返回409', inputType: 'negative', viewport: 'api', expectedResult: '409' },
                { id: 'TM-009', reqId: 'REQ-003', dimension: '边界', scenario: '库存为1并发10单仅1成功', inputType: 'boundary', viewport: 'api', expectedResult: '剩余0无负库存' },
                { id: 'TM-010', reqId: 'REQ-004', dimension: '正向', scenario: '红冲、幂等与CSV导出', inputType: 'positive', viewport: 'api', expectedResult: '公式转义且幂等' },
                { id: 'TM-011', reqId: 'REQ-004', dimension: '负向', scenario: '禁止删改已过账流水', inputType: 'security', viewport: 'api', expectedResult: '403/409' },
                { id: 'TM-012', reqId: 'REQ-004', dimension: '边界', scenario: '二次红冲被拒绝', inputType: 'boundary', viewport: 'api', expectedResult: '409' },
                { id: 'TM-013', reqId: 'NFR-001', dimension: '持久化', scenario: '重启服务后库存与账目一致', inputType: 'persistence', viewport: 'api', expectedResult: '重启前后一致' },
              ],
              exitCriteria: [{ key: 'p0_verified', criterion: '全部 P0 验证通过' }],
            },
            risks: [],
          }),
          finishReason: 'stop',
          receipt,
        };
      }
      throw new Error(`Unexpected extra pre-coding call: ${purpose}`);
    },
  });

  const ctx = await createDeliveryContext({
    requirements: P1_COMPLEX_REQUIREMENTS,
    rootDir,
    workflowTemplate: 'standard',
    preparationMode: 'efficient',
    requirePrdApproval: false,
    llmForRole,
  });
  t.after(() => cleanupDeliveryContext(ctx));

  await meetingNode.run(ctx);
  assert.equal(ctx.meetingResult.mode, 'source');
  assert.equal(calls.length, 0);

  await specNode.run(ctx);
  await planningNode.run(ctx);
  await designReviewNode.run(ctx);

  assert.deepEqual(calls, ['design_spec', 'pm_task_plan', 'design_review_gate']);
  assert.equal(ctx.preCodingCalls, 3);
  assert.equal(ctx.designReview.verdict, 'pass');
});

test('efficient ambiguous requirement uses 1-call compact_kickoff and revision stays 1-call compact_kickoff', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'slim-kickoff-'));
  t.after(() => rm(rootDir, { force: true, recursive: true }));
  const calls = [];
  const llmForRole = () => ({
    async chat({ purpose }) {
      calls.push(purpose);
      return {
        content: JSON.stringify({
          projectTitle: '库存系统',
          executiveSummary: '整理待确认规则',
          roles: ['管理员'],
          inScope: [{ id: 'PRD-001', title: '库存管理', priority: 'P0', requirement: '做个库存系统，退款规则待确认？', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
          decisions: [{ topic: '退款口径', resolution: '暂按整数分红冲', rationale: '待确认' }],
          acceptanceCriteria: [{ id: 'AC-001', given: '空库', when: '入库', then: '成功' }],
          outOfScope: [],
        }),
        finishReason: 'stop',
        receipt: { purpose, model: 'stub', inputTokens: 300, outputTokens: 200, usageKnown: true },
      };
    },
  });
  const ctx = await createDeliveryContext({
    requirements: '做个库存系统，退款规则待确认？',
    rootDir,
    workflowTemplate: 'standard',
    preparationMode: 'efficient',
    requirePrdApproval: true,
    llmForRole,
  });
  t.after(() => cleanupDeliveryContext(ctx));

  await meetingNode.run(ctx);
  assert.deepEqual(calls, ['meeting_compact_kickoff']);
  assert.equal(ctx.meetingResult.mode, 'compact_kickoff');
  assert.equal(ctx.terminalResult?.status, 'awaiting_prd_approval');

  const revCtx = await createDeliveryContext({
    requirements: '做个库存系统，退款规则待确认？',
    rootDir,
    workflowTemplate: 'standard',
    preparationMode: 'efficient',
    requirePrdApproval: true,
    resumeFrom: { mode: 'revise_meeting', round: 2, revisionFeedback: '退款改为仅允许红冲', previousPrd: ctx.meetingResult.prd },
    llmForRole,
  });
  t.after(() => cleanupDeliveryContext(revCtx));

  await meetingNode.run(revCtx);
  assert.deepEqual(calls, ['meeting_compact_kickoff', 'meeting_compact_kickoff']);
});

test('spec coverage gap uses compact incremental patch without rewriting existing requirements', async () => {
  const purposes = [];
  const ctx = {
    template: 'standard',
    preparationMode: 'efficient',
    effectiveRequirements: '系统必须管理仓库库存。\n必须导出 CSV 对账报表并转义公式注入。',
    reqHash: 'h1',
    runDesignReview: true,
    nodeEnabled: () => true,
    needsHumanGate: () => false,
    onProgress() {},
    tracer: {
      startNode() {}, log() {}, recordPrompt() {}, finishNode() {},
      snapshot: () => ({}), listArtifacts: () => [], registerArtifact: () => ({ sha256: 'x' }),
    },
    guardedLlm: () => ({
      async chat({ purpose }) {
        purposes.push(purpose);
        if (purpose === 'design_spec') {
          return {
            content: JSON.stringify({
              title: '库存',
              summary: '库存管理',
              persistenceRequired: true,
              requirements: [{ id: 'REQ-001', title: '库存管理', description: '系统必须管理仓库库存。', sourceQuote: '系统必须管理仓库库存。' }],
              dataModel: ['items(id)'],
              apiRoutes: ['GET /api/items'],
              uiFlows: ['查看库存'],
            }),
            finishReason: 'stop',
            receipt: { purpose, model: 'stub', inputTokens: 400, outputTokens: 200, usageKnown: true },
          };
        }
        return {
          content: JSON.stringify({
            additions: [{ title: 'CSV 报表导出', description: '必须导出 CSV 对账报表并转义公式注入。', sourceQuote: '必须导出 CSV 对账报表并转义公式注入。' }],
            apiRoutes: ['GET /api/reports/csv'],
          }),
          finishReason: 'stop',
          receipt: { purpose, model: 'stub', inputTokens: 200, outputTokens: 100, usageKnown: true },
        };
      },
    }),
  };

  await specNode.run(ctx);
  assert.deepEqual(purposes, ['design_spec', 'design_spec_coverage_patch']);
  assert.equal(ctx.specResult.spec.requirements.length, 2);
  assert.equal(ctx.specResult.spec.requirements[0].id, 'REQ-001');
  assert.equal(ctx.specResult.spec.requirements[1].id, 'REQ-002');
  assert.ok(ctx.specResult.spec.apiRoutes.includes('GET /api/reports/csv'));
  assert.equal(ctx.requirementCoverage.uncoveredCount, 0);
});

test('pre-coding call budget stops runaway efficient pre-coding loops', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'slim-budget-'));
  t.after(() => rm(rootDir, { force: true, recursive: true }));
  const ctx = await createDeliveryContext({
    requirements: '简单系统',
    rootDir,
    preparationMode: 'efficient',
    budget: { maxPreCodingCalls: 2, preCodingWarnCalls: 1 },
    llmForRole: () => ({
      async chat({ purpose }) {
        return { content: '{}', receipt: { purpose, model: 'stub', inputTokens: 10, outputTokens: 10, usageKnown: true } };
      },
    }),
  });
  t.after(() => cleanupDeliveryContext(ctx));

  const llm = ctx.guardedLlm('spec');
  await llm.chat({ purpose: 'design_spec', messages: [{ role: 'user', content: 'a' }] });
  await llm.chat({ purpose: 'pm_task_plan', messages: [{ role: 'user', content: 'b' }] });
  await assert.rejects(
    llm.chat({ purpose: 'design_review_gate', messages: [{ role: 'user', content: 'c' }] }),
    { code: 'pre_coding_budget_exceeded' },
  );
});

test('desktop workflow caps pre-coding reasoning effort while preserving coding/review high effort and explicit overrides', async () => {
  assert.equal(capReasoningEffort('xhigh', 'low', ['low', 'medium', 'high', 'xhigh']), 'low');
  assert.equal(capReasoningEffort('high', 'medium', ['low', 'medium', 'high']), 'medium');
  assert.equal(capReasoningEffort('low', 'medium', ['low', 'medium', 'high']), 'low');

  const seenEfforts = [];
  const registry = {
    view: () => [{
      id: 'codex-local',
      configured: true,
      role: 'codex',
      defaultModel: 'gpt-5.4',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      models: [{ id: 'gpt-5.4', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] }],
    }],
    resolve: (_id, { model, reasoningEffort }) => ({
      baseUrl: 'http://127.0.0.1:1/v1',
      model,
      reasoningEffort,
      apiKey: 'stub',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        seenEfforts.push(body.reasoning_effort ?? null);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
        };
      },
    }),
    requireLaunch: () => ({ key: 'codex', command: 'codex' }),
  };
  const settings = { view: () => ({ roles: {} }), resolveProvider: () => { throw new Error('unused'); } };
  const workflows = createDesktopWorkflows(registry, settings, null);
  const run = { projectId: 'p1', id: 'r1' };

  const globalHigh = workflows.select({ targetId: 'codex-local', model: 'gpt-5.4', reasoningEffort: 'xhigh', executor: 'managed' });
  assert.equal(workflows.resolve('spec', globalHigh, run, { nodeId: 'meeting' }).reasoningEffort, 'low');
  assert.equal(workflows.resolve('spec', globalHigh, run, { nodeId: 'spec' }).reasoningEffort, 'medium');
  assert.equal(workflows.resolve('engineering', globalHigh, run, { nodeId: 'planning' }).reasoningEffort, 'medium');
  assert.equal(workflows.resolve('review', globalHigh, run, { nodeId: 'design_review' }).reasoningEffort, 'medium');
  assert.equal(workflows.resolve('coding', globalHigh, run, { nodeId: 'coding' }).reasoningEffort, 'xhigh');
  assert.equal(workflows.resolve('review', globalHigh, run, { nodeId: 'review' }).reasoningEffort, 'xhigh');

  const explicitSpec = workflows.select({
    targetId: 'codex-local', model: 'gpt-5.4', reasoningEffort: 'xhigh', executor: 'managed',
    overrides: { spec: { targetId: 'codex-local', model: 'gpt-5.4', reasoningEffort: 'xhigh', executor: 'managed' } },
  });
  assert.equal(workflows.resolve('spec', explicitSpec, run, { nodeId: 'spec' }).reasoningEffort, 'xhigh');
});

test('createNativeReader sums token usage and records formatRetries across hidden JSON repair retries', async () => {
  let attempt = 0;
  const reader = createNativeReader({
    launch: { key: 'codex', command: 'codex' },
    model: 'gpt-5.4',
    reasoningEffort: 'medium',
    run: { projectId: 'p1', id: 'r1' },
    role: 'spec',
    scope: { nodeId: 'spec', files: [] },
    execute: async () => {
      attempt += 1;
      if (attempt === 1) {
        return { text: 'not valid json', usage: { inputTokens: 1200, outputTokens: 200, cachedInputTokens: 300 }, modelRequests: 1, peakContextTokens: 1200 };
      }
      return { text: '{"ok":true}', usage: { inputTokens: 1500, outputTokens: 300, cachedInputTokens: 500 }, modelRequests: 1, peakContextTokens: 1500 };
    },
  });

  const res = await reader.chat({
    purpose: 'design_spec',
    jsonMode: true,
    messages: [{ role: 'user', content: 'spec please' }],
  });
  assert.equal(attempt, 2);
  assert.equal(res.receipt.inputTokens, 2700);
  assert.equal(res.receipt.outputTokens, 500);
  assert.equal(res.receipt.cachedInputTokens, 800);
  assert.equal(res.receipt.modelRequests, 2);
  assert.equal(res.receipt.formatRetries, 1);
  assert.equal(res.receipt.transportAttempts, 2);
});

test('design review prompt eliminates 24-40 vs 3*REQ+NFR conflict and P2 trims non-game/overlap bloat', () => {
  const reqs = Array.from({ length: 20 }, (_, i) => ({
    id: `REQ-${String(i + 1).padStart(3, '0')}`,
    title: `规则 ${i + 1}`,
    description: `业务规则 ${i + 1}`,
    sourceQuote: `原始业务规则条款 ${i + 1}`,
  }));
  const nfrs = Array.from({ length: 5 }, (_, i) => ({
    id: `NFR-${String(i + 1).padStart(3, '0')}`,
    category: 'reliability',
    requirement: `可靠性 ${i + 1}`,
    testableClause: `重启一致 ${i + 1}`,
  }));
  const spec = { title: '库存账务系统', persistenceRequired: true, requirements: reqs, nonFunctionalRequirements: nfrs, dataModel: ['t'], apiRoutes: ['GET /api/a'], uiFlows: ['查看'] };
  const drMsgs = buildDesignReviewMessages({
    requirements: P1_COMPLEX_REQUIREMENTS,
    spec,
    preparationMode: 'efficient',
    taskPlan: { source: 'supervised-stages', tasks: [{ id: 'TASK-001', title: 'T', description: 'D', phase: 'V0', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'], estimate: { metrics: { changedLoc: { mostLikely: 100 } } } }] },
  });
  assert.match(drMsgs[0].content, /proportional to scope \(65-82 rows\)/u);
  assert.doesNotMatch(drMsgs[1].content, /changedLoc/u);

  const specMsgs = buildSpecMessages({ requirements: P1_COMPLEX_REQUIREMENTS });
  assert.doesNotMatch(specMsgs[0].content, /For 3D playable apps\/games/u);

  const planMsgs = buildPmPlanMessages({ requirements: P1_COMPLEX_REQUIREMENTS, spec, preparationMode: 'efficient' });
  assert.doesNotMatch(planMsgs[0].content, /For 3D playable apps\/games/u);
  assert.doesNotMatch(planMsgs[0].content, /delphi\.seats/u);

  assert.equal(
    needsOverlapReview(
      { tasks: [{}, {}, {}], parallelPlan: { overlapTaskIds: [] } },
      { policy: { enabled: true, startWhen: 'quick', failFast: false, stages: [] }, spec, preparationMode: 'efficient' },
    ),
    false,
  );

  const stagePlan = compileStagePlan({
    policy: { enabled: true, maxDevelopers: 2, startWhen: 'quick', stages: [], failFast: false },
    spec: { title: '库存', requirements: [{ id: 'REQ-001', title: '基础', description: '库存' }] },
    parsed: {
      stages: [{ goal: 'V0', contract: 'GET /api/items' }],
      tasks: [{
        id: 'TASK-001', stageIndex: 0, title: '核心闭环', description: '含共享测试辅助模块', owner: '开发01',
        requirementIds: ['REQ-001'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/helpers.mjs', 'tests/app.test.mjs'],
        acceptance: ['单测通过'],
      }],
    },
  });
  assert.ok(stagePlan.tasks[0].writePaths.includes('tests/helpers.mjs'));
});
