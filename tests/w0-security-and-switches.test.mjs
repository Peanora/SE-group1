import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runRepoVerifyCommand } from '../lib/agentic/brownfield.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { ABLATION_PRESETS, extractRunMetrics } from '../scripts/eval-pipeline.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

async function makeTestRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'w0-security-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

test('brownfield repository commands use an allowlisted environment', async t => {
  const root = await makeTestRoot(t);
  const keys = ['LLM_API_KEY', 'OPENAI_API_KEY', 'SECRET_W0_TEST'];
  const saved = keys.map(key => process.env[key]);
  for (const key of keys) process.env[key] = 'fixture-secret';
  try {
    const result = await runRepoVerifyCommand(root, 'node -e "console.log(JSON.stringify({llm:process.env.LLM_API_KEY||null,oa:process.env.OPENAI_API_KEY||null,secret:process.env.SECRET_W0_TEST||null}))"');
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { llm: null, oa: null, secret: null });
    assert.equal(result.envIsolated, true);
    assert.equal(result.sandboxed, false);
    assert.equal(result.parsedCounts, null);
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
});

test('brownfield counts reflect TAP, pytest and Jest summaries', async t => {
  const root = await makeTestRoot(t);
  await writeFile(path.join(root, 'repo.test.mjs'), "import test from 'node:test';\ntest('runs', () => {});\ntest.skip('skips');");
  const tap = await runRepoVerifyCommand(root, 'node --test repo.test.mjs');
  assert.deepEqual(tap.parsedCounts, { passed: 1, failed: 0, skipped: 1 });
  const summaries = [
    '==== 2 failed, 3 passed, 4 skipped, 1 error in 0.32s ====',
    'Tests: 3 failed, 4 skipped, 3 passed, 10 total',
  ];
  for (const summary of summaries) {
    const script = `console.error(${JSON.stringify(summary)}); process.exitCode = 1;`;
    await writeFile(path.join(root, 'summary.mjs'), script);
    const result = await runRepoVerifyCommand(root, 'node summary.mjs');
    assert.equal(result.ok, false);
    assert.deepEqual(result.parsedCounts, { passed: 3, failed: 3, skipped: 4 });
  }
});

test('brownfield E2E reports that the browser suite was skipped', async () => {
  const tracer = createPipelineTracer();
  await executeBrownfieldNode('e2e_test', { title: 'E2E' }, { tracer });
  assert.equal(tracer.snapshot().e2e_test.status, 'skipped');
  assert.match(tracer.snapshot().e2e_test.summary, /未配置浏览器 E2E/u);
});

test('brownfield release records a blocked gate for unresolved code defects', async () => {
  const tracer = createPipelineTracer();
  const run = { gitBranch: 'candidate' };
  const state = {
    review: { blockingCodeDefects: [{ key: 'DEFECT-1' }] },
    brownfield: { testResult: { ok: true, parsedCounts: { passed: 2 } } },
  };
  await executeBrownfieldNode('release', {}, { state, run, tracer, receipts: [] });
  assert.equal(run.releaseGate.status, 'blocked');
  assert.equal(tracer.snapshot().release.status, 'failed');
  assert.match(run.releaseGate.warnings.join('\n'), /阻塞代码缺陷/u);
});

const APP_SOURCE = 'export async function createApp() { return { async handle() { return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close() {} }; }\n';
const HTTP_SCRIPT = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("home [REQ-001]", async () => { const r = await requestJson("/"); assert.equal(r.status, 200); });';

async function startRuntime() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, sourceUnchanged: true, terminationConfirmed: true };
    },
  };
}

const BROWSER_SCRIPT = 'import test from "node:test"; import assert from "node:assert/strict"; import { openPage } from "./harness.mjs"; test("home [REQ-001]", async () => { const desktop = await openPage({ viewport: "desktop" }); assert.ok(desktop); const mobile = await openPage({ viewport: "mobile" }); assert.ok(mobile); });';

function modelOutput(role, purpose, httpScript) {
  if (purpose === 'design_review_gate') {
    return { verdict: 'pass', testPlan: { testMatrix: [{ id: 'TC-001', requirementId: 'REQ-001', scenario: 'Open home', type: 'http', expected: '200' }] } };
  }
  if (purpose === 'design_review_test_plan_audit') return { verdict: 'pass' };
  if (role === 'spec') {
    return {
      requirements: [{ id: 'REQ-001', title: 'Home page', detail: 'Render ok at GET /' }],
      uiFlows: ['Open the home page on desktop and mobile'],
    };
  }
  if (role === 'verification') return { httpTestCode: httpScript, browserTestCode: BROWSER_SCRIPT };
  if (role === 'review') return { verdict: 'pass', summary: 'Checked', issues: [], checklist: buildValidReviewChecklist() };
  assert.fail(`Unexpected role ${role}`);
}

function modelFactory(calls, httpScript) {
  return role => ({
    async chat({ purpose, role: callRole = role }) {
      calls.push({ role: callRole, purpose });
      const receipt = { role: callRole, purpose, model: 'fixture', inputTokens: 1, outputTokens: 1, usageKnown: true, durationMs: 1 };
      if (role !== 'coding') return { content: JSON.stringify(modelOutput(role, purpose, httpScript)), toolCalls: [], finishReason: 'stop', receipt };
      return {
        content: '',
        toolCalls: [
          { id: 'write', name: 'write_file', arguments: { path: 'src/app.mjs', content: APP_SOURCE } },
          { id: 'finish', name: 'finish', arguments: { summary: 'Done', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', APP_SOURCE, 1) } },
        ],
        finishReason: 'tool_calls',
        receipt,
      };
    },
  });
}

function failIfBrowserLaunches() {
  assert.fail('The disabled E2E suite tried to launch a browser');
}

async function deliver(t, { disabled, runBrowser = true, runDesignReview = false, httpScript = HTTP_SCRIPT }) {
  const rootDir = await makeTestRoot(t);
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId: 'w0', executionMode: 'greenfield' });
  const off = new Set(['meeting', ...disabled]);
  if (!runDesignReview) off.add('design_review');
  for (const node of workflowGraph.nodes) node.enabled = !off.has(node.id);
  const calls = [];
  const result = await runAgenticDelivery({
    workflowGraph,
    workflowTemplate: 'fast',
    requirements: 'Build a page that displays ok at GET /.',
    rootDir,
    llmForRole: modelFactory(calls, httpScript),
    startRuntime,
    launchBrowser: failIfBrowserLaunches,
    executable: null,
    useSandbox: false,
    runBrowser,
    verifyArchive: true,
    coldStartCheck: false,
  });
  return { result, calls, rootDir };
}

test('greenfield review switch skips all independent review calls and makes release conditional', async t => {
  const { result, calls } = await deliver(t, { disabled: ['review'], runBrowser: false, runDesignReview: true });
  assert.equal(result.status, 'completed', result.error);
  assert.ok(calls.some(call => call.role === 'design_review' && call.purpose === 'design_review_gate'));
  assert.deepEqual(calls.filter(call => call.role === 'review' || call.purpose.startsWith('review_')), []);
  assert.equal(result.nodeTraces.review.status, 'skipped');
  assert.equal(result.nodeTraces.api_test.status, 'passed');
  assert.equal(result.attempts[0].review.verdict, 'skipped');
  assert.equal(result.attempts[0].review.reportArtifact, null);
  assert.equal(result.releaseGate.status, 'conditional_passed');
  assert.match(result.releaseGate.warnings.join('\n'), /独立代码审查已跳过/u);
  const metrics = extractRunMetrics({
    result, benchmark: { id: 'fixture' }, preset: ABLATION_PRESETS.no_review, mode: 'live',
  });
  assert.equal(metrics.nodeMetrics.review.status, 'skipped');
  assert.equal(metrics.nodeMetrics.review.calls, 0);
  assert.ok(metrics.nodeMetrics.design_review.calls > 0);
});

test('greenfield E2E switch skips browser execution, preserves review, and makes release conditional', async t => {
  const { result } = await deliver(t, { disabled: ['e2e_test'] });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.nodeTraces.e2e_test.status, 'skipped');
  assert.equal(result.attempts[0].browser.passed, 0);
  assert.equal(result.attempts[0].browser.skipped, true);
  assert.equal(result.nodeTraces.review.status, 'passed');
  assert.equal(result.releaseGate.status, 'conditional_passed');
  assert.match(result.releaseGate.warnings.join('\n'), /端到端浏览器测试已跳过/u);
  const metrics = extractRunMetrics({
    result, benchmark: { id: 'fixture' }, preset: ABLATION_PRESETS.no_e2e_test, mode: 'live',
  });
  assert.equal(metrics.nodeMetrics.e2e_test.status, 'skipped');
  assert.deepEqual(metrics.e2eTests, { passed: 0, failed: 0, skipped: 1 });
});

test('all acceptance switches off produce skip evidence and archive verification honors it', async t => {
  const { result, calls, rootDir } = await deliver(t, { disabled: ['planning', 'api_test', 'e2e_test', 'review'] });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.taskPlan, null);
  for (const id of ['planning', 'api_test', 'e2e_test', 'review']) assert.equal(result.nodeTraces[id].status, 'skipped');
  assert.ok(!calls.some(call => ['verification', 'review', 'engineering'].includes(call.role)));
  assert.equal(result.releaseGate.status, 'conditional_passed');
  assert.match(result.releaseGate.warnings.join('\n'), /自动化接口测试已跳过/u);
  const verified = await verifyAgenticDeliveryArchive({
    zipBytes: result.zipBytes,
    outputDir: rootDir,
    startRuntime: () => assert.fail('No acceptance runtime should start for disabled suites'),
    launchBrowser: failIfBrowserLaunches,
    coldStartCheck: false,
  });
  assert.deepEqual(verified.skippedSuites, ['api_test', 'e2e_test']);
  assert.equal(verified.http.ok, null);
  assert.equal(verified.status, 'checks_passed_cold_start_skipped');
});

test('review skip still routes a failed enabled HTTP suite to code rework', async t => {
  const { result } = await deliver(t, {
    disabled: ['review', 'e2e_test'],
    httpScript: HTTP_SCRIPT.replace('r.status, 200', 'r.status, 201'),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.attempts[0].routing, 'rework_code');
  assert.equal(result.attempts[0].http.failed, 1);
  assert.equal(result.nodeTraces.review.status, 'skipped');
  assert.equal(result.delivery, null);
});

test('ESLint is a production dependency and its missing-dependency message is actionable', async () => {
  const read = relativePath => readFile(new URL(relativePath, import.meta.url), 'utf8');
  const [pkg, lock, lintModule] = await Promise.all([
    read('../package.json').then(JSON.parse),
    read('../package-lock.json').then(JSON.parse),
    read('../lib/agentic/review/eslint.mjs'),
  ]);
  for (const manifest of [pkg, lock.packages['']]) {
    assert.equal(manifest.dependencies.eslint, '^9.39.5');
    assert.equal(manifest.devDependencies.eslint, undefined);
  }
  assert.equal(lock.packages['node_modules/eslint'].dev, undefined);
  assert.ok(lintModule.includes('ESLint dependency is not installed; install eslint to enable static lint checks.'));
});
