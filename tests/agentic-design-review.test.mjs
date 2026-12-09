import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  normalizeDesignReviewOutput,
  renderDesignReviewMarkdown,
  renderRiskRegisterMarkdown,
  renderTestPlanMarkdown,
} from '../lib/agentic/design-review.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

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
        testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge 1280/390' },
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

test('design_review verdict=revise triggers bounded 1-round planning revision and injects testMatrix into acceptance prompt', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-dr-revise-'));
  let pmCalls = 0;
  let verificationUserPrompt = '';

  const httpScript = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("root returns 200", async () => {',
    '  const r = await requestJson("/");',
    '  assert.equal(r.status, 200);',
    '});',
  ].join('\n');
  const browserScript = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { openPage } from "./harness.mjs";',
    'test("desktop and mobile render", async () => {',
    '  assert.ok(await openPage({ viewport: "desktop" }));',
    '  assert.ok(await openPage({ viewport: "mobile" }));',
    '});',
  ].join('\n');

  const llmForRole = role => ({
    async chat({ purpose, messages }) {
      const receipt = { role, purpose, model: 'mock-dr', finishReason: 'stop', inputTokens: 50, outputTokens: 30, usageKnown: true, durationMs: 3, error: null };
      if (role === 'spec') {
        return {
          content: JSON.stringify({
            title: 'Shift-Left Demo',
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
        return {
          content: JSON.stringify({
            verdict: 'revise',
            summary: '需细化首页异常兜底任务边界。',
            checklist: [{ id: 'DR-01', item: '任务拆分完整性', status: 'fail', evidence: '缺少测试任务说明' }],
            blockingFindings: [{ id: 'DRF-01', title: '补充测试任务边界', detail: '请为 TASK-002 明确测试覆盖范围', target: 'TASK-002' }],
            testPlan: {
              testStrategy: { unit: 'node --test', api: 'GET / 200', e2e: 'Edge 1280/390' },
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
      if (role === 'coding') {
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>OK</main>" }; }, close(){} }; }';
        return {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: { path: 'src/app.mjs', content: appSource }, argumentsText: '{}', parseError: null },
            { id: 'c2', name: 'finish', arguments: { summary: 'Done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', appSource, 1) }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') {
        verificationUserPrompt = messages[1]?.content || '';
        return {
          content: JSON.stringify({ coverageSummary: 'root', httpTestCode: httpScript, browserTestCode: browserScript }),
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
      llmForRole,
      rootDir,
      useSandbox: false,
      startRuntime: createLocalSqliteRuntime(),
      runBrowser: false,
      coldStartCheck: false,
      verifyArchive: false,
    });
    assert.equal(result.status, 'completed', `Unexpected error: ${result.error}`);
    assert.equal(pmCalls, 2, 'PM planning should run once initially + at most 1 bounded revision');
    assert.equal(result.designReview.revisedBeforeCoding, true);
    assert.match(verificationUserPrompt, /TM-SHIFT-001/u, 'Acceptance test prompt must include shift-left testMatrix');
    assert.ok(result.artifacts.some(a => a.name === 'design-review-report.md'));
    assert.ok(result.artifacts.some(a => a.name === 'test-plan.md'));
    assert.ok(result.artifacts.some(a => a.name === 'risk-register.md'));
    assert.ok(result.nodeTraces.design_review.logs.some(l => l.category === 'shift_left_revise'));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
