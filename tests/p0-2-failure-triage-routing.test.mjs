import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { computeSourceHash } from '../lib/agentic/coder.mjs';
import { launchEdgeBrowser } from '../lib/agentic/acceptance/runner.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { resolveReworkTargets } from '../lib/agentic/nodes/rework-targets.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { readProjectFiles } from '../lib/runtime/project-files.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const REQUIREMENTS = 'GET /api/status returns ready and displayName. Show the student display name on a responsive page.';
const SOURCE = [
  'export async function createApp() {',
  '  return { async handle(route) {',
  '    if (route !== "/api/status") return { status: 404, headers: {}, body: "" };',
  '    return { status: 200, headers: { "content-type": "application/json" }, body: \'{"ready":true,"displayName":"学生张三"}\' };',
  '  }, close() {} };',
  '}',
].join('\n');
const HTML = '<main data-testid="student-name">学生张三</main>';
const BAD_HTML = HTML.replace('学生张三', 'Unknown');
const HTTP_FRAGMENT = [
  'test("GET /api/status includes the student display name [REQ-001]", async () => {',
  '  const response = await requestJson("/api/status");',
  '  assert.equal(response.status, 200);',
  '  assert.equal(response.json.ready, true);',
  '  assert.equal(response.json.displayName, "学生张三");',
  '});',
].join('\n');
const HTTP_PREAMBLE = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
].join('\n');
const HTTP = HTTP_PREAMBLE + '\n' + HTTP_FRAGMENT;
const WRONG_FIELD = HTTP_FRAGMENT.replace('response.json.displayName', 'response.json.username');
const BROWSER_PREAMBLE = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { openPage, closeAllPages, restartApp } from "./harness.mjs";',
].join('\n');
const BROWSER_FRAGMENT = [
  'test("shows the student display name [REQ-001]", async () => {',
  '  try {',
  '    const desktop = await openPage({ viewport: "desktop" });',
  '    const mobile = await openPage({ viewport: "mobile" });',
  '    assert.match(await desktop.page.getByTestId("student-name").textContent(), /学生张三/u);',
  '    assert.match(await mobile.page.getByTestId("student-name").textContent(), /学生张三/u);',
  '  } finally { await closeAllPages(); }',
  '});',
].join('\n');
const WRONG_NAME = BROWSER_FRAGMENT.replaceAll('/学生张三/u', '/student1/u');
const OLD_PORT = BROWSER_FRAGMENT.replace('    const mobile', '    await restartApp();\n    await desktop.page.reload();\n    const mobile');
const NEW_PORT = OLD_PORT.replace('await desktop.page.reload();', 'const reopened = await openPage({ viewport: "desktop" });')
  .replace('await desktop.page.getByTestId', 'await reopened.page.getByTestId');
const LOCKED_BROWSER = BROWSER_FRAGMENT.replace('shows the student display name', 'keeps the accessible student label');
const browserCode = (fragment = BROWSER_FRAGMENT, locked = '') => [BROWSER_PREAMBLE, fragment, locked].filter(Boolean).join('\n');

function runtimeFor(observed) {
  return async ({ workspace }) => {
    if (path.basename(workspace).startsWith('agentic-verify-')) {
      observed.runs.push({ workspace, sourceHash: computeSourceHash(await readProjectFiles(workspace)) });
    }
    const { createApp } = await import(pathToFileURL(path.join(workspace, 'src/app.mjs')).href + '?run=' + Math.random());
    const candidate = await createApp();
    const html = await readFile(path.join(workspace, 'public/index.html'), 'utf8');
    const server = createServer(async (req, res) => {
      const response = req.url === '/api/status'
        ? await candidate.handle(req.url)
        : { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: html };
      res.writeHead(response.status, response.headers);
      res.end(response.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: 'http://127.0.0.1:' + server.address().port,
      async stop() {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await candidate.close();
        return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
      },
    };
  };
}

function codingResponse(html) {
  return {
    content: '', finishReason: 'tool_calls', toolCalls: [
      { id: 'api', name: 'write_file', arguments: { path: 'src/app.mjs', content: SOURCE } },
      { id: 'page', name: 'write_file', arguments: { path: 'public/index.html', content: html } },
      { id: 'done', name: 'finish', arguments: { summary: 'Implemented status page', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', SOURCE) } },
    ],
  };
}

function modelFor(options, observed) {
  return role => ({
    async chat(request) {
      const { purpose, messages } = request;
      const attempt = observed.attempt;
      observed.calls.push({ ...request, attempt, role });
      if (role === 'coding') return codingResponse(attempt === 1 ? options.html ?? HTML : HTML);
      const review = { verdict: 'pass', checklist: buildValidReviewChecklist(), issues: [] };
      const scripts = { httpTestCode: options.http ?? HTTP, browserTestCode: options.browser ?? browserCode() };
      const responses = {
        spec: () => ({ title: 'Student status', requirements: [{ id: 'REQ-001', title: 'Status and heading', detail: options.specDetail ?? REQUIREMENTS }] }),
        review: () => purpose === 'triage_suite_failure' ? options.triage : review,
        verification: () => purpose.endsWith('_fragment_repair')
          ? { fragmentCode: options.fragment, httpTestCode: 'must never replace the other suite' }
          : scripts,
      };
      assert.ok(responses[role], 'Unexpected model call ' + role + '/' + purpose);
      assert.ok(messages.length);
      return { content: JSON.stringify(responses[role]()), finishReason: 'stop' };
    },
  });
}

async function deliver(t, options = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'p02-triage-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10 }));
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId: 'triage', executionMode: 'greenfield' });
  for (const node of workflowGraph.nodes) node.enabled = !['meeting', 'design_review', ...(options.disabled ?? [])].includes(node.id);
  const observed = { attempt: 0, calls: [], runs: [], settled: [], execution: [] };
  const result = await runAgenticDelivery({
    rootDir, requirements: options.requirements ?? REQUIREMENTS, workflowTemplate: 'fast', workflowGraph,
    executable: null, useSandbox: false, coldStartCheck: false, verifyArchive: false,
    budget: { maxCoderTurnsPerAttempt: 3, maxTestRoundsPerCandidate: options.rounds ?? 3 },
    startRuntime: runtimeFor(observed), launchBrowser: options.launchBrowser ?? launchEdgeBrowser,
    llmForRole: modelFor(options, observed),
    onProgress(event) {
      if (event.phase === 'coding') observed.attempt = event.attempt;
      if (event.phase === 'attempt_settled') observed.settled.push(event);
      if (event.phase === 'execute_tests') observed.execution.push([event.nodeId, event.round]);
    },
  });
  return { result, ...observed };
}

function diagnose(classification, rationale, extra = {}) {
  return { classification, summary: rationale, rationale, faultTarget: '', evidence: null, repairGuidance: rationale, ...extra };
}

const displayDiagnosis = diagnose('test_defect', 'Check the displayName 学生张三 instead of the login identifier student1.', {
  faultTarget: 'getByTestId("student-name")',
});
const apiDiagnosis = diagnose('test_defect', 'Read the required displayName field instead of username.');
const triageCalls = observed => observed.calls.filter(call => call.purpose === 'triage_suite_failure');
const codingCalls = observed => observed.calls.filter(call => call.role === 'coding');

function assertSingleCandidate(observed, classification, repairs) {
  const { result } = observed;
  assert.equal(codingCalls(observed).length, 1);
  assert.equal(result.attempts.length, 1);
  const [attempt] = result.attempts;
  const { triage } = attempt;
  assert.equal(triage.classification, classification, JSON.stringify(triage.triageHistory));
  assert.equal(triage.candidateCommit, attempt.candidateCommit);
  assert.equal(triage.sourceHash, attempt.sourceHash);
  assert.equal(triage.sameCandidateTestRepairs, repairs, JSON.stringify(triage.triageHistory));
  assert.ok(observed.runs.every(run => run.sourceHash === attempt.sourceHash));
  assert.equal(new Set(observed.runs.map(run => run.workspace)).size, 1);
  const traces = result.nodeTraces[triage.nodeId].logs.filter(log => log.category === 'failure_triage');
  assert.ok(traces.some(log => JSON.parse(log.detail).classification === classification));
  return attempt;
}

function assertRepairedDelivery(observed, suite) {
  const { result } = observed;
  const attempt = assertSingleCandidate(observed, 'test_defect', 1);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(attempt.routing, 'accepted');
  assert.equal(attempt.review.verdict, 'pass');
  assert.equal(attempt.http.failed + attempt.browser.failed, 0);
  const repairs = observed.calls.filter(call => call.purpose.endsWith('_fragment_repair'));
  assert.deepEqual(repairs.map(call => call.purpose), ['generate_' + suite + '_fragment_repair']);
  assert.match(repairs[0].messages[1].content, /"repairGuidance"/u);
  assert.ok(Number.isInteger(attempt.triage.failingTestExcerpt.line));
  return attempt;
}

test('display name mismatch repairs only the failed browser fragment on the same candidate', async t => {
  const observed = await deliver(t, { browser: browserCode(WRONG_NAME, LOCKED_BROWSER), fragment: BROWSER_FRAGMENT, triage: displayDiagnosis });
  const attempt = assertRepairedDelivery(observed, 'browser');
  assert.equal(attempt.browser.passed, 2);
  assert.deepEqual(observed.execution, [['api_test', 1], ['e2e_test', 1], ['e2e_test', 2]]);
  const [call] = triageCalls(observed);
  assert.equal(triageCalls(observed).length, 1);
  assert.equal(call.role, 'review');
  assert.equal(call.jsonMode, true);
  assert.equal(call.maxOutputTokens, 8192);
  const payload = JSON.parse(call.messages[1].content);
  assert.equal(payload.requirements, REQUIREMENTS);
  assert.equal(payload.spec.requirements[0].id, 'REQ-001');
  assert.deepEqual(payload.testCases, []);
  assert.equal(payload.testPlan, null);
  assert.match(payload.failingTestExcerpt.content, /\d+ \| .*student1/u);
  assert.match(payload.firstFailure.message, /学生张三/u);
  assert.ok(payload.candidateFiles.some(file => file.path === 'public/index.html'));
  const artifacts = observed.settled[0].artifacts;
  assert.equal(artifacts.find(item => item.name === 'http-tests-r1.test.mjs').content, HTTP);
  assert.equal(artifacts.find(item => item.name === 'e2e-tests-r1.test.mjs').content, browserCode(BROWSER_FRAGMENT, LOCKED_BROWSER));
});

test('restartApp followed by reload is triaged deterministically and repaired on the same candidate', async t => {
  const observed = await deliver(t, { browser: browserCode(OLD_PORT), fragment: NEW_PORT });
  const attempt = assertRepairedDelivery(observed, 'browser');
  assert.equal(triageCalls(observed).length, 0);
  assert.equal(attempt.triage.method, 'deterministic');
  assert.match(attempt.triage.failure.message, /page\.reload: net::ERR_CONNECTION_REFUSED/u);
  assert.deepEqual(observed.execution, [['api_test', 1], ['e2e_test', 1], ['e2e_test', 2]]);
});

test('wrong response field repairs only the HTTP fragment before browser and review', async t => {
  const observed = await deliver(t, { http: HTTP_PREAMBLE + '\n' + WRONG_FIELD, fragment: HTTP_FRAGMENT, triage: apiDiagnosis });
  assertRepairedDelivery(observed, 'http');
  assert.deepEqual(observed.execution, [['api_test', 1], ['api_test', 2], ['e2e_test', 2]]);
  assert.equal(triageCalls(observed).length, 1);
  assert.equal(observed.settled[0].artifacts.find(item => item.name === 'e2e-tests-r1.test.mjs').content, browserCode());
});

test('un-awaited requestJson Promise is a deterministic HTTP-script defect', async t => {
  const unawaited = HTTP.replace('await requestJson', 'requestJson');
  const observed = await deliver(t, { http: unawaited, fragment: HTTP_FRAGMENT, disabled: ['e2e_test'] });
  const attempt = assertRepairedDelivery(observed, 'http');
  assert.equal(attempt.triage.method, 'deterministic');
  assert.equal(triageCalls(observed).length, 0);
  assert.deepEqual(observed.execution, [['api_test', 1], ['api_test', 2]]);
});

test('verified model evidence and test-id target route code repair to the owning task', async t => {
  const observed = await deliver(t, { html: BAD_HTML, triage: diagnose('code_defect', 'The student element renders Unknown instead of displayName.', {
    faultTarget: 'getByTestId("student-name")',
    evidence: { path: 'public/index.html', startLine: 1, endLine: 1, quote: BAD_HTML },
  }) });
  const { result } = observed;
  assert.equal(result.status, 'completed', result.error + '\n' + triageCalls(observed)[0]?.messages[1].content);
  assert.deepEqual(result.attempts.map(attempt => attempt.routing), ['rework_code', 'accepted']);
  assert.equal(codingCalls(observed).length, 2);
  assert.equal(triageCalls(observed).length, 1);
  assert.notEqual(result.attempts[0].candidateCommit, result.attempts[1].candidateCommit);
  const feedback = result.nodeTraces.coding.inputContext.reworkFeedback;
  assert.equal(feedback.triage.evidence.status, 'verified');
  assert.equal(feedback.triage.evidence.candidateCommit, result.attempts[0].candidateCommit);
  assert.deepEqual(feedback.affectedFiles, ['public/index.html']);
  assert.deepEqual(feedback.affectedTaskIds, ['TASK-003']);
});

test('selector-only references map to their owning public files instead of the suite fallback domain', () => {
  const ctx = {
    lastCoding: { files: [
      { path: 'public/student.html', content: '<main id=student-heading data-testid="student-name">学生张三</main>' },
      { path: 'public/other.html', content: '<main data-id="student-heading">Other</main>' },
    ] },
    taskPlan: { tasks: [{ id: 'student', writePaths: ['public/student.html'] }, { id: 'other', writePaths: ['public/other.html'] }] },
  };
  assert.deepEqual(resolveReworkTargets(ctx, 'e2e_test', [{ message: 'waiting for getByTestId("student-name")' }]),
    { affectedFiles: ['public/student.html'], affectedTaskIds: ['student'] });
  assert.deepEqual(resolveReworkTargets(ctx, 'e2e_test', [], { faultTarget: '[data-testid="student-name"]' }),
    { affectedFiles: ['public/student.html'], affectedTaskIds: ['student'] });
  assert.deepEqual(resolveReworkTargets(ctx, 'e2e_test', [], { faultTarget: '#student-heading' }),
    { affectedFiles: ['public/student.html'], affectedTaskIds: ['student'] });
});

test('even an exact quote from a candidate-owned test cannot authorize Coding rework', async () => {
  const { triageSuiteFailure } = await import('../lib/agentic/acceptance/triage.mjs');
  const files = [{ path: 'tests/check.test.mjs', content: 'assert.equal(result, 42);' }];
  const evidence = { path: files[0].path, startLine: 1, endLine: 1, quote: files[0].content };
  const diagnosis = diagnose('code_defect', 'Claimed candidate code defect.', { evidence });
  const triage = await triageSuiteFailure({ lastCoding: { files }, attemptVerification: { files } }, {
    requirements: REQUIREMENTS, candidateCommit: 'candidate', sourceHash: 'hash',
    llm: { async chat() { return { content: JSON.stringify(diagnosis) }; } },
  }, {
    id: 'api_test', scripts: { httpTestCode: HTTP, browserTestCode: browserCode() },
    suite: { failures: [{ name: 'one failure', message: 'unexpected result' }] },
  });
  assert.equal(triage.classification, 'unverified_triage');
  assert.equal(triage.evidence.reason, 'source_not_unique');
});

for (const [label, padding, expectedRange, frame] of [
  ['a file that fits', '', [1, 140]],
  ['an oversized file by failure tokens', 'x'.repeat(210), [60, 140]],
  ['an oversized file by stack frame', 'x'.repeat(210), [65, 140], 'at src/service.mjs:105:8'],
]) {
  test('model triage can cite line 100 in ' + label + ' and records its prompt trace', async () => {
    const { triageSuiteFailure } = await import('../lib/agentic/acceptance/triage.mjs');
    const id = 'api_test';
    const path = 'src/service.mjs';
    const quote = '    return { displayName: account.login };';
    const lines = Array.from({ length: 140 }, (_, index) => '// implementation line ' + (index + 1) + padding);
    lines[0] = 'register("/api/health");';
    lines[95] = 'register("/api/status", () => {';
    lines[99] = quote;
    lines[100] = '});';
    const files = [
      { path: 'src/secondary.mjs', content: '// unrelated helper\n'.repeat(1000) },
      { path, content: lines.join('\r\n') },
    ];
    const expected = diagnose('code_defect', 'The status route exposes the login as the display name.', {
      evidence: { path, startLine: 100, endLine: 100, quote },
    });
    const responsePreview = JSON.stringify(expected);
    const tracer = createPipelineTracer();
    const receipt = { model: 'triage-fixture', durationMs: 10, inputTokens: 100, outputTokens: 20 };
    const triage = await triageSuiteFailure({
      lastCoding: { files }, attemptVerification: { files, receipts: [] },
    }, {
      requirements: REQUIREMENTS, candidateCommit: 'candidate', sourceHash: 'hash', tracer,
      llm: { async chat({ messages }) {
        const { candidateFiles } = JSON.parse(messages[1].content);
        assert.equal(candidateFiles[0].path, path);
        const { excerpt } = candidateFiles[0];
        assert.deepEqual([excerpt.startLine, excerpt.endLine], expectedRange);
        assert.equal(excerpt.content.split('\n').find(line => line.startsWith('100: ')), '100: ' + quote);
        assert.ok(candidateFiles.reduce((size, file) => size + file.excerpt.content.length, 0) <= 24_000);
        return { content: responsePreview, receipt };
      } },
    }, {
      id, scripts: { httpTestCode: HTTP, browserTestCode: browserCode() },
      suite: { failures: [{
        name: 'GET /api/status', message: 'displayName did not match', stack: [frame, 'at http.test.mjs:8:3'].filter(Boolean).join('\n'),
      }] },
    });
    assert.equal(triage.classification, 'code_defect', triage.repairGuidance);
    assert.equal(triage.evidence.status, 'verified');
    assert.equal(triage.evidence.startLine, 100);
    assert.equal(triage.evidence.quote, quote);
    const [trace] = tracer.snapshot()[id].promptsSent;
    assert.equal(trace.role, 'review');
    assert.equal(trace.purpose, 'triage_suite_failure');
    assert.equal(trace.model, receipt.model);
    assert.equal(trace.durationMs, receipt.durationMs);
    assert.equal(trace.inputTokens, receipt.inputTokens);
    assert.equal(trace.outputTokens, receipt.outputTokens);
    assert.equal(trace.responsePreview, responsePreview);
    assert.match(trace.systemPrompt, /omit the.*N: .*prefix/iu);
    assert.ok(trace.userPrompt.includes('100: ' + quote));
  });
}

for (const [label, evidence, reason] of [
  ['fabricated source', { path: 'src/app.mjs', startLine: 4, endLine: 4, quote: 'fake source' }, 'quote_mismatch'],
  ['actual line in a test script', { path: 'http.test.mjs', startLine: 8, endLine: 8, quote: WRONG_FIELD.split('\n')[4] }, 'source_not_unique'],
]) {
  test('refuses claimed code defect with ' + label, async t => {
    const observed = await deliver(t, { http: HTTP_PREAMBLE + '\n' + WRONG_FIELD, triage: diagnose('code_defect', 'Claimed defect.', { evidence }) });
    const attempt = assertSingleCandidate(observed, 'unverified_triage', 0);
    assert.equal(attempt.triage.evidence.reason, reason);
    assert.equal(observed.result.routing, 'verification_failed');
    assert.equal(triageCalls(observed).length, 1);
    assert.equal(observed.result.nodeTraces.review.status, 'skipped');
  });
}

test('frozen contract contradiction settles without another Coding attempt', async t => {
  const observed = await deliver(t, {
    requirements: 'GET /api/status must return 202 and include a displayName.',
    specDetail: 'GET /api/status returns 200 with displayName.',
    http: HTTP.replace('response.status, 200', 'response.status, 202'),
    triage: diagnose('contract_conflict', 'The raw requirement and the frozen interface disagree on 202 versus 200.'),
  });
  assertSingleCandidate(observed, 'contract_conflict', 0);
  assert.equal(observed.result.routing, 'contract_conflict');
  assert.equal(triageCalls(observed).length, 1);
  assert.equal(observed.result.nodeTraces.review.status, 'skipped');
});

test('browser executable failure settles deterministically without another Coding attempt', async t => {
  const observed = await deliver(t, {
    launchBrowser() { throw new Error("browserType.launchServer: Executable doesn't exist"); },
  });
  const attempt = assertSingleCandidate(observed, 'environment_fault', 0);
  assert.equal(attempt.triage.method, 'deterministic');
  assert.equal(observed.result.routing, 'environment_fault');
  assert.equal(triageCalls(observed).length, 0);
  assert.equal(observed.result.nodeTraces.review.status, 'skipped');
});

test('fragment repair cannot drop an assertion from the failing test', async t => {
  const observed = await deliver(t, {
    http: HTTP_PREAMBLE + '\n' + WRONG_FIELD,
    fragment: HTTP_FRAGMENT.replace('  assert.equal(response.json.displayName, "学生张三");\n', ''),
    triage: apiDiagnosis,
  });
  assertSingleCandidate(observed, 'test_defect', 1);
  assert.equal(observed.result.routing, 'verification_blocked');
  assert.match(observed.result.error, /dropped a test or assertions/u);
  assert.deepEqual(observed.execution, [['api_test', 1]]);
});

for (const [rounds, repairs, routing] of [[1, 0, 'verification_failed'], [3, 1, 'stalled']]) {
  test('same-candidate test defect stops with ' + routing, async t => {
    const observed = await deliver(t, { http: HTTP_PREAMBLE + '\n' + WRONG_FIELD, fragment: WRONG_FIELD, triage: apiDiagnosis, rounds });
    const attempt = assertSingleCandidate(observed, 'test_defect', repairs);
    assert.equal(observed.result.routing, routing);
    assert.equal(attempt.triage.triageHistory.length, repairs + 1);
    assert.equal(triageCalls(observed).length, 1);
    assert.equal(observed.execution.length, repairs + 1);
    assert.equal(observed.result.nodeTraces.review.status, 'skipped');
  });
}

for (const [name, message, line] of [
  ['uncaught page error', 'Unexpected uncaught page errors: ReferenceError: missing is not defined\n    at http://127.0.0.1:8000/:2:3', 'missing();'],
  ['CSP error', 'Unexpected console errors: Refused to execute inline script due to Content Security Policy (http://127.0.0.1:8000/:2:3)', 'doSomething();'],
]) {
  test('triage verifies the candidate source location for an ' + name, async () => {
    const { triageSuiteFailure } = await import('../lib/agentic/acceptance/triage.mjs');
    const files = [{ path: 'public/index.html', content: '<script>\n' + line + '\n</script>' }];
    const ctx = { lastCoding: { files }, attemptVerification: { files } };
    const triage = await triageSuiteFailure(ctx, {
      requirements: REQUIREMENTS, candidateCommit: 'candidate', sourceHash: 'hash',
      llm: { chat() { assert.fail('Deterministic browser evidence should suffice'); } },
    }, {
      id: 'e2e_test', scripts: { httpTestCode: HTTP, browserTestCode: browserCode() },
      suite: { failures: [{ name, message, stack: 'at browser.test.mjs:8:12' }] },
    });
    assert.equal(triage.classification, 'code_defect');
    assert.equal(triage.method, 'deterministic');
    assert.equal(triage.evidence.status, 'verified');
    assert.equal(triage.evidence.path, 'public/index.html');
    assert.equal(triage.evidence.startLine, 2);
    assert.equal(triage.evidence.quote, line);
  });
}

test('model triage deterministically relocates shifted endLine and blank-line differences without extra model calls', async () => {
  const { triageSuiteFailure } = await import('../lib/agentic/acceptance/triage.mjs');
  const appSource = [
    'export function createApp(db) {',
    '  return {',
    '    async handle(request) {',
    '      if (request.pathname === "/api/requests" && request.method === "GET") {',
    '        const user = getSessionUser(request);',
    '        if (!user) return { status: 401, body: "{}" };',
    '',
    '        const stmt = db.prepare("SELECT * FROM requests ORDER BY id DESC");',
    '        const requests = stmt.all();',
    '        return { status: 200, body: JSON.stringify({ requests }) };',
    '      }',
    '      return { status: 404, body: "{}" };',
    '    },',
    '  };',
    '}',
  ].join('\n');
  const files = [{ path: 'src/app.mjs', content: appSource }];
  const ctx = { lastCoding: { files }, attemptVerification: { files, receipts: [] } };
  let calls = 0;
  const quoteWithoutBlank = [
    '      if (request.pathname === "/api/requests" && request.method === "GET") {',
    '        const user = getSessionUser(request);',
    '        if (!user) return { status: 401, body: "{}" };',
    '        const stmt = db.prepare("SELECT * FROM requests ORDER BY id DESC");',
    '        const requests = stmt.all();',
    '        return { status: 200, body: JSON.stringify({ requests }) };',
    '      }',
  ].join('\n');
  const triage = await triageSuiteFailure(ctx, {
    requirements: 'GET /api/requests must filter by status query parameter.',
    candidateCommit: 'cand-1',
    sourceHash: 'hash-1',
    llm: {
      async chat() {
        calls += 1;
        return {
          finishReason: 'stop',
          content: JSON.stringify({
            classification: 'code_defect',
            summary: 'GET /api/requests ignores status filter.',
            rationale: 'Missing WHERE status = ? clause.',
            faultTarget: 'src/app.mjs',
            repairGuidance: 'Filter requests by status query param.',
            evidence: { path: 'src/app.mjs', startLine: 4, endLine: 12, quote: quoteWithoutBlank },
          }),
        };
      },
    },
  }, {
    id: 'e2e_test',
    scripts: { httpTestCode: HTTP, browserTestCode: browserCode(), browserHash: 'bhash' },
    suite: { failures: [{ name: 'filter', message: 'Expected pending item to be filtered out', stack: 'at browser.test.mjs:8:12' }] },
  });
  assert.equal(calls, 1);
  assert.equal(triage.classification, 'code_defect');
  assert.equal(triage.evidence.status, 'verified');
  assert.equal(triage.evidence.startLine, 4);
  assert.equal(triage.evidence.endLine, 11);
  assert.match(triage.evidence.quote, /SELECT \* FROM requests/u);
});

test('model triage runs one bounded evidence alignment retry when quote has real overlapping lines with ellipsis', async () => {
  const { triageSuiteFailure } = await import('../lib/agentic/acceptance/triage.mjs');
  const appSource = [
    'export function handleRequests(db, request) {',
    '  if (request.pathname === "/api/requests" && request.method === "GET") {',
    '    const rows = db.prepare("SELECT * FROM requests ORDER BY id DESC").all();',
    '    return { status: 200, body: JSON.stringify({ requests: rows }) };',
    '  }',
    '  return { status: 404, body: "{}" };',
    '}',
  ].join('\n');
  const files = [{ path: 'src/app.mjs', content: appSource }];
  const ctx = { lastCoding: { files }, attemptVerification: { files, receipts: [] } };
  const purposes = [];
  const triage = await triageSuiteFailure(ctx, {
    requirements: 'GET /api/requests must filter by status query parameter.',
    candidateCommit: 'cand-2',
    sourceHash: 'hash-2',
    llm: {
      async chat({ purpose, messages }) {
        purposes.push(purpose);
        if (purposes.length === 1) {
          return {
            finishReason: 'stop',
            content: JSON.stringify({
              classification: 'code_defect',
              summary: 'GET /api/requests ignores status filter.',
              rationale: 'Missing WHERE clause.',
              faultTarget: 'src/app.mjs',
              repairGuidance: 'Filter by status.',
              evidence: {
                path: 'src/app.mjs',
                startLine: 2,
                endLine: 4,
                quote: '  if (request.pathname === "/api/requests" && request.method === "GET") {\n  ...\n  }',
              },
            }),
          };
        }
        assert.match(messages.at(-1).content, /3:     const rows = db\.prepare/u);
        return {
          finishReason: 'stop',
          content: JSON.stringify({
            classification: 'code_defect',
            summary: 'GET /api/requests ignores status filter.',
            rationale: 'Missing WHERE clause.',
            faultTarget: 'src/app.mjs',
            repairGuidance: 'Filter by status.',
            evidence: {
              path: 'src/app.mjs',
              startLine: 3,
              endLine: 3,
              quote: '    const rows = db.prepare("SELECT * FROM requests ORDER BY id DESC").all();',
            },
          }),
        };
      },
    },
  }, {
    id: 'e2e_test',
    scripts: { httpTestCode: HTTP, browserTestCode: browserCode(), browserHash: 'bhash' },
    suite: { failures: [{ name: 'filter', message: 'Expected pending item to be filtered out', stack: 'at browser.test.mjs:8:12' }] },
  });
  assert.deepEqual(purposes, ['triage_suite_failure', 'triage_suite_failure_evidence_retry']);
  assert.equal(triage.classification, 'code_defect');
  assert.equal(triage.evidence.status, 'verified');
  assert.equal(triage.evidence.startLine, 3);
  assert.equal(triage.evidence.endLine, 3);
});

test('triage deterministically classifies setCookies map indexing as test_defect without invoking LLM', async () => {
  const { triageSuiteFailure } = await import('../lib/agentic/acceptance/triage.mjs');
  const files = [{ path: 'src/app.mjs', content: 'export const ok = true;\n' }];
  const ctx = { lastCoding: { files }, attemptVerification: { files, receipts: [] } };
  const scriptWithBracket = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("[TC-001][REQ-001] login cookie", async () => {',
    '  const studentRes = await requestJson("/api/auth/login", { method: "POST" });',
    '  assert.ok(studentRes.setCookies["app_session"]);',
    '});',
  ].join('\n');
  const triage = await triageSuiteFailure(ctx, {
    requirements: 'Login must set HttpOnly app_session cookie.',
    candidateCommit: 'cand-cookie',
    sourceHash: 'hash-cookie',
    llm: { chat() { assert.fail('setCookies map indexing should be triaged deterministically'); } },
  }, {
    id: 'api_test',
    scripts: { httpTestCode: scriptWithBracket, browserTestCode: '', httpHash: 'hhash' },
    suite: {
      failures: [{
        name: '[TC-001][REQ-001] login cookie',
        message: "The expression evaluated to a falsy value:\n\n  assert.ok(studentRes.setCookies['app_session'])\n",
        stack: 'at TestContext.<anonymous> (http.test.mjs:6:10)',
      }],
    },
  });
  assert.equal(triage.method, 'deterministic');
  assert.equal(triage.classification, 'test_defect');
  assert.match(triage.summary, /string\[\] array/u);

  let modelCalled = false;
  const scriptWithArrayMethod = scriptWithBracket.replace('studentRes.setCookies["app_session"]', 'studentRes.setCookies.some(c => c.startsWith("app_session="))');
  await triageSuiteFailure(ctx, {
    requirements: 'Login must set HttpOnly app_session cookie.',
    candidateCommit: 'cand-cookie',
    sourceHash: 'hash-cookie',
    llm: {
      async chat() {
        modelCalled = true;
        return {
          finishReason: 'stop',
          content: JSON.stringify({
            classification: 'test_defect', summary: 'model checked', rationale: 'model checked',
            faultTarget: 'http.test.mjs', repairGuidance: 'keep checking', evidence: null,
          }),
        };
      },
    },
  }, {
    id: 'api_test',
    scripts: { httpTestCode: scriptWithArrayMethod, browserTestCode: '', httpHash: 'hhash' },
    suite: {
      failures: [{
        name: '[TC-001][REQ-001] login cookie',
        message: 'The expression evaluated to a falsy value:\n\n  assert.ok(studentRes.setCookies.some(c => c.startsWith("app_session=")))\n',
        stack: 'at TestContext.<anonymous> (http.test.mjs:6:10)',
      }],
    },
  });
  assert.equal(modelCalled, true);
});
