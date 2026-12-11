import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { launchEdgeBrowser } from '../lib/agentic/acceptance/runner.mjs';
import { computeSourceHash } from '../lib/agentic/coder.mjs';
import { createAttemptVerification } from '../lib/agentic/nodes/acceptance.mjs';
import { apiTestNode } from '../lib/agentic/nodes/api-test.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { e2eTestNode } from '../lib/agentic/nodes/e2e-test.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { readProjectFiles } from '../lib/runtime/project-files.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const APP_SOURCE = [
  'export async function createApp() {',
  '  return { async handle(route) {',
  '    if (route !== "/api/status") return { status: 404, headers: {}, body: "" };',
  '    return { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: \'{"ready":true}\' };',
  '  }, close() {} };',
  '}',
].join('\n');
const BROKEN_API = APP_SOURCE.replace('status: 200', 'status: 503');
const REVIEW_DEFECT = APP_SOURCE.replace('"no-store"', '"public"');
const API_CASE = 'GET /api/status returns ready [REQ-001]';
const HTTP_SCRIPT = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  `test(${JSON.stringify(API_CASE)}, async () => {`,
  '  const response = await requestJson("/api/status");',
  '  assert.equal(response.status, 200);',
  '  assert.equal(response.json.ready, true);',
  '});',
].join('\n');
const REVISED_HTTP = HTTP_SCRIPT.replace('assert.equal(response.json.ready, true);', 'assert.deepEqual(response.json, { ready: true });');
const BUGGY_HTTP = HTTP_SCRIPT.replace('assert.equal(response.json.ready, true);', 'assert.equal(response.json.ready, false);');
const BROWSER_SCRIPT = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { openPage, closeAllPages } from "./harness.mjs";',
  'test("public/index.html displays Ready in both viewports [REQ-001]", async () => {',
  '  try {',
  '    const desktop = await openPage({ viewport: "desktop" });',
  '    const mobile = await openPage({ viewport: "mobile" });',
  '    assert.equal(await desktop.page.locator("main").textContent(), "Ready");',
  '    assert.equal(await mobile.page.locator("main").textContent(), "Ready");',
  '  } finally { await closeAllPages(); }',
  '});',
].join('\n');

function localRuntime(verificationRuns) {
  return async ({ workspace }) => {
    if (path.basename(workspace).startsWith('agentic-verify-')) {
      verificationRuns.push({ workspace, sourceHash: computeSourceHash(await readProjectFiles(workspace)) });
    }
    const { createApp } = await import(`${pathToFileURL(path.join(workspace, 'src/app.mjs')).href}?run=${Math.random()}`);
    const candidate = await createApp();
    const html = await readFile(path.join(workspace, 'public/index.html'), 'utf8');
    const server = createServer(async (req, res) => {
      const response = req.url === '/api/status'
        ? await candidate.handle(req.url)
        : { status: 200, headers: { 'content-type': 'text/html' }, body: html };
      res.writeHead(response.status, response.headers);
      res.end(response.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      async stop() {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await candidate.close();
        return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
      },
    };
  };
}

function codingTools({ app = APP_SOURCE, heading = 'Ready' } = {}) {
  return [
    { id: 'api', name: 'write_file', arguments: { path: 'src/app.mjs', content: app } },
    { id: 'page', name: 'write_file', arguments: { path: 'public/index.html', content: `<!doctype html><html lang="en"><title>Status</title><main>${heading}</main></html>` } },
    { id: 'done', name: 'finish', arguments: { summary: 'Candidate ready', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', app) } },
  ];
}

function buildModel(options, observed) {
  let gen = 0;
  return role => ({
    async chat({ purpose, messages }) {
      const { attempt } = observed;
      observed.calls.push({ attempt, role, purpose, messages });
      const receipt = { role, purpose, model: 'fixture', inputTokens: 1, outputTokens: 1, usageKnown: true, durationMs: 1 };
      if (role === 'coding') {
        const toolCalls = codingTools(attempt === 1 ? options.initial : options.reworked);
        return { content: '', toolCalls, finishReason: 'tool_calls', receipt };
      }
      const responses = {
        spec: () => ({ title: 'Status page', requirements: [{ id: 'REQ-001', title: 'Status endpoint and Ready page', detail: 'Return ready without caching and display Ready.' }] }),
        verification: () => ({ httpTestCode: HTTP_SCRIPT, browserTestCode: BROWSER_SCRIPT, ...options.verification?.(++gen) }),
        review: () => ({ verdict: 'pass', checklist: buildValidReviewChecklist(), issues: [], ...options.review?.({ attempt, gen, purpose }) }),
      };
      assert.ok(responses[role], `Unexpected model role ${role}`);
      return { content: JSON.stringify(responses[role]()), toolCalls: [], finishReason: 'stop', receipt };
    },
  });
}

async function deliver(t, options = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'split-acceptance-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10 }));
  const graph = createDefaultWorkflowGraphDraft({ projectId: 'split', executionMode: 'greenfield' });
  const disabled = new Set(['meeting', 'design_review', ...(options.disabled ?? [])]);
  for (const node of graph.nodes) node.enabled = !disabled.has(node.id);
  const observed = { attempt: 0, calls: [], browserLaunches: [], verificationRuns: [], settled: [] };
  const result = await runAgenticDelivery({
    rootDir,
    requirements: 'Build a status endpoint and a responsive page that displays Ready.',
    workflowTemplate: 'fast', workflowGraph: graph,
    executable: null, useSandbox: false, coldStartCheck: false, verifyArchive: false,
    budget: { maxCoderTurnsPerAttempt: 3, maxTestRoundsPerCandidate: options.maxTestRounds ?? 2 },
    startRuntime: localRuntime(observed.verificationRuns),
    launchBrowser: opts => {
      observed.browserLaunches.push(observed.attempt);
      return launchEdgeBrowser(opts);
    },
    llmForRole: buildModel(options, observed),
    onProgress(event) {
      if (event.phase === 'coding') observed.attempt = event.attempt;
      if (event.phase === 'attempt_settled') observed.settled.push(event);
    },
  });
  assert.ok(!(await readdir(rootDir)).some(name => name.startsWith('agentic-verify-')), 'verification workspace should be removed');
  return { result, ...observed };
}

function assertSkippedAttempt(settlement, nodeId, level) {
  const trace = settlement.nodeTraces[nodeId];
  assert.equal(trace.status, 'skipped');
  assert.equal(trace.nodeMetrics.calls, 0);
  assert.equal(trace.nodeMetrics.skipped, 1);
  assert.match(trace.summary, new RegExp(`${level} .*短路`, 'u'));
}

function assertTargets(result, routedBy, affectedTaskIds, affectedFiles) {
  const { fromNode, reworkFeedback } = result.nodeTraces.coding.inputContext;
  assert.equal(fromNode, routedBy);
  assert.equal(reworkFeedback.routedBy, routedBy);
  assert.deepEqual(reworkFeedback.affectedTaskIds, affectedTaskIds);
  assert.deepEqual(reworkFeedback.affectedFiles, affectedFiles);
  return reworkFeedback;
}

test('L1 API failure skips Edge and review before reworking API code', async t => {
  const observed = await deliver(t, { initial: { app: BROKEN_API } });
  const { result, settled, browserLaunches, calls } = observed;
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(browserLaunches, [2]);
  assert.deepEqual(calls.filter(call => call.role === 'review').map(call => call.attempt), [2, 2, 2, 2]);
  assertSkippedAttempt(settled[0], 'e2e_test', 'L1');
  assertSkippedAttempt(settled[0], 'review', 'L1');
  assert.equal(settled[0].attemptRecord.nodeMetrics.e2e_test.browserLaunches, 0);
  assert.equal(settled[0].attemptRecord.nodeMetrics.api_test.causedRework, true);
  assert.deepEqual(result.attempts.map(({ routing }) => routing), ['rework_code', 'accepted']);
  const feedback = assertTargets(result, 'api_test', ['TASK-002'], ['src/app.mjs']);
  assert.deepEqual(feedback.httpFailures, result.attempts[0].http.failures);
  assert.deepEqual(feedback.browserFailures, []);
  assert.deepEqual(feedback.blockingIssues, []);
});

test('L2 desktop and mobile suite skips review before reworking the affected UI file', async t => {
  const { result, settled, calls, browserLaunches } = await deliver(t, { initial: { heading: 'Draft' } });
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(browserLaunches, [1, 2]);
  assert.deepEqual(calls.filter(call => call.role === 'review').map(call => call.attempt), [2, 2, 2, 2]);
  assertSkippedAttempt(settled[0], 'review', 'L2');
  assert.equal(settled[0].attemptRecord.http.passed, 1);
  assert.equal(settled[0].attemptRecord.nodeMetrics.e2e_test.causedRework, true);
  assert.deepEqual(result.attempts.map(({ routing }) => routing), ['rework_code', 'accepted']);
  const feedback = assertTargets(result, 'e2e_test', ['TASK-003'], ['public/index.html']);
  assert.deepEqual(feedback.httpFailures, []);
  assert.deepEqual(feedback.browserFailures, result.attempts[0].browser.failures);
});

function gapReview({ purpose, gen }, key = 'insufficient_api_assertions') {
  if (purpose !== 'review_seat_test_ux_adequacy') return {};
  const script = gen === 1 ? HTTP_SCRIPT : REVISED_HTTP;
  return {
    verdict: 'fail', issues: [{
      category: 'verification_gap', severity: 'blocking', key, title: 'Missing API assertion',
      detail: 'Add an assertion for the complete response contract.', target: 'http.test.mjs',
      evidence: { path: 'http.test.mjs', startLine: 6, endLine: 6, quote: script.split('\n')[5] },
    }],
  };
}

function assertFrozenVerification(observed, { calls, runs }) {
  const { result, verificationRuns } = observed;
  assert.equal(observed.calls.filter(call => call.role === 'coding').length, 1);
  assert.equal(observed.calls.filter(call => call.role === 'verification').length, calls);
  assert.equal(result.attempts.length, 1);
  assert.equal(verificationRuns.length, runs);
  assert.equal(new Set(verificationRuns.map(run => run.workspace)).size, 1);
  assert.deepEqual([...new Set(verificationRuns.map(run => run.sourceHash))], [result.attempts[0].sourceHash]);
}

async function verificationNodeFixture(t, { app = APP_SOURCE, events, chunked = false, malformedField }) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'split-chunked-'));
  const files = [
    { path: 'src/app.mjs', content: app },
    { path: 'public/index.html', content: '<main>Ready</main>' },
  ];
  const browserTestCode = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { getBaseUrl } from "./harness.mjs";',
    'test("[REQ-001] browser routing fixture", async () => {',
    '  for (const viewport of ["desktop", "mobile"]) {',
    '    const url = new URL("/?viewport=" + viewport, await getBaseUrl());',
    '    assert.equal((await fetch(url)).status, 200);',
    '  }',
    '});',
  ].join('\n');
  const runtime = localRuntime([]);
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'Verify status and the Ready page.', executable: null, useSandbox: false,
    llmForRole: () => ({ async chat({ purpose, messages }) {
      events.push(purpose);
      const draft = { httpTestCode: HTTP_SCRIPT, browserTestCode };
      if (malformedField) {
        draft[malformedField] += '\nconst = ;';
        if (purpose === 'revise_tests_1') {
          assert.match(messages.at(-1).content, /Static Validation Errors[\s\S]*line \d+:7[\s\S]*Rejected draft[\s\S]*const = ;/u);
        }
      }
      return { content: JSON.stringify(draft), finishReason: 'stop' };
    } }),
    async startRuntime(options) {
      events.push('runtime');
      return runtime(options);
    },
    async launchBrowser() {
      events.push('browser launch');
      return { version: 'routing fixture', close: async () => ({ kind: 'browser', terminationConfirmed: true }) };
    },
  });
  t.after(async () => {
    await cleanupDeliveryContext(ctx);
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10 });
  });
  ctx.lastCoding = { status: 'completed', files, sourceHash: computeSourceHash(files), candidateCommit: 'a'.repeat(40) };
  const requirements = Array.from({ length: chunked ? 10 : 1 }, (_, i) => ({ id: 'REQ-' + String(i + 1).padStart(3, '0') }));
  ctx.specResult = { spec: { requirements } };
  ctx.attemptNumber = 1;
  ctx.attemptVerification = createAttemptVerification(null);
  return ctx;
}

for (const [passes, app] of [[true, APP_SOURCE], [false, BROKEN_API]]) {
  test(`chunked L1 ${passes ? 'passes before browser generation' : 'fails without browser generation'}`, async t => {
    const events = [];
    const ctx = await verificationNodeFixture(t, { app, events, chunked: true });
    await apiTestNode.run(ctx);
    assert.equal(ctx.attemptVerification.httpExecution.http.ok, passes);
    assert.deepEqual(events, ['generate_http_script', 'generate_http_script', 'runtime']);
    assert.equal(ctx.attemptVerification.scripts.browserTestCode, '');
    assert.equal(e2eTestNode.shouldRun(ctx), passes);
    if (!passes) {
      assertSkippedAttempt({ nodeTraces: ctx.tracer.snapshot() }, 'e2e_test', 'L1');
      return;
    }
    const { httpTestCode, httpHash } = ctx.attemptVerification.scripts;
    await e2eTestNode.run(ctx);
    assert.deepEqual(events.slice(3), ['generate_browser_script', 'runtime', 'browser launch']);
    assert.equal(ctx.attemptVerification.browserExecution.browserSuite.ok, true);
    assert.equal(ctx.attemptVerification.scripts.httpTestCode, httpTestCode);
    assert.equal(ctx.attemptVerification.scripts.httpHash, httpHash);
    assert.equal(ctx.tracer.snapshot().e2e_test.nodeMetrics.calls, 1);
  });
}

for (const [node, malformedField] of [[apiTestNode, 'httpTestCode'], [e2eTestNode, 'browserTestCode']]) {
  test(`${node.id} node owns two syntax attempts and excludes malformed drafts from ready evidence`, async t => {
    const events = [];
    const ctx = await verificationNodeFixture(t, { events, malformedField });
    await apiTestNode.run(ctx);
    if (node === e2eTestNode) await node.run(ctx);
    assert.equal(ctx.terminalResult.routing, 'verification_failed');
    assert.equal(ctx.attempts.length, 1);
    assert.equal(ctx.attempts[0].sourceHash, ctx.lastCoding.sourceHash);
    assert.deepEqual(events.filter(event => event !== 'runtime'), ['generate_tests_1', 'revise_tests_1']);
    const traces = ctx.tracer.snapshot();
    assert.equal(traces[node.id].nodeMetrics.calls, node === apiTestNode ? 2 : 1);
    assert.equal(traces[node.id].testSuite.scriptArtifact, null);
    assert.equal(traces.review.nodeMetrics.calls, 0);
    assert.equal(ctx.attemptVerification.scripts[malformedField], '');
    assert.ok(!ctx.tracer.listArtifacts().some(artifact => artifact.kind === 'code' && artifact.content.includes('const = ;')));
  });
}

test('verification gap repairs scripts and repeats HTTP, Edge, and all review seats on the same snapshot', async t => {
  const observed = await deliver(t, {
    verification: gen => gen === 2 ? { httpTestCode: REVISED_HTTP } : {},
    review: info => info.gen === 1 ? gapReview(info) : {},
  });
  assert.equal(observed.result.status, 'completed', observed.result.error);
  assertFrozenVerification(observed, { calls: 2, runs: 4 });
  assert.equal(observed.result.nodeTraces.review.nodeMetrics.calls, 8);
  assert.deepEqual(observed.browserLaunches, [1, 1]);
  assert.ok(observed.calls.some(call => call.purpose === 'revise_tests_1'));
  const artifacts = new Map(observed.result.artifacts.map(item => [item.name, item.content]));
  for (const [name, extension] of [['http-test-log', 'txt'], ['e2e-test-log', 'txt'], ['review-report', 'md']]) {
    assert.ok(artifacts.has(`${name}-a1-r1.${extension}`));
    assert.equal(artifacts.get(`${name}-r1.${extension}`), artifacts.get(`${name}-a1-r2.${extension}`));
  }
  assert.match(artifacts.get('junit-e2e-a1-r1.xml'), /<testcase/u);
  assert.equal(artifacts.get('junit-e2e.xml'), artifacts.get('junit-e2e-a1-r2.xml'));
});

for (const [name, keyForRound, routing] of [
  ['repeated', () => 'same_gap', 'stalled'],
  ['exhausted', round => `gap_${round}`, 'verification_failed'],
]) {
  test(`verification-only gap ${name} halts without re-entering coding`, async t => {
    const observed = await deliver(t, {
      disabled: ['e2e_test'],
      verification: gen => gen === 2 ? { httpTestCode: REVISED_HTTP } : {},
      review: info => gapReview(info, keyForRound(info.gen)),
    });
    assert.equal(observed.result.status, 'failed');
    assert.equal(observed.result.phase, 'review');
    assert.equal(observed.result.routing, routing);
    assert.equal(observed.result.attempts[0].routing, routing);
    assertFrozenVerification(observed, { calls: 2, runs: 2 });
  });
}

test('review maps source evidence to the task write paths, prompts targeted rework, and verifies bug closure', async t => {
  const { result, calls } = await deliver(t, {
    disabled: ['e2e_test'], initial: { app: REVIEW_DEFECT },
    review({ attempt, purpose }) {
      if (attempt !== 1 || purpose !== 'review_seat_test_ux_adequacy') return {};
      return { verdict: 'fail', issues: [{
        key: 'status_cache', category: 'code_defect', severity: 'blocking', title: 'Status is cacheable',
        detail: 'Set the status response cache-control header to no-store.', target: '/api/status',
        evidence: { path: 'src/app.mjs', startLine: 4, endLine: 4, quote: REVIEW_DEFECT.split('\n')[3] },
        regressionTests: [{ suite: 'http', name: API_CASE }],
      }] };
    },
  });
  assert.equal(result.status, 'completed', result.error);
  const feedback = assertTargets(result, 'review', ['TASK-002'], ['src/app.mjs']);
  assert.equal(feedback.blockingIssues[0].key, 'status_cache');
  assert.equal(result.attempts[0].nodeMetrics.review.causedRework, true);
  const prompt = calls.find(call => call.attempt === 2 && call.role === 'coding').messages.map(message => message.content).join('\n');
  assert.match(prompt, /Focus your changes on the affected files and tasks/u);
  const bug = result.bugTracker.find(issue => issue.key === 'status_cache');
  assert.deepEqual(bug.history.map(item => [item.attempt, item.status]), [[1, 'open'], [2, 'resolved_unverified'], [2, 'closed']]);
  assert.equal(bug.closureEvidence.sourceHash, result.attempts[1].sourceHash);
});

test('an incomplete review halts with no test or candidate regeneration', async t => {
  const observed = await deliver(t, { disabled: ['e2e_test'], review: () => ({ verdict: 'pass', checklist: [] }) });
  assert.equal(observed.result.status, 'failed');
  assert.equal(observed.result.phase, 'review');
  assert.equal(observed.result.reviewIncomplete, true);
  assertFrozenVerification(observed, { calls: 1, runs: 1 });
});

test('bad HTTP syntax is repaired without changing the candidate or launching review on the broken script', async t => {
  const observed = await deliver(t, {
    disabled: ['e2e_test'], verification: gen => ({ httpTestCode: gen === 1 ? `${HTTP_SCRIPT}\nconst = ;` : HTTP_SCRIPT }),
  });
  assert.equal(observed.result.status, 'completed', observed.result.error);
  assertFrozenVerification(observed, { calls: 2, runs: 1 });
  assert.equal(observed.result.nodeTraces.review.nodeMetrics.calls, 4);
});

for (const [id, field, source] of [['api_test', 'httpTestCode', HTTP_SCRIPT], ['e2e_test', 'browserTestCode', BROWSER_SCRIPT]]) {
  test(`${id} syntax repair exhaustion fails verification without invoking coding again`, async t => {
    const observed = await deliver(t, { verification: () => ({ [field]: `${source}\nconst = ;` }) });
    assert.equal(observed.result.status, 'failed');
    assert.equal(observed.result.phase, id);
    assert.equal(observed.result.routing, 'verification_failed');
    assert.equal(observed.result.attempts[0].routing, 'verification_failed');
    assert.equal(observed.result.attempts.length, 1);
    assert.equal(observed.calls.filter(call => call.role === 'coding').length, 1);
    assert.equal(observed.calls.filter(call => call.role === 'verification').length, 2);
    assert.deepEqual(observed.browserLaunches, []);
    assert.equal(observed.result.nodeTraces.review.nodeMetrics.calls, 0);
  });
}

for (const id of ['e2e_test', 'review']) {
  test(`workflow switch skips standalone ${id} and makes release conditional`, async t => {
    const { result, browserLaunches, calls } = await deliver(t, { disabled: [id] });
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.nodeTraces[id].status, 'skipped');
    assert.equal(result.nodeTraces[id].nodeMetrics.calls, 0);
    assert.equal(result.nodeTraces[id].nodeMetrics.skipped, 1);
    assert.equal(result.releaseGate.status, 'conditional_passed');
    if (id === 'e2e_test') assert.deepEqual(browserLaunches, []);
    if (id === 'review') assert.ok(!calls.some(call => call.role === 'review'));
  });
}

test('repeated L1 api_test failure escalates once to review to repair verification_gap and recover', async t => {
  const observed = await deliver(t, {
    verification: gen => ({ httpTestCode: gen === 1 ? BUGGY_HTTP : HTTP_SCRIPT }),
    review: ({ attempt, gen, purpose }) => {
      if (attempt !== 2 || gen !== 1 || purpose !== 'review_seat_test_ux_adequacy') return {};
      return {
        verdict: 'fail',
        issues: [{
          category: 'verification_gap', severity: 'blocking', key: 'wrong_ready_expectation',
          title: 'HTTP test asserts wrong ready boolean',
          detail: 'Candidate returns ready:true per spec, but http.test.mjs asserts false.',
          target: 'http.test.mjs',
          evidence: { path: 'http.test.mjs', startLine: 6, endLine: 6, quote: BUGGY_HTTP.split('\n')[5] },
        }],
      };
    },
  });
  const { result, calls, browserLaunches } = observed;
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.attempts.map(({ routing }) => routing), ['rework_code', 'accepted']);
  assert.equal(calls.filter(call => call.role === 'verification').length, 2);
  assert.deepEqual(browserLaunches, [2]);
  assert.equal(calls.filter(call => call.role === 'review' && call.attempt === 2).length, 8);
});

test('repeated L1 api_test failure confirmed as code_defect by review still halts as stalled', async t => {
  const observed = await deliver(t, {
    disabled: ['e2e_test'],
    initial: { app: BROKEN_API },
    reworked: { app: BROKEN_API },
    review: ({ attempt, purpose }) => {
      if (attempt !== 2 || purpose !== 'review_seat_business_consistency') return {};
      return {
        verdict: 'fail',
        issues: [{
          category: 'code_defect', severity: 'blocking', key: 'status_returns_503',
          title: 'Status endpoint returns 503',
          detail: 'src/app.mjs returns HTTP 503 instead of HTTP 200.',
          target: 'src/app.mjs',
          evidence: { path: 'src/app.mjs', startLine: 4, endLine: 4, quote: BROKEN_API.split('\n')[3] },
        }],
      };
    },
  });
  assert.equal(observed.result.status, 'failed');
  assert.equal(observed.result.routing, 'stalled');
  assert.equal(observed.result.attempts.length, 2);
  assert.equal(observed.calls.filter(call => call.role === 'review' && call.attempt === 2).length, 4);
});
