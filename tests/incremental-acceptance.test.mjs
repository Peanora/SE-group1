import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeSourceHash } from '../lib/agentic/coder.mjs';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { apiTestNode } from '../lib/agentic/nodes/api-test.mjs';
import { e2eTestNode } from '../lib/agentic/nodes/e2e-test.mjs';
import assert from 'node:assert/strict';
import { extractRunMetrics } from '../scripts/eval-pipeline.mjs';
import { buildExecutiveSummaryReport } from '../lib/agentic/reports.mjs';
import * as scopes from '../lib/agentic/nodes/rework-targets.mjs';
import * as verification from '../lib/agentic/nodes/acceptance.mjs';
import { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { hashAcceptanceScripts } from '../lib/agentic/acceptance.mjs';
import { HARNESS_SOURCE } from '../lib/agentic/acceptance/harness-source.mjs';
import { validateAcceptanceScript } from '../lib/agentic/acceptance/validation.mjs';

import { triageSuiteFailure } from '../lib/agentic/acceptance/triage.mjs';

const scenarios = () => import('../lib/agentic/acceptance/scenarios.mjs');
const recovery = { status: 'coding_partial_recovery' };
const attempts = [recovery, recovery, { status: 'failed', routedBy: 'api_test', candidateCommit: 'abc',
  http: { failures: [{ name: 'login', message: 'missing session' }] },
  triage: { classification: 'test_defect', summary: 'Bad cookie accessor' } }];

test('reports count calls by actual node and separate slice recovery from candidates', () => {
  const receipts = ['verification', 'review', 'review'].map(role => ({ role, phase: 'api_test' }));
  const row = extractRunMetrics({ result: { receipts, attempts, actualCodingMode: 'vertical_slices' },
    benchmark: { id: '02' }, preset: { name: 'full' } });
  assert.equal(row.nodeMetrics.api_test.calls, 3);
  assert.equal(row.attemptsCount, 1);
  assert.equal(row.partialRecoveries, 2);
  assert.equal(row.codingMode, 'vertical_slices');
  assert.equal(row.firstFailure.classification, 'test_defect');
  const md = buildExecutiveSummaryReport({ status: 'failed', phase: 'api_test', attempts });
  assert.match(md, /Bad cookie accessor/u);
  assert.match(md, /局部恢复 2/u);
});

test('archived snapshots count only the visible candidate and preserve skipped suites and node calls', () => {
  const nodeTraces = {
    coding: { attempt: 3, logs: [{ category: 'task_recovery' }, { category: 'task_recovery' }] },
    api_test: { status: 'failed', inputContext: { candidateCommit: 'abc' }, nodeMetrics: { calls: 3 },
      testSuite: { passed: 6, failed: 1, failures: [{ name: 'cookies', message: 'no cookie' }] } },
    e2e_test: { status: 'skipped', nodeMetrics: { calls: 0 } },
  };
  const row = extractRunMetrics({ result: { nodeTraces }, benchmark: { id: '02' }, preset: { name: 'full' } });
  assert.equal(row.attemptsCount, 1);
  assert.equal(row.partialRecoveries, 2);
  assert.equal(row.attemptsSource, 'last_node_snapshot');
  assert.equal(row.nodeMetrics.api_test.calls, 3);
  assert.equal(row.e2eTests.skipped, 1);
  assert.equal(row.firstFailure.node, 'api_test');
});

test('suite repair rounds are separate from one another and from review', () => {
  const state = verification.createAttemptVerification(null);
  const api = verification.suiteProgress(state, 'api_test');
  api.round += 1;
  assert.equal(verification.suiteProgress(state, 'e2e_test').round, 1);
  assert.equal(verification.suiteProgress(state, 'review').round, 1);
  assert.equal(verification.suiteProgress(state, 'api_test').round, 2);
});

const tasks = [
  { id: 'T1', requirementIds: ['R1'], writePaths: ['src/auth.mjs'], dependsOn: [] },
  { id: 'T2', requirementIds: ['R2'], writePaths: ['src/order.mjs'], dependsOn: ['T1'] },
  { id: 'T3', requirementIds: ['R3'], writePaths: ['public/ui.js'], dependsOn: ['T2'] },
];

test('write authority follows the owner, dependencies only determine retests', () => {
  const scope = scopes.reworkScope(tasks, { affectedTaskIds: ['T2'], affectedFiles: ['src/order.mjs'] });
  assert.deepEqual(scope.allowedWritePaths, ['src/order.mjs']);
  assert.deepEqual(scope.retestTaskIds, ['T2', 'T3']);
  const shared = tasks.map(t => ({ ...t, writePaths: [...t.writePaths, 'src/app.mjs'] }));
  const narrowed = scopes.reworkScope(shared, { affectedTaskIds: ['T1','T2','T3'], affectedFiles: ['src/app.mjs'] });
  assert.deepEqual(narrowed.allowedWritePaths, ['src/app.mjs']);
  assert.throws(() => scopes.reworkScope(tasks, { affectedTaskIds: [], affectedFiles: ['elsewhere'] }), /scope/u);
});

const checks = [
  { method: 'POST', path: '/api/approve', status: 200 },
  { method: 'POST', path: '/api/approve', status: 409 },
  { path: '/api/items', status: 200, equals: { stock: 1 } },
];
const tc = { id: 'TC-001', layer: 'api', reqIds: ['R2'], checks };

test('locked scenarios have stable digests, enforce contract and reject external routes', async () => {
  const { freezeScenarios, compileChecks } = await scenarios();
  const copy = structuredClone(tc);
  const plan = freezeScenarios([copy]);
  copy.checks[1].status = 200;
  assert.equal(plan[0].checks[1].status, 409);
  assert.notEqual(plan[0].hash, freezeScenarios([copy])[0].hash);
  assert.ok(validateAcceptanceScript(compileChecks(plan), 'http').ok);
  for (const path of ['//other.test', '/\\other.test', 'https://other.test']) {
    assert.throws(() => freezeScenarios([{ ...tc, checks: [{ path, status: 200 }] }]));
  }
  assert.throws(() => freezeScenarios([tc], { endpoints: [
    { method: 'POST', path: '/api/approve', responses: [{ status: 200 }] },
  ] }), /contract/u);
  assert.throws(() => freezeScenarios([{ ...tc, checks: [{ path: '/api/items/{item}', status: 200 }] }]), /identifier/u);
  plan[0].checks[1].status = 200;
  assert.throws(() => compileChecks(plan), /digest/u);
});

test('incremental checks select ready and related requirements only, defer unowned cases to final', async () => {
  const { freezeScenarios, readyScenarios } = await scenarios();
  const cases = freezeScenarios([tc, { ...tc, id: 'TC-002', reqIds: ['R1', 'R3'] }, { ...tc, id: 'TC-003', reqIds: ['unknown'] }]);
  assert.deepEqual(readyScenarios(cases, tasks, ['T1']), []);
  assert.deepEqual(readyScenarios(cases, tasks, ['T1','T2']).map(x => x.id), ['TC-001']);
  assert.deepEqual(readyScenarios(cases, tasks, ['T1','T2','T3']).map(x => x.id), ['TC-001','TC-002']);
});

test('platform tools assert cookies and stock, and require positive UI evidence', async () => {
  for (const fn of ['loginAs','createFixture','expectResponse','restartAndReconnect','waitForOutcome','captureEvidence']) {
    assert.ok(HARNESS_SOURCE.includes('function ' + fn + '('));
  }
  const { expectResponse, waitForOutcome } = await import('../lib/agentic/acceptance/platform-tools.mjs');
  const response = { status: 200, json: { stock: 1 }, setCookies: ['id=abc; Path=/; HttpOnly'] };
  const expected = { status: 200, cookie: { name: 'id', path: '/', httpOnly: true }, equals: { stock: 1 } };
  assert.equal(expectResponse(response, expected), response);
  assert.throws(() => expectResponse({ ...response, setCookies: ['id=abc; Path=/'] }, expected));
  assert.throws(() => expectResponse({ ...response, json: { stock: 0 } }, expected));
  const envelope = { kind: 'json_object', requiredKeys: ['stock'], additionalKeys: false };
  assert.throws(() => expectResponse({ ...response, json: {} }, { status: 200, envelope }), /missing/u);
  assert.throws(() => expectResponse({ ...response, json: { stock: 1, extra: 2 } }, { status: 200, envelope }), /Unexpected/u);
  let i = 0;
  const locator = { isVisible: () => true, innerText: () => ['', 'A B', 'A'][i++] };
  assert.equal(await waitForOutcome(locator, { includes: ['A'], excludes: ['B'] }), 'A');
  await assert.rejects(waitForOutcome(locator, { excludes: ['B'] }), /positive/u);
});

const files = [
  { path: 'src/app.mjs', content: 'export function createApp() { return {}; }' },
  { path: 'public/index.html', content: '<main>OK</main>' },
];

async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-reg-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

// A deterministic protocol fixture. Never imports or executes candidate source.
function fixture({ loseSession = false, stock = 1 } = {}) {
  let approved = false;
  return async () => {
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/login') res.setHeader('Set-Cookie', 'sid=fixture; HttpOnly; Path=/');
      if (req.url === '/me' && (loseSession || req.headers.cookie !== 'sid=fixture')) res.statusCode = 401;
      if (req.url === '/api/approve') {
        if (approved) res.statusCode = 409;
        approved = true;
      }
      res.end(JSON.stringify({ stock }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: 'http://127.0.0.1:' + server.address().port, async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { terminationConfirmed: true, sourceUnchanged: true };
    } };
  };
}

test('platform executes frozen checks in an isolated copy, catches lost sessions and wrong stock', async t => {
  const { freezeScenarios, runFrozenChecks } = await scenarios();
  const rootDir = await temporary(t);
  const plan = freezeScenarios([{ ...tc, checks: [
    { method: 'POST', path: '/login', login: 'user', status: 200, cookie: { name: 'sid', httpOnly: true, path: '/' } },
    { path: '/me', as: 'user', restart: true, status: 200 },
    ...checks.map(step => ({ ...step, as: 'user' })),
  ] }]);
  const run = options => runFrozenChecks({ rootDir, startRuntime: fixture(options), executable: null }, plan, files, 'final');
  const pass = await run();
  assert.equal(pass.ok, true);
  assert.equal(pass.sourceHash, computeSourceHash(files));
  await assert.rejects(run({ loseSession: true }), /step 2.*401/u);
  await assert.rejects(run({ stock: 0 }), /step 5.*stock/u);
  assert.deepEqual(await readdir(rootDir), []);
});

test('the final frozen gate records actual execution integrity and stops before test generation on wrong stock', async t => {
  const rootDir = await temporary(t);
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'Approve exactly once.', startRuntime: fixture({ stock: 0 }), useSandbox: false, executable: null,
    llmForRole: () => ({ chat() { assert.fail('no generation or repair on frozen failure'); } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  ctx.lastCoding = { status: 'completed', candidateCommit: 'a'.repeat(40), sourceHash: computeSourceHash(files), files };
  ctx.attemptNumber = 1;
  ctx.attemptVerification = verification.createAttemptVerification(null);
  ctx.specResult = { spec: { requirements: [{ id: 'R2' }] } };
  ctx.testCases = [tc];
  await apiTestNode.run(ctx);
  const [attempt] = ctx.attempts;
  assert.equal(attempt.routing, 'verification_failed');
  assert.equal(ctx.totalCalls, 0);
  assert.equal(ctx.terminalResult.phase, 'api_test');
  assert.equal(attempt.frozenChecks.sourceUnchanged, true);
  assert.equal(attempt.frozenChecks.terminationConfirmed, true);
  assert.match(attempt.frozenChecks.scriptHash, /^[a-f0-9]{64}$/u);
  assert.equal(attempt.http.scriptHash, attempt.frozenChecks.scriptHash);
  assert.equal(attempt.frozenChecks.sourceHash, ctx.lastCoding.sourceHash);
  assert.match(attempt.http.failures[0].message, /step 3.*stock/u);
  assert.deepEqual(attempt.http.failures[0].observations.map(item => item.status), [200, 409, 200]);
});

test('archive refuses stale proof and replays the frozen scenario on extracted sources', async t => {
  const { freezeScenarios, runFrozenChecks } = await scenarios();
  const rootDir = await temporary(t);
  const candidateCommit = 'c'.repeat(40);
  const sourceHash = computeSourceHash(files);
  const frozenChecks = await runFrozenChecks({
    rootDir, startRuntime: fixture(), executable: null, lastCoding: { candidateCommit },
  }, freezeScenarios([tc]), files, 'final');
  const scripts = hashAcceptanceScripts([
    'import test from "node:test";', 'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("[R2] item", async () => { const res = await requestJson("/api/items"); assert.equal(res.status, 200); });',
  ].join('\n'), '');
  const acceptance = {
    candidateCommit, sourceHash, frozenChecks, scripts, status: 'passed', routing: 'accepted', evidenceIndex: '# Evidence',
    execution: { http: { passed: 1, failed: 0, cases: [] }, browserSuite: { skipped: true }, skippedSuites: ['e2e_test'] },
    review: { verdict: 'pass', openBlockingIssues: 0, advisories: [] },
  };
  const inputs = { spec: {}, requirements: 'Approve once.', testCases: [tc], files, candidateCommit, acceptance };
  await assert.rejects(sealAgenticDeliveryArchive({ ...inputs, testCases: [{ ...tc, checks: checks.slice(0, 1) }] }), /stale/u);
  const { zipBytes, sha256 } = await sealAgenticDeliveryArchive(inputs);
  const replay = stock => verifyAgenticDeliveryArchive({
    zipBytes, expectedSha256: sha256, outputDir: rootDir, startRuntime: fixture({ stock }), executable: null, runBrowser: false,
  });
  const passed = await replay(1);
  assert.equal(passed.status, 'checks_passed_cold_start_skipped');
  assert.equal(passed.frozenChecks.scriptHash, frozenChecks.scriptHash);
  await assert.rejects(replay(0), /step 3.*stock/u);
});

test('a valid backend quote without an observed violation cannot assign UI filtering to the backend', async () => {
  const quote = files[0].content;
  const result = await triageSuiteFailure({ lastCoding: { files }, attemptVerification: { files, receipts: [] } }, {
    requirements: 'Support filtering by status.', candidateCommit: 'abc', sourceHash: 'def',
    llm: { chat: async () => ({ finishReason: 'stop', content: JSON.stringify({
      classification: 'code_defect', summary: 'Backend failed to filter', rationale: 'No filter', faultTarget: 'src/app.mjs',
      repairGuidance: 'Filter in SQL', evidence: { path: files[0].path, startLine: 1, endLine: 1, quote },
    }) }) },
  }, {
    id: 'e2e_test', scripts: { browserTestCode: 'assert.equal(text, "A")', httpTestCode: '' },
    suite: { failures: [{ name: 'filter', message: 'wrong list', observations: [{ action: 'click', visible: ['all'] }] }] },
  });
  assert.equal(result.classification, 'unverified_triage');
  assert.match(result.summary, /quote alone/u);
});

test('small plans generate each suite at its own node and retain successful API proof on browser generation failure', async t => {
  const rootDir = await temporary(t);
  const calls = [];
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'Display stock.', startRuntime: fixture(), useSandbox: false, executable: null,
    llmForRole: () => ({ async chat({ messages }) {
      const prompt = messages.at(-1).content;
      calls.push(prompt);
      if (calls.length === 1) return { content: [
        'import test from "node:test";', 'import assert from "node:assert/strict";',
        'import { requestJson } from "./harness.mjs";',
        'test("[REQ-001] stock", async () => { const res = await requestJson("/api/items"); assert.equal(res.json.stock, 1); });',
      ].join('\n'), finishReason: 'stop' };
      return { content: 'unparseable draft', finishReason: 'stop' };
    } }),
    launchBrowser() { assert.fail('invalid E2E must never be executed'); },
  });
  t.after(() => cleanupDeliveryContext(ctx));
  ctx.lastCoding = { status: 'completed', candidateCommit: 'a'.repeat(40), sourceHash: computeSourceHash(files), files };
  ctx.attemptNumber = 1;
  ctx.attemptVerification = verification.createAttemptVerification(null);
  ctx.specResult = { spec: { requirements: [{ id: 'REQ-001' }] } };
  await apiTestNode.run(ctx);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /Generate ONLY httpTestCode/u);
  const digest = ctx.attemptVerification.scripts.httpHash;
  assert.equal(ctx.attemptVerification.scripts.browserTestCode, '');
  await e2eTestNode.run(ctx);
  assert.match(calls[1], /Generate ONLY browserTestCode/u);
  assert.equal(ctx.terminalResult.phase, 'e2e_test');
  assert.equal(ctx.attempts[0].http.passed, 1);
  assert.equal(ctx.attempts[0].http.scriptHash, digest);
});
