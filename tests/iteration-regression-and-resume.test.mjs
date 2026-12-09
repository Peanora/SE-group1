import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticDelivery, createAgenticDeliveryService } from '../lib/agentic/delivery.mjs';
import { ProjectStore } from '../lib/core/store.mjs';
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

const V1_APP = [
  'export async function createApp() {',
  '  return {',
  '    async handle(req) {',
  '      const url = new URL(req.path, "http://localhost");',
  '      if (url.pathname === "/api/health") {',
  '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true, version: 1 }) };',
  '      }',
  '      return { status: 200, headers: { "content-type": "text/html" }, body: "<main>v1</main>" };',
  '    },',
  '    close() {},',
  '  };',
  '}',
  '',
].join('\n');

const V1_UNIT_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { createApp } from "../src/app.mjs";',
  'test("v1 health endpoint returns ok true", async () => {',
  '  const app = await createApp({ databasePath: ":memory:" });',
  '  const res = await app.handle({ method: "GET", path: "/api/health", headers: {}, body: "" });',
  '  assert.equal(res.status, 200);',
  '  assert.equal(JSON.parse(res.body).ok, true);',
  '  await app.close();',
  '});',
  '',
].join('\n');

const V2_BROKEN_V1_APP = [
  'export async function createApp() {',
  '  return {',
  '    async handle(req) {',
  '      const url = new URL(req.path, "http://localhost");',
  '      if (url.pathname === "/api/health") {',
  '        return { status: 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: false }) };',
  '      }',
  '      if (url.pathname === "/api/v2") {',
  '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ v2: true }) };',
  '      }',
  '      return { status: 200, headers: { "content-type": "text/html" }, body: "<main>v2</main>" };',
  '    },',
  '    close() {},',
  '  };',
  '}',
  '',
].join('\n');

const V2_WEAKENED_UNIT_TEST = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { createApp } from "../src/app.mjs";',
  'test("v2 new endpoint works", async () => {',
  '  const app = await createApp({ databasePath: ":memory:" });',
  '  const res = await app.handle({ method: "GET", path: "/api/v2", headers: {}, body: "" });',
  '  assert.equal(res.status, 200);',
  '  await app.close();',
  '});',
  '',
].join('\n');

const V2_GOOD_APP = [
  'export async function createApp() {',
  '  return {',
  '    async handle(req) {',
  '      const url = new URL(req.path, "http://localhost");',
  '      if (url.pathname === "/api/health") {',
  '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true, version: 2 }) };',
  '      }',
  '      if (url.pathname === "/api/v2") {',
  '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ v2: true }) };',
  '      }',
  '      return { status: 200, headers: { "content-type": "text/html" }, body: "<main>v2</main>" };',
  '    },',
  '    close() {},',
  '  };',
  '}',
  '',
].join('\n');

function makeReceipt(role, purpose) {
  return { role, purpose, model: 'mock-s2', finishReason: 'stop', inputTokens: 10, outputTokens: 10, usageKnown: true, durationMs: 1, error: null };
}

function createScriptedLlm({ calls, appSource, unitTestSource = null, updatedRegressionExpectations = [], codingPrompts = [] }) {
  return role => ({
    async chat({ purpose, messages }) {
      calls.push({ role, purpose });
      const receipt = makeReceipt(role, purpose);
      if (purpose === 'design_spec') {
        return {
          content: JSON.stringify({
            title: 'Iter App',
            summary: 'App',
            persistenceRequired: false,
            requirements: [{ id: 'REQ-001', title: 'Health & V2', detail: 'GET /api/health and /api/v2' }],
            apiRoutes: ['GET /api/health', 'GET /api/v2'],
            dataModel: [],
            uiFlows: ['Open home'],
            edgeCases: [],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'pm_task_plan') {
        return {
          content: JSON.stringify({
            architecture: { summary: 'Simple', layers: ['app'], modules: [{ name: 'app', responsibility: 'web', files: ['src/app.mjs'] }] },
            tasks: [{ id: 'TASK-001', title: 'Update app', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'], acceptanceCriteria: ['GET /api/health 200'] }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'design_review_gate') {
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'ok',
            checklist: [{ id: 'DR-01', category: 'completeness', item: 'ok', status: 'pass', evidence: 'ok' }],
            blockingFindings: [],
            testPlan: { summary: 'ok', exitCriteria: ['200'], testMatrix: [{ id: 'TC-001', requirementId: 'REQ-001', scenario: 'health', type: 'http', expected: '200' }] },
            risks: [{ id: 'RSK-001', category: 'technical', description: 'low', probability: 1, impact: 1, mitigation: 'test', contingency: 'fix' }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'change_impact_analysis') {
        return {
          content: JSON.stringify({
            affectedFiles: ['src/app.mjs'],
            newFiles: [],
            untouchedFilesNote: 'Keep existing health endpoint and unrelated modules untouched.',
            modifiedRequirements: ['REQ-001'],
            updatedRegressionExpectations,
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') {
        codingPrompts.push((messages || []).map(m => String(m.content || '')).join('\n'));
        const toolCalls = [
          { id: 'w1', name: 'write_file', arguments: { path: 'src/app.mjs', content: appSource }, argumentsText: '{}', parseError: null },
        ];
        if (unitTestSource) {
          toolCalls.push({ id: 'w2', name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: unitTestSource }, argumentsText: '{}', parseError: null });
        }
        toolCalls.push({
          id: 'f1',
          name: 'finish',
          arguments: { summary: 'done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', appSource, 1) },
          argumentsText: '{}',
          parseError: null,
        });
        return { content: '', toolCalls, finishReason: 'tool_calls', receipt };
      }
      if (role === 'verification') {
        return {
          content: JSON.stringify({
            coverageSummary: 'ok',
            httpTestCode: 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("v2 [REQ-001]", async () => { const r = await requestJson("/api/v2"); assert.equal(r.status, 200); });',
            browserTestCode: 'import test from "node:test"; import assert from "node:assert/strict"; import { openPage } from "./harness.mjs"; test("home [REQ-001]", async () => { const d = await openPage({ viewport: "desktop" }); assert.ok(d); const m = await openPage({ viewport: "mobile" }); assert.ok(m); });',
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

test('S2-1: iteration locks previous unit tests as read-only regression baseline and blocks broken v1 behavior', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 's2-regression-'));
  const calls = [];
  const codingPrompts = [];
  try {
    const result = await runAgenticDelivery({
      projectId: 'p-s2-reg',
      requirements: 'Provide GET /api/health returning ok:true.',
      iterationFeedback: 'Add GET /api/v2 returning { v2: true } without breaking /api/health.',
      parentRunId: 'run-v1',
      initialFiles: [
        { path: 'src/app.mjs', content: V1_APP },
        { path: 'tests/app.test.mjs', content: V1_UNIT_TEST },
      ],
      workflowTemplate: 'fast',
      enableRequirementsMeeting: false,
      llmForRole: createScriptedLlm({ calls, appSource: V2_BROKEN_V1_APP, unitTestSource: V2_WEAKENED_UNIT_TEST, codingPrompts }),
      rootDir,
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
      budget: { maxCodeAttempts: 1 },
    });

    assert.equal(result.status, 'failed', `Expected iteration breaking v1 health check to fail, got ${result.status}`);
    assert.equal(result.regressionDetected, true, 'Expected regressionDetected: true');
    assert.equal(result.regressionCheck?.status, 'failed');
    assert.equal(result.regressionCheck?.baselineStatus, 'locked');
    assert.ok(result.regressionCheck?.failedCases?.length >= 1, 'Expected at least 1 unexcused regression failure');
    assert.match(String(result.error || ''), /回归|regression/iu);
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S2-2: change_impact runs and persists structured contract only in iteration mode, skipped in greenfield mode', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 's2-impact-'));
  const greenCalls = [];
  const iterCalls = [];
  const iterCodingPrompts = [];
  try {
    const greenResult = await runAgenticDelivery({
      projectId: 'p-s2-green',
      requirements: 'Provide GET /api/health returning ok:true.',
      workflowTemplate: 'fast',
      enableRequirementsMeeting: false,
      llmForRole: createScriptedLlm({ calls: greenCalls, appSource: V2_GOOD_APP }),
      rootDir: path.join(rootDir, 'green'),
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
    });
    assert.equal(greenResult.status, 'completed', `Greenfield failed: ${greenResult.error}`);
    assert.equal(
      greenCalls.filter(c => c.purpose === 'change_impact_analysis').length,
      0,
      'Greenfield mode must not invoke change_impact_analysis',
    );

    const iterResult = await runAgenticDelivery({
      projectId: 'p-s2-iter',
      requirements: 'Provide GET /api/health returning ok:true.',
      iterationFeedback: 'Add GET /api/v2 endpoint.',
      parentRunId: 'run-v1',
      initialFiles: [{ path: 'src/app.mjs', content: V1_APP }],
      workflowTemplate: 'fast',
      enableRequirementsMeeting: false,
      llmForRole: createScriptedLlm({ calls: iterCalls, appSource: V2_GOOD_APP, codingPrompts: iterCodingPrompts }),
      rootDir: path.join(rootDir, 'iter'),
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
    });
    assert.equal(iterResult.status, 'completed', `Iteration failed: ${iterResult.error}`);
    assert.equal(iterCalls.filter(c => c.purpose === 'change_impact_analysis').length, 1);
    assert.deepEqual(iterResult.changeImpact?.affectedFiles, ['src/app.mjs']);
    assert.equal(iterResult.regressionCheck?.status, 'not_provided', 'Missing prior tests must be marked not_provided, never passed');
    const impactArtifact = iterResult.artifacts.find(a => a.name === 'change-impact.json');
    assert.ok(impactArtifact, 'Expected change-impact.json artifact to be registered');
    assert.ok(
      iterCodingPrompts.some(p => p.includes('affectedFiles') && p.includes('src/app.mjs')),
      'Expected coding prompt to receive change_impact affectedFiles contract',
    );
  } finally {
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S2-3: retryStageNode from coding skips all 4 pre-coding nodes and overwrites execution snapshot', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 's2-retry-coding-'));
  const store = new ProjectStore(path.join(rootDir, 'data'));
  await store.init();
  const project = await store.create({
    name: 'Retry Coding Project',
    source: { content: 'Provide GET /api/health and GET /api/v2.', filename: 'req.md', type: 'text/markdown' },
  });

  const phase1Calls = [];
  const phase2Calls = [];
  let activeCalls = phase1Calls;
  let activeApp = V1_APP;
  let shouldFailCoding = true;

  const service = createAgenticDeliveryService({
    store,
    dataDir: path.join(rootDir, 'data'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
    budget: { maxCodeAttempts: 1, maxCoderTurnsPerAttempt: 2 },
    llmForRole: role => ({
      async chat(opts) {
        if (role === 'coding' && shouldFailCoding) {
          activeCalls.push({ role, purpose: opts.purpose });
          return { content: 'not calling tools', toolCalls: [], finishReason: 'stop', receipt: makeReceipt(role, opts.purpose) };
        }
        return createScriptedLlm({ calls: activeCalls, appSource: activeApp })(role).chat(opts);
      },
    }),
  });

  try {
    const run = await service.start(project.id, {
      automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'fast' },
    });
    const waitForSettled = async (targetRunId) => {
      for (let i = 0; i < 120; i += 1) {
        const current = store.getRun(project.id, targetRunId).run;
        if (['completed', 'failed', 'stopped', 'paused'].includes(current.automaticDelivery?.status)) return current;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error('Timed out waiting for run to settle');
    };

    const firstSettled = await waitForSettled(run.id);
    assert.equal(firstSettled.automaticDelivery?.status, 'failed');
    assert.ok(phase1Calls.some(c => c.purpose === 'design_spec'));

    // Now retry ONLY from `coding` with feedback; pre-coding nodes must have 0 calls!
    activeCalls = phase2Calls;
    activeApp = V2_GOOD_APP;
    shouldFailCoding = false;
    await service.retryStageNode(project.id, run.id, {
      nodeId: 'coding',
      feedback: 'Use write_file to create src/app.mjs and call finish.',
    });

    const retriedSettled = await waitForSettled(run.id);
    assert.equal(retriedSettled.automaticDelivery?.status, 'completed', `Retry failed: ${retriedSettled.automaticDelivery?.error}`);

    const preCodingPurposes = new Set(['design_spec', 'pm_task_plan', 'design_review_gate', 'meeting_seat', 'meeting_moderator']);
    const rerunPreCoding = phase2Calls.filter(c => preCodingPurposes.has(c.purpose));
    assert.deepEqual(rerunPreCoding, [], `Pre-coding nodes must not re-run when retrying coding, got: ${JSON.stringify(rerunPreCoding)}`);
    assert.ok(phase2Calls.some(c => c.role === 'coding'), 'Expected coding node to run on retry');

    const cpPath = path.join(rootDir, 'data', 'agentic-deliveries', run.id, 'greenfield-gate-checkpoint.json');
    const cp = JSON.parse(await readFile(cpPath, 'utf8'));
    assert.ok(cp.greenfieldSnapshot?.specResult, 'Pre-coding specResult must be preserved in checkpoint');
    assert.ok(cp.greenfieldSnapshot?.taskPlan, 'Pre-coding taskPlan must be preserved in checkpoint');
    assert.ok(cp.greenfieldSnapshot?.codingSnapshot?.candidateCommit, 'New execution codingSnapshot must be written to checkpoint');
  } finally {
    await service.shutdown();
    store.close();
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
