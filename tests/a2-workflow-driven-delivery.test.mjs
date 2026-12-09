import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { validateWorkflowGraph } from '../lib/agentic/workflow-validator.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

function createLocalRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const app = await mod.createApp({ databasePath: path.join(tmpDir, 'app.sqlite') });
    const server = http.createServer(async (req, res) => {
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: '' });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      pid: process.pid,
      async stop() {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

function createOrderTrackingLlm(executionOrder) {
  return role => ({
    async chat({ purpose }) {
      const receipt = { role, purpose, model: 'mock-a2', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1, error: null };
      if (purpose === 'design_spec') {
        executionOrder.push('spec');
        return {
          content: JSON.stringify({
            title: 'Order App',
            summary: 'Minimal app',
            persistenceRequired: false,
            requirements: [{ id: 'REQ-001', title: 'Render page', detail: 'GET / returns ok' }],
            apiRoutes: ['GET /'],
            dataModel: [],
            uiFlows: ['Open home page'],
            edgeCases: [],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'pm_task_plan') {
        executionOrder.push('planning');
        return {
          content: JSON.stringify({
            architecture: { summary: 'Simple', layers: ['app'], modules: [{ name: 'app', responsibility: 'web', files: ['src/app.mjs'] }] },
            tasks: [{ id: 'TASK-001', title: 'Build app', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'], acceptanceCriteria: ['GET / 200'] }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'design_review_gate') {
        executionOrder.push('design_review');
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'Design looks good.',
            checklist: [{ id: 'DR-01', category: 'completeness', item: 'Reqs covered', status: 'pass', evidence: 'ok' }],
            blockingFindings: [],
            testPlan: { summary: 'Basic', exitCriteria: ['HTTP 200'], testMatrix: [{ id: 'TC-001', requirementId: 'REQ-001', scenario: 'GET /', type: 'http', expected: '200' }] },
            risks: [{ id: 'RSK-001', category: 'technical', description: 'Low risk', probability: 1, impact: 1, mitigation: 'Test', contingency: 'Fix' }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') {
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close(){} }; }\n';
        return {
          content: '',
          toolCalls: [
            { id: 'w1', name: 'write_file', arguments: { path: 'src/app.mjs', content: appSource }, argumentsText: '{}', parseError: null },
            { id: 'f1', name: 'finish', arguments: { summary: 'done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', appSource, 1) }, argumentsText: '{}', parseError: null },
          ],
          finishReason: 'tool_calls',
          receipt,
        };
      }
      if (role === 'verification') {
        return {
          content: JSON.stringify({
            coverageSummary: 'ok',
            httpTestCode: 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("home [REQ-001]", async () => { const r = await requestJson("/"); assert.equal(r.status, 200); });',
            browserTestCode: 'import test from "node:test"; import assert from "node:assert/strict"; import { openPage } from "./harness.mjs"; test("render [REQ-001]", async () => { const d = await openPage({ viewport: "desktop" }); assert.ok(d); const m = await openPage({ viewport: "mobile" }); assert.ok(m); });',
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      return {
        content: JSON.stringify({ verdict: 'pass', summary: 'LGTM', issues: [], checklist: buildValidReviewChecklist() }),
        toolCalls: [],
        finishReason: 'stop',
        receipt,
      };
    },
  });
}

test('greenfield delivery follows workflowGraph dependsOn order when design_review depends on spec before planning', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'a2-dag-order-'));
  const executionOrder = [];
  const draft = createDefaultWorkflowGraphDraft({ projectId: 'p-a2', executionMode: 'greenfield' });
  for (const node of draft.nodes) {
    if (node.id === 'meeting') node.enabled = false;
    if (node.id === 'spec') node.dependsOn = ['intake'];
    if (node.id === 'design_review') node.dependsOn = ['spec'];
    if (node.id === 'planning') node.dependsOn = ['design_review'];
    if (node.id === 'coding') node.dependsOn = ['planning'];
  }
  try {
    const result = await runAgenticDelivery({
      projectId: 'p-a2',
      requirements: 'Build a minimal page returning ok on GET /.',
      workflowTemplate: 'standard',
      workflowGraph: draft,
      enableRequirementsMeeting: false,
      llmForRole: createOrderTrackingLlm(executionOrder),
      rootDir,
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
    });
    assert.equal(result.status, 'completed', `Expected completed, got ${result.status}: ${result.error}`);
    assert.deepEqual(
      executionOrder.slice(0, 3),
      ['spec', 'design_review', 'planning'],
      `Expected design_review to run before planning per workflowGraph dependsOn, got: ${executionOrder.join(' -> ')}`,
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('greenfield validator and scheduler reject cross-phase dependency putting planning after coding instead of silently reordering', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'a2-cross-phase-reject-'));
  const executionOrder = [];
  const draft = createDefaultWorkflowGraphDraft({ projectId: 'p-a2-invalid', executionMode: 'greenfield' });
  for (const node of draft.nodes) {
    node.writePaths = [];
    if (node.id === 'coding') node.dependsOn = ['spec'];
    if (node.id === 'planning') node.dependsOn = ['coding'];
    if (node.id === 'design_review') node.dependsOn = ['planning'];
  }
  const validation = validateWorkflowGraph(draft);
  assert.equal(validation.valid, false, 'Expected cross-phase planning-after-coding graph to fail validation');
  assert.ok(
    validation.issues.some(issue => issue.level === 'error' && issue.nodeId === 'planning'),
    `Expected contract error targeting planning, got: ${JSON.stringify(validation.issues)}`,
  );
  try {
    const result = await runAgenticDelivery({
      projectId: 'p-a2-invalid',
      requirements: 'Build a minimal page returning ok on GET /.',
      workflowTemplate: 'standard',
      workflowGraph: draft,
      enableRequirementsMeeting: false,
      llmForRole: createOrderTrackingLlm(executionOrder),
      rootDir,
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
    });
    assert.equal(result.status, 'failed');
    assert.match(String(result.error || ''), /工作流图静态校验未通过/u);
    assert.deepEqual(executionOrder, [], 'Scheduler must not run any node when workflowGraph fails validation');
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
