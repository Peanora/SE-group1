import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  appendNfrRowsToRtm,
  normalizeDesignReviewOutput,
  renderDesignReviewMarkdown,
  renderRiskRegisterMarkdown,
  renderTestPlanMarkdown,
  runDesignReviewGate,
} from '../lib/agentic/design-review.mjs';
import { buildDesignReviewMessages } from '../lib/agentic/prompts/design-review.mjs';
import { buildRtmMatrix } from '../lib/agentic/reports.mjs';
import { advanceRiskRegister } from '../lib/agentic/risk.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';
import { writeCodingFile, writeHomeTest } from './helpers/coding-fixtures.mjs';
import { buildMockMeetingReply } from './helpers/meeting-fixtures.mjs';

function createLocalSqliteRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const app = await mod.createApp({ databasePath: path.join(tmpDir, 'app.sqlite') });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

test('normalizeDesignReviewOutput clamps out-of-range P/I, computes RE = P * I, and sorts risks descending', () => {
  const dr = normalizeDesignReviewOutput(
    {
      verdict: 'pass',
      summary: '设计评审通过',
      risks: [
        { id: 'RSK-001', category: 'schedule', description: '低暴露风险', probability: 0.2, impact: 2, mitigation: 'm1', monitoring: 'mon1', contingency: 'c1' },
        { id: 'RSK-002', category: 'security', description: '超界高危风险', probability: 1.8, impact: 9, mitigation: 'm2', monitoring: 'mon2', contingency: 'c2' },
        { id: 'RSK-003', category: 'technical', description: '中危风险', probability: 0.5, impact: 4, mitigation: 'm3', monitoring: 'mon3', contingency: 'c3' },
        { id: 'RSK-004', category: 'performance', description: '负值边界风险', probability: -0.5, impact: 0, mitigation: 'm4', monitoring: 'mon4', contingency: 'c4' },
      ],
      testPlan: {
        testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge 1280' },
        testMatrix: [
          { id: 'TM-001', reqId: 'REQ-001', dimension: '核心创建', scenario: '提交合法记录', inputType: 'positive', viewport: 'api', expectedResult: '201' },
        ],
        exitCriteria: ['P0 100% 通过'],
      },
    },
    { spec: { title: 'Risk Demo', requirements: [{ id: 'REQ-001', title: '创建', description: '创建' }] } },
  );

  assert.deepEqual(dr.risks.map(r => r.id), ['RSK-002', 'RSK-003', 'RSK-001', 'RSK-004']);
  assert.equal(dr.risks[0].probability, 1);
  assert.equal(dr.risks[0].impact, 5);
  assert.equal(dr.risks[0].exposure, 5);
  assert.equal(dr.risks[1].exposure, 2);
  assert.equal(dr.risks[2].exposure, 0.4);
  assert.equal(dr.risks[3].probability, 0);
  assert.equal(dr.risks[3].impact, 1);
  assert.equal(dr.risks[3].exposure, 0);

  assert.match(renderDesignReviewMarkdown(dr, { title: 'Risk Demo' }), /DR-01/u);
  assert.match(renderTestPlanMarkdown(dr.testPlan, { title: 'Risk Demo' }), /TM-001/u);
  assert.match(renderRiskRegisterMarkdown(dr.risks, { title: 'Risk Demo' }), /RE = Probability/u);
});

test('design_review verdict=revise triggers bounded 1-round planning revision and injects testMatrix into acceptance prompt', () => exerciseRevision('approved'));
test('design_review blocks coding when revised plan still has unresolved blockers', () => exerciseRevision('blocked'));
test('design_review invalidates human approval when the plan changes', () => exerciseRevision('human'));

function revisionHttpScript() {
  return [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("[REQ-001][TM-SHIFT-001] root returns 200 HTML", async () => {',
    '  const r = await requestJson("/");',
    '  assert.equal(r.status, 200);',
    '  assert.equal(r.text, "<main>OK</main>");',
    '});',
  ].join('\n');
}

function buildRevisionSpecReply(purpose, receipt) {
  const meeting = buildMockMeetingReply(purpose, {
    projectTitle: 'Shift-Left Demo',
    summary: 'Build a minimal page returning 200 OK.',
    items: [{ id: 'PRD-001', title: 'Render homepage', priority: 'P0', requirement: 'Build a minimal page returning 200 OK.', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
  });
  if (meeting) return { content: JSON.stringify(meeting), toolCalls: [], finishReason: 'stop', receipt };
  return {
    content: JSON.stringify({
      title: 'Shift-Left Demo',
      inScope: [{ id: 'PRD-001', title: 'Render homepage' }],
      summary: 'Verify shift-left design review.',
      persistenceRequired: false,
      features: ['Render homepage'],
      dataModel: [],
      apiRoutes: ['GET /'],
      uiFlows: ['Open homepage'],
      edgeCases: [],
    }),
    toolCalls: [],
    finishReason: 'stop',
    receipt,
  };
}

function buildRevisionGateReply(approved, receipt) {
  return {
    content: JSON.stringify({
      verdict: approved ? 'pass' : 'revise',
      summary: approved ? '复核通过' : '需细化首页异常兜底任务边界。',
      checklist: approved ? [] : [{ id: 'DR-01', item: '任务拆分完整性', status: 'fail', evidence: '缺少测试任务说明' }],
      blockingFindings: approved ? [] : [{ id: 'DRF-01', title: '补充测试任务边界', detail: '请为 TASK-002 明确测试覆盖范围', target: 'TASK-002' }],
      testPlan: {
        testStrategy: { unit: 'node --test', api: 'GET / 200', e2e: 'Edge 1280' },
        testMatrix: [
          { id: 'TM-SHIFT-001', reqId: 'REQ-001', dimension: '首页可用性', scenario: 'GET / 返回 200 HTML', inputType: 'positive', viewport: 'api', expectedResult: 'HTTP 200' },
        ],
        exitCriteria: ['TM-SHIFT-001 必须通过'],
      },
      risks: [
        { id: 'RSK-001', category: 'technical', description: '静态路由错误', probability: 0.4, impact: 3, mitigation: '单测拦截', monitoring: 'CI', contingency: '返工' },
      ],
    }),
    toolCalls: [],
    finishReason: 'stop',
    receipt,
  };
}

async function exerciseRevision(pathway) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-dr-revise-'));
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId: 'test-revision', executionMode: 'greenfield' });
  workflowGraph.nodes.find(n => n.id === 'planning').requireHumanApproval = true;
  let pmCalls = 0, designCalls = 0, codingCalls = 0;
  const verificationPrompts = [];

  const httpScript = revisionHttpScript();
  const llmForRole = role => ({
    async chat({ purpose, messages }) {
      const receipt = { role, purpose, model: 'mock-dr', finishReason: 'stop', inputTokens: 50, outputTokens: 30, usageKnown: true, durationMs: 3, error: null };
      if (role === 'spec') return buildRevisionSpecReply(purpose, receipt);
      if (role === 'engineering') {
        pmCalls += 1;
        return {
          content: JSON.stringify({
            architecture: { overview: `Arch v${pmCalls}`, layers: [{ name: 'App', responsibility: 'HTTP', files: ['src/app.mjs'] }], dataFlow: 'Browser->App', persistence: 'None', verificationStrategy: 'HTTP' },
            tasks: [
              { id: 'TASK-001', title: `首页实现 v${pmCalls}`, description: 'Home', phase: '接口层', owner: '后端', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['200'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-002', title: `验收测试 v${pmCalls}`, description: 'Tests', phase: '验收层', owner: '测试', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], acceptance: ['PASS'], writePaths: ['tests/app.test.mjs'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'review' && purpose === 'design_review_gate') {
        return buildRevisionGateReply(++designCalls > 1 && pathway !== 'blocked', receipt);
      }
      if (role === 'coding') {
        codingCalls++;
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>OK</main>" }; }, close(){} }; }';
        if (purpose.startsWith('coding_layer_1_')) return writeHomeTest(receipt);
        return writeCodingFile(receipt, 'src/app.mjs', appSource);
      }
      if (role === 'verification') {
        verificationPrompts.push(messages[1]?.content || '');
        return {
          content: JSON.stringify({ coverageSummary: 'root', httpTestCode: httpScript }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      return {
        content: JSON.stringify({ verdict: 'pass', summary: 'Passed', checklist: buildValidReviewChecklist(), issues: [] }),
        toolCalls: [],
        finishReason: 'stop',
        receipt,
      };
    },
  });

  try {
    const result = await runAgenticDelivery({
      requirements: 'Build a minimal page returning 200 OK.',
      workflowTemplate: 'standard',
      ...(pathway === 'human' ? {
        approvedGates: ['planning'],
        workflowGraph,
        enableRequirementsMeeting: false,
      } : {}),
      llmForRole,
      rootDir,
      useSandbox: false,
      startRuntime: createLocalSqliteRuntime(),
      runBrowser: false,
      coldStartCheck: false,
      verifyArchive: false,
    });
    assert.equal(pmCalls, 2);
    if (pathway === 'human') {
      assert.equal(result.status, 'awaiting_human');
      assert.equal(result.pendingHumanNodeId, 'planning');
      assert.equal(designCalls, 1);
      assert.equal(codingCalls, 0);
      assert.ok(!result.approvedGates.includes('planning'));
      assert.equal(result.greenfieldSnapshot.designReview, null);
      assert.match(result.greenfieldSnapshot.taskPlan.tasks[0].title, /v2/u);
      return;
    }
    assert.equal(designCalls, 2);
    if (pathway === 'blocked') {
      assert.equal(result.status, 'failed');
      assert.equal(result.phase, 'design_review');
      assert.equal(codingCalls, 0);
      assert.equal(verificationPrompts.length, 0);
      assert.equal(result.nodeTraces.design_review.status, 'failed');
      assert.match(result.error, /阻塞/u);
      return;
    }
    assert.equal(result.status, 'failed');
    assert.equal(result.phase, 'quality_gate');
    assert.equal(result.designReview.verdict, 'pass');
    assert.ok(result.artifacts.some(a => a.versionOf === 'design-review-report.md'));
    assert.equal(result.integrationReport.exitCriteria.e2e_not_skipped, false);
    assert.equal(pmCalls, 2, 'PM planning should run once initially + at most 1 bounded revision');
    assert.equal(result.designReview.revisedBeforeCoding, true);
    assert.match(verificationPrompts[0], /TM-SHIFT-001/u, 'HTTP prompt must include the API test case');
    assert.equal(verificationPrompts.length, 1, 'Disabled browser stage must not generate or review a UI script');
    assert.ok(result.artifacts.some(a => a.name === 'design-review-report.md'));
    assert.ok(result.artifacts.some(a => a.name === 'test-plan.md'));
    assert.ok(result.artifacts.some(a => a.name === 'risk-register.md'));
    assert.ok(result.nodeTraces.design_review.logs.some(l => l.category === 'shift_left_revise'));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

test('design_review treats a contradictory pass with explicit blockers as revise', () => {
  const result = normalizeDesignReviewOutput({ verdict: 'pass', blockingFindings: [{ title: 'Lost updates' }] }, {
    spec: { requirements: [{ id: 'REQ-001' }], uiFlows: ['click'], apiRoutes: ['GET /'] },
    taskPlan: { tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }] },
  });
  assert.equal(result.verdict, 'revise');
});

test('C2/C-4/D5-handoff: DR-02 fails when persistence lacks dataModel, DR-05 uses writePath sanitizer, DR-06 is deferred, risks use 7 categories with no default fallback', () => {
  const dr = normalizeDesignReviewOutput(
    {
      verdict: 'pass',
      checklist: [
        { id: 'DR-02', item: '数据模型', status: 'pass', evidence: '假装通过' },
        { id: 'DR-06', item: '安全合规', status: 'pass', evidence: '设计阶段假装通过' },
      ],
      risks: [],
    },
    {
      spec: {
        title: 'Persistence App',
        persistenceRequired: true,
        dataModel: [],
        apiRoutes: ['POST /api/items'],
        uiFlows: ['桌面端创建条目'],
        requirements: [{ id: 'REQ-001', title: '保存数据', description: '持久化到 SQLite' }],
      },
      taskPlan: {
        tasks: [
          { id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['server.mjs', 'src/app.mjs'] },
        ],
      },
    },
  );

  const byId = new Map(dr.checklist.map(c => [c.id, c]));
  assert.equal(byId.get('DR-02').status, 'fail', 'C-4: persistenceRequired without dataModel must fail DR-02');
  assert.equal(byId.get('DR-04').status, 'pass', 'DR-04 accepts desktop UI flows without a second device');
  assert.equal(byId.get('DR-05').status, 'fail', 'DR-05 must fail when protected server.mjs is in writePaths');
  assert.equal(byId.get('DR-06').status, 'deferred', 'DR-06 must always be deferred to code review');
  assert.equal(dr.risks.length, 0, 'D5 handoff: empty risks must NOT be backfilled with 3 default risks');
  assert.match(renderRiskRegisterMarkdown(dr.risks, { title: 'Persistence App' }), /RE = Probability/u);
  assert.match(renderRiskRegisterMarkdown(dr.risks, { title: 'Persistence App' }), /未识别出风险/u);

  const categorized = normalizeDesignReviewOutput(
    {
      risks: [
        { id: 'RSK-001', category: '过程定义', description: '需求理解偏差导致返工', probability: 0.3, impact: 4 },
        { id: 'RSK-002', category: 'unknown_old_cat', description: '未知分类风险', probability: 0.5, impact: 4 },
        { id: 'RSK-003', category: 'product_size', description: '缺失概率风险' },
      ],
    },
    { spec: { title: 'Risk 7 Cat', requirements: [{ id: 'REQ-001', title: 'R1', description: 'R1' }] } },
  );
  const byRiskId = new Map(categorized.risks.map(r => [r.id, r]));
  assert.equal(byRiskId.get('RSK-001').category, 'process_definition');
  assert.equal(byRiskId.get('RSK-002').category, 'unclassified');
  assert.equal(byRiskId.get('RSK-003').probability, null);
  assert.equal(byRiskId.get('RSK-003').exposure, null);
  assert.match(renderRiskRegisterMarkdown(categorized.risks), /过程定义/u);
  assert.match(renderRiskRegisterMarkdown(categorized.risks), /未分类/u);

  // D-6 end-to-end check: design-review risks feed directly into risk.mjs and escalate after 3 rework rounds
  const reg0 = advanceRiskRegister({ phase: 'planning', risks: categorized.risks, at: '2026-12-10T12:00:00Z' });
  const reg3 = advanceRiskRegister({ previous: reg0, phase: 'rework', reworkRounds: 3, at: '2026-12-10T12:10:00Z' });
  const escalated = reg3.risks.find(r => r.id === 'RSK-001');
  assert.equal(escalated.probability, 0.45);
  assert.equal(escalated.exposure, 1.8);
});

test('C2 parse failure marks design review incomplete; C4/C-6 & C5/C-7 map NFRs into Test Matrix + RTM and render Test Plan Review', async () => {
  const brokenLlm = {
    async chat({ purpose }) {
      return {
        content: 'not valid json {{{',
        receipt: { role: 'review', purpose, model: 'mock', finishReason: 'stop', inputTokens: 10, outputTokens: 5, usageKnown: true, durationMs: 1, error: null },
      };
    },
  };
  const incomplete = await runDesignReviewGate({
    llm: brokenLlm,
    requirements: 'Demo',
    spec: { title: 'Broken DR', requirements: [{ id: 'REQ-001', title: 'R1', description: 'R1' }] },
    taskPlan: { tasks: [] },
  });
  assert.equal(incomplete.incomplete, true);
  assert.equal(incomplete.verdict, 'incomplete');

  const spec = {
    title: 'NFR Trace Demo',
    persistenceRequired: false,
    apiRoutes: ['GET /api/items'],
    uiFlows: ['桌面端与 390px 窄屏浏览列表'],
    requirements: [{ id: 'REQ-001', title: '查看列表', description: '返回全部条目' }],
    nonFunctionalRequirements: [
      { id: 'NFR-001', category: 'performance', requirement: '列表查询响应快', metric: 'P95 < 300ms', testableClause: 'P95 < 300ms' },
      { id: 'NFR-002', category: 'usability', requirement: '移动端适配良好', metric: '390px 宽度下无横向溢出', testableClause: '390px 宽度下无横向溢出' },
    ],
  };
  const dr = normalizeDesignReviewOutput(
    {
      verdict: 'pass',
      testPlan: {
        testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge' },
        testMatrix: [
          { id: 'TM-001', reqId: 'REQ-001', dimension: '正向', scenario: '正常返回列表', inputType: 'positive', viewport: 'api', expectedResult: '200' },
        ],
        exitCriteria: ['P0 通过'],
      },
      risks: [],
    },
    { spec, taskPlan: { tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }] } },
  );

  // C-6: every NFR is present in testMatrix and in RTM
  assert.ok(dr.testPlan.testMatrix.some(row => row.reqId === 'NFR-001' && row.expectedResult.includes('P95 < 300ms')));
  assert.ok(dr.testPlan.testMatrix.some(row => row.reqId === 'NFR-002' && row.expectedResult.includes('390px')));
  const baseRtm = buildRtmMatrix({
    spec,
    tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }],
    candidateFiles: [{ path: 'src/app.mjs' }],
    testPlan: dr.testPlan,
    attempts: [{ http: { passed: 2, failed: 0 }, browser: { passed: 1, failed: 0 } }],
    review: { openBlockingIssues: 0, blockingCodeDefects: [] },
  });
  const fullRtm = appendNfrRowsToRtm(baseRtm, {
    spec,
    testPlan: dr.testPlan,
    attempts: [{ http: { passed: 2, failed: 0 }, browser: { passed: 1, failed: 0 } }],
  });
  assert.ok(fullRtm.rows.some(r => r.reqId === 'NFR-001'));
  assert.ok(fullRtm.rows.some(r => r.reqId === 'NFR-002'));
  assert.match(fullRtm.markdown, /NFR-001/u);
  assert.match(fullRtm.markdown, /NFR-002/u);

  // C5/C-7: Test Plan Review flags missing negative & boundary cases for REQ-001 and renders section in DR report
  assert.equal(dr.testPlanReview.verdict, 'revise');
  assert.deepEqual(dr.testPlanReview.requirementCoverage[0].missingTypes, ['negative', 'boundary']);
  const md = renderDesignReviewMarkdown(dr, spec);
  assert.match(md, /测试计划评审/u);
  assert.match(md, /negative, boundary/u);
});

test('design-review prompt specifies structured exitCriteria with #46 supported gate keys', () => {
  const messages = buildDesignReviewMessages({
    requirements: 'Build a todo app',
    spec: { title: 'Todo', requirements: [{ id: 'REQ-001', title: 'Add', description: 'Add item' }] },
    taskPlan: { tasks: [] },
  });
  const systemPrompt = messages[0]?.content || '';
  for (const key of ['p0_verified', 'unit_passed', 'api_passed', 'e2e_not_skipped', 'no_blocking_review', 'zip_verified']) {
    assert.ok(systemPrompt.includes(key), `prompt should mention gate key ${key}`);
  }
  assert.match(systemPrompt, /"exitCriteria":\s*\[\{\s*"key":/u);
  assert.match(systemPrompt, /"criterion":\s*string/u);
});

test('normalizeDesignReviewOutput preserves structured { key, criterion } exitCriteria and legacy strings, and renders criterion text', () => {
  const dr = normalizeDesignReviewOutput(
    {
      verdict: 'pass',
      testPlan: {
        testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge' },
        testMatrix: [],
        exitCriteria: [
          { key: 'p0_verified', criterion: '所有 P0 核心需求通过验证' },
          { key: ' api_passed ', criterion: ' 接口与持久化测试全部通过 ' },
          '旧版纯文本准出标准',
          { criterion: '缺少键的旧对象标准' },
          '',
        ],
      },
      risks: [],
    },
    { spec: { title: 'Exit Criteria Demo', requirements: [] } },
  );

  assert.deepEqual(dr.testPlan.exitCriteria, [
    { key: 'p0_verified', criterion: '所有 P0 核心需求通过验证' },
    { key: 'api_passed', criterion: '接口与持久化测试全部通过' },
    '旧版纯文本准出标准',
    '缺少键的旧对象标准',
  ]);

  const md = renderTestPlanMarkdown(dr.testPlan, { title: 'Exit Criteria Demo' });
  assert.match(md, /1\. 所有 P0 核心需求通过验证/u);
  assert.match(md, /2\. 接口与持久化测试全部通过/u);
  assert.match(md, /3\. 旧版纯文本准出标准/u);
  assert.match(md, /4\. 缺少键的旧对象标准/u);
  assert.doesNotMatch(md, /\[object Object\]/u);
});
