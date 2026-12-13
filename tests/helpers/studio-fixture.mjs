import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildValidReviewChecklist } from './b-review-fixtures.mjs';
import { writeCodingFile, writeHomeTest } from './coding-fixtures.mjs';
import { buildMockMeetingReply } from './meeting-fixtures.mjs';

export function createLocalSqliteRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'app.sqlite');
    const app = await mod.createApp({ databasePath: dbPath });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key.toLowerCase()] = value;
      }
      const out = await app.handle({ method: req.method, path: req.url, headers, body });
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

export function createMockLlmForRole() {
  const httpScript = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("[REQ-001] [TM-001] homepage returns 200", async () => {',
    '  const r = await requestJson("/");',
    '  assert.equal(r.status, 200);',
    '});',
    'test("[REQ-002] [TM-002] homepage renders the Demo status", async () => {',
    '  const r = await requestJson("/");',
    '  assert.equal(r.status, 200);',
    '  assert.match(r.text, /<main>Demo<\\/main>/);',
    '});',
  ].join('\n');

  return role => ({
    async chat({ purpose, messages }) {
      const receipt = { role, purpose, model: 'mock-wb', finishReason: 'stop', inputTokens: 80, outputTokens: 40, usageKnown: true, durationMs: 5, error: null };
      if (role === 'spec') {
        const userText = (messages || []).filter(m => m.role === 'user').map(m => m.content).join('\n');
        const srcLine = /\[SRC-01\]\s*([^\n]+)/u.exec(userText)?.[1]?.trim() || 'Show a Demo minimal hello home page.';
        const meeting = buildMockMeetingReply(purpose, {
          projectTitle: 'Demo',
          summary: srcLine,
          items: [{ id: 'PRD-001', title: 'Demo home page', priority: 'P0', requirement: srcLine, sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
        });
        if (meeting) return { content: JSON.stringify(meeting), toolCalls: [], finishReason: 'stop', receipt };
        return {
          content: JSON.stringify({
            title: 'Demo', summary: 'Demo app', persistenceRequired: false,
            requirements: [
              { id: 'REQ-001', prdId: 'PRD-001', title: 'Home page', description: 'Show a Demo home page.', priority: 'P0' },
              { id: 'REQ-002', prdId: 'PRD-001', title: 'Health API', description: 'Expose Demo status.', priority: 'P1' },
            ],
            dataModel: [], apiRoutes: ['GET /'], uiFlows: ['Open'], edgeCases: [],
          }),
          toolCalls: [], finishReason: 'stop', receipt,
        };
      }
      if (role === 'engineering') {
        return {
          content: JSON.stringify({
            architecture: { overview: 'Demo modular web app', layers: [{ name: '应用层', responsibility: 'HTTP & UI', files: ['src/app.mjs'] }], dataFlow: 'Browser -> App', persistence: 'Stateless', verificationStrategy: 'HTTP + Edge' },
            tasks: [
              { id: 'TASK-001', title: '基础页面路由', description: 'Implement homepage', phase: '接口层', owner: '后端工程师', dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['首页返回 200'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-002', title: '状态展示组件', description: 'Render main content', phase: '前端层', owner: '前端工程师', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'], acceptance: ['页面无报错'], writePaths: ['src/app.mjs'] },
              { id: 'TASK-003', title: '集成验收检查', description: 'Verify homepage & UI', phase: '集成层', owner: '测试工程师', dependsOn: ['TASK-002'], requirementIds: ['REQ-001', 'REQ-002'], acceptance: ['通过独立验收'], writePaths: ['tests/app.test.mjs'] },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') {
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>Demo</main>" }; }, close(){} }; }';
        if (purpose.startsWith('coding_layer_2_')) return writeHomeTest(receipt);
        const content = purpose.startsWith('coding_layer_0_') ? appSource.replace('<main>Demo</main>', '<main></main>') : appSource;
        return writeCodingFile(receipt, 'src/app.mjs', content);
      }
      if (role === 'verification') {
        return { content: JSON.stringify({ coverageSummary: 'home', httpTestCode: httpScript }), toolCalls: [], finishReason: 'stop', receipt };
      }
      if (purpose === 'design_review_gate') {
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'Pre-coding design review passed.',
            checklist: [{ id: 'DR-01', item: '需求覆盖完整性', status: 'pass', evidence: '全覆盖' }],
            blockingFindings: [],
            testPlan: {
              testStrategy: { unit: 'node --test', api: 'http.test.mjs', e2e: 'Edge 1280' },
              testMatrix: [
                { id: 'TM-001', reqId: 'REQ-001', dimension: '首页', scenario: 'GET / 200', inputType: 'positive', viewport: 'api', expectedResult: '200' },
                { id: 'TM-002', reqId: 'REQ-002', dimension: '状态', scenario: 'Demo renders', inputType: 'positive', viewport: 'api', expectedResult: 'Demo visible' },
              ],
              exitCriteria: [{ key: 'p0_verified', criterion: 'P0 100% 通过' }],
            },
            risks: [],
          }),
          toolCalls: [], finishReason: 'stop', receipt,
        };
      }
      if (purpose === 'design_review_test_plan_audit') {
        return { content: JSON.stringify({ verdict: 'pass', summary: 'QA verified.', findings: [] }), toolCalls: [], finishReason: 'stop', receipt };
      }
      return { content: JSON.stringify({ verdict: 'pass', summary: 'All passed.', checklist: buildValidReviewChecklist(), issues: [] }), toolCalls: [], finishReason: 'stop', receipt };
    },
  });
}
