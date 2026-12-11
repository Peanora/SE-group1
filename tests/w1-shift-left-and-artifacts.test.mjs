import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateAcceptanceScripts, hashAcceptanceScripts, runAgenticAcceptance, runAcceptanceSuiteOnWorkspace } from '../lib/agentic/acceptance.mjs';
import { assertNoScriptRelaxation, validateAcceptanceScript } from '../lib/agentic/acceptance/validation.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { sealAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { designReviewNode } from '../lib/agentic/nodes/design-review.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { createAgenticRouter } from '../lib/server/routes-agentic.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const IMPORTS = 'import test from "node:test"; import assert from "node:assert/strict";';
const CANDIDATE = [
  { path: 'src/app.mjs', content: 'export async function createApp() { return { handle() { return { status: 200 }; } }; }' },
];
const COMMIT = 'a'.repeat(40);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/3xkAAAAASUVORK5CYII=', 'base64');
const artifactMap = tracer => new Map(tracer.listArtifacts().map(item => [item.name, item]));
const padded = value => String(value).padStart(3, '0');

async function tempWorkspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-w1-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

async function localRuntime() {
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/api/status' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ready: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}

function modelResponse(value) {
  return { content: JSON.stringify(value), finishReason: 'stop', toolCalls: [] };
}

test('design_review freezes structured test cases before reporting readiness for coding', async () => {
  const tracer = createPipelineTracer();
  let ready;
  const plan = {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', scenario: 'Read status', viewport: 'api', expectedResult: 'HTTP 200' },
      { id: 'TM-002', reqId: 'REQ-002', scenario: 'Read status on mobile', viewport: 'mobile', expectedResult: 'Ready is visible' },
      { id: 'TM-003', reqId: 'REQ-999', scenario: 'Unspecified function', viewport: 'api', expectedResult: 'Ignore' },
    ],
    testCases: [
      { id: 'TC-900', reqIds: ['REQ-001'], matrixId: 'TM-001', layer: 'api', title: ' Status ',
        preconditions: [' Start app '], steps: [' GET /api/status '], expectedResult: 'HTTP 200', priority: 'P0' },
      { id: 'TC-901', reqIds: ['REQ-002', 'REQ-999'], matrixId: 'TM-002', layer: 'e2e', title: 'Unknown requirement',
        steps: ['Open page'], expectedResult: 'Visible', priority: 'P1' },
    ],
  };
  const ctx = {
    tracer,
    runDesignReview: true,
    specResult: { spec: { title: 'Status', requirements: [{ id: 'REQ-001' }, { id: 'REQ-002' }], uiFlows: ['View status on mobile'] } },
    taskPlan: { tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001', 'REQ-002'], writePaths: ['src/app.mjs'] }] },
    effectiveRequirements: 'Check status by HTTP and on mobile.',
    guardedLlm: () => ({ chat: async ({ purpose }) => modelResponse(
      purpose === 'design_review_gate' ? { verdict: 'pass', testPlan: plan } : { verdict: 'pass', findings: [] },
    ) }),
    onProgress(event) {
      if (event.phase === 'design_review_ready') ready = event;
    },
    needsHumanGate: () => false,
  };
  await designReviewNode.run(ctx);
  const artifact = ready.artifacts.find(item => item.name === 'test-cases.json');
  assert.equal(artifact.nodeId, 'design_review');
  assert.equal(artifact.stageId, 'review');
  assert.equal(artifact.kind, 'json');
  assert.deepEqual(JSON.parse(artifact.content), [
    { id: 'TC-001', reqIds: ['REQ-001'], matrixId: 'TM-001', layer: 'api', title: 'Status',
      preconditions: ['Start app'], steps: ['GET /api/status'], expectedResult: 'HTTP 200', priority: 'P0' },
    { id: 'TC-002', reqIds: ['REQ-002'], matrixId: 'TM-002', layer: 'e2e', title: 'Read status on mobile',
      preconditions: [], steps: ['Read status on mobile'], expectedResult: 'Ready is visible', priority: 'P1' },
  ]);
  assert.deepEqual(ctx.testCases, JSON.parse(artifact.content));
  assert.match(artifactMap(tracer).get('test-plan.md').content, /TC-002.*REQ-002.*e2e.*Ready is visible/u);
  assert.equal(ready.nodeTraces.coding.status, 'pending');
});

test('AST validation checks actual cases, assertions, helper calls and requested tags', () => {
  for (const expression of ['assert.ok(true)', 'assert.ok(1)', 'assert.equal(1, 1)', 'assert.strictEqual(true, true)']) {
    assert.match(validateAcceptanceScript(IMPORTS + '\ntest("constant", () => ' + expression + ');').errors.join(' '), /vacuous/iu);
  }
  const empty = IMPORTS + '\ntest("empty", () => { /* assert.ok(value); test("no", fn); */ });';
  assert.equal(validateAcceptanceScript(empty).ok, false);
  assert.equal(validateAcceptanceScript(empty).testCount, 1);
  assert.equal(validateAcceptanceScript(empty).assertCount, 0);
  assert.equal(validateAcceptanceScript(IMPORTS + '\nconst = ;').syntaxError, true);

  const shared = IMPORTS + '\n' + [
    'async function runFlow(viewport) { assert.equal(await checkPage(viewport), "Ready"); }',
    'test("[REQ-001][TC-001] Desktop", () => runFlow("desktop"));',
    'test("[REQ-001][TC-001] Mobile", () => runFlow("mobile"));',
  ].join('\n');
  const checked = validateAcceptanceScript(shared, 'browser', { requiredTestCaseIds: ['TC-001'], requiredReqIds: ['REQ-001'], requireReqTags: true });
  assert.equal(checked.ok, true, checked.errors.join(' '));
  assert.equal(checked.testCount, 2);
  assert.equal(checked.assertCount, 1);
  assert.deepEqual(checked.cases.map(item => item.assertCount), [1, 1]);
  assert.deepEqual(checked.reqIds, ['REQ-001']);
  assert.deepEqual(checked.tcIds, ['TC-001']);
  assert.match(validateAcceptanceScript(shared, 'browser', { requiredTestCaseIds: ['TC-002'] }).errors.join(' '), /TC-002/u);
  assert.equal(validateAcceptanceScript(shared.replaceAll('[REQ-001]', ''), 'browser', {
    requiredReqIds: ['REQ-001'], requireReqTags: true,
  }).ok, false);

  const nested = IMPORTS + '\n' + [
    'test("parent", async t => {',
    '  assert.equal(process.pid > 0, true);',
    '  await t.test("[REQ-002][TC-002] nested", () => assert.ok(process.pid));',
    '});',
  ].join('\n');
  assert.deepEqual(validateAcceptanceScript(nested).testNames, ['parent', '[REQ-002][TC-002] nested']);
});

function namedCase(id) {
  return 'test("[REQ-' + padded(id) + '][TC-' + padded(id) + '] status", () => assert.ok(process.pid));';
}

test('AST diagnostics identify source locations and distinguish failure guards from coverage', () => {
  const entries = [
    ['const = ;', 'syntax error', 7],
    ['import x from "node:fs";', 'Disallowed import', 1],
    ['await import("node:test");', 'Dynamic import()', 7],
    ['export const x = 1;', 'export', 1],
    ['test.skip("case", () => {});', 'Skipping', 1],
    ['  assert.ok(1);', 'Vacuous assertion', 3],
    ['test("empty", () => {});', 'must include real assert.* checks', 1],
  ];
  for (const [line, message, column] of entries) {
    const result = validateAcceptanceScript(IMPORTS + '\n' + line, 'http', { forbidExports: true });
    const diagnostic = result.diagnostics.find(item => item.message.includes(message));
    assert.deepEqual({ line: diagnostic.line, column: diagnostic.column, snippet: diagnostic.snippet },
      { line: 2, column, snippet: line.trim() });
    assert.ok(diagnostic.rule);
    assert.ok(result.errors.some(error => error.includes(`line 2:${column}`) && error.includes(line.trim())));
  }
  const draft = IMPORTS + '\ntest("guard", () => {\n  assert.ok(false, "missing field");\n});';
  const failure = validateAcceptanceScript(draft);
  assert.match(failure.errors.join(' '), /Unconditional failure assertion: assert\.ok\(false, \.\.\.\).*line 3:3.*Use assert\.fail\(message\)/u);
  const guardOnly = draft.replace('assert.ok(false, "missing field");', 'if (!response.json) assert.fail("missing field");');
  assert.equal(validateAcceptanceScript(guardOnly).assertCount, 0);
  assert.match(validateAcceptanceScript(guardOnly).errors.join(' '), /must include real assert/u);
  const checked = validateAcceptanceScript(guardOnly.replace('});', 'assert.equal(response.status, 200); });'));
  assert.equal(checked.ok, true, checked.errors.join(' '));
  assert.equal(checked.assertCount, 1);
});

test('anti-relaxation keeps the 90% test floor and existing REQ and TC tags across regeneration', async () => {
  const { extendCoverageBaseline } = await import('../lib/agentic/acceptance/validation.mjs');
  const prev = [IMPORTS, ...Array.from({ length: 9 }, (_, i) => namedCase(i + 1))].join('\n');
  const dropped = prev.split('\n').slice(0, -1).join('\n');
  assert.throws(() => assertNoScriptRelaxation(prev, dropped, 'http'), /dropped too many test cases/u);
  assert.throws(() => assertNoScriptRelaxation(prev, prev.replace('[REQ-003]', ''), 'http'), /REQ-003/u);
  const baseline = extendCoverageBaseline(null, { httpTestCode: prev });
  assert.throws(() => assertNoScriptRelaxation(null, prev.replace('[TC-003]', ''), 'http', baseline), /TC-003/u);
  assert.equal(assertNoScriptRelaxation(null, prev, 'http', baseline).ok, true);
  const fourAssertions = IMPORTS + '\ntest("checks", () => { assert.ok(a); assert.ok(b); assert.ok(c); assert.ok(d); });';
  assert.throws(() => assertNoScriptRelaxation(fourAssertions, fourAssertions.replace('assert.ok(c); assert.ok(d);', ''), 'http'), /reduced assertions/u);
});

function largeFixture() {
  const requirements = Array.from({ length: 15 }, (_, index) => ({ id: 'REQ-' + padded(index + 1), title: 'Route ' + index }));
  const apiCases = requirements.map((req, index) => ({
    id: 'TC-' + padded(index + 1), reqIds: [req.id], matrixId: 'TM-' + padded(index + 1),
    layer: 'api', steps: ['GET /api/status'], expectedResult: 'HTTP 200', title: req.title, preconditions: [], priority: 'P1',
  }));
  const testCases = [...apiCases, { ...apiCases[14], id: 'TC-016', layer: 'e2e' }];
  const candidateFiles = [
    { path: 'public/index.html', content: '<input name="email" data-testid="login-email"><button>Sign in</button>' },
    { path: 'public/app.js', content: 'export const page = "home"; element.dataset.testid = "job-card";' },
    ...Array.from({ length: 16 }, (_, i) => ({
      path: 'src/route-' + i + '.mjs',
      content: 'export const route = "/api/status-' + i + '";\nconst sql = "CREATE TABLE jobs (id INTEGER)";\n'
        + ('/* BOUNDARY_' + i + ' */\n').repeat(200),
    })),
  ];
  return { spec: { requirements }, testCases, candidateFiles };
}

function httpBatchScript(names, index) {
  const assertion = index % 2 ? 'assert.equal' : 'check.equal';
  return [
    'import test from "node:test";',
    index % 2 ? 'import assert from "node:assert/strict";' : 'import * as check from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'const endpoint = "/api/status";',
    'async function runFlow() { ' + assertion + '((await requestJson(endpoint)).status, 200); }',
    ...names.map(name => 'test(' + JSON.stringify(name) + ', runFlow);'),
  ].join('\n');
}

test('large candidate prompts are bounded and API chunks merge and run with unified imports', async t => {
  const workspace = await tempWorkspace(t);
  const fixture = largeFixture();
  const prompts = [];
  const apiPromptCount = () => prompts.filter(prompt => prompt.purpose === 'generate_http_script').length;
  const llm = {
    async chat({ messages, purpose }) {
      const prompt = messages.at(-1).content;
      prompts.push({ prompt, purpose });
      if (purpose === 'generate_browser_script') {
        return modelResponse({ browserTestCode: IMPORTS + '\ntest("[REQ-015][TC-016] browser", () => { assert.ok(view("desktop")); assert.ok(view("mobile")); });' });
      }
      const section = prompt.split('## Structured Test Cases')[1].split('## Read-Only')[0];
      const assigned = JSON.parse(section.slice(section.indexOf('[\n')));
      const names = assigned.map(item => '[' + item.reqIds[0] + '][' + item.id + '] status');
      return modelResponse({ httpTestCode: httpBatchScript(names, apiPromptCount()) });
    },
  };
  const scripts = await generateAcceptanceScripts({ ...fixture, requirements: 'Exercise status and the web UI.', llm });
  assert.equal(apiPromptCount(), 3);
  assert.equal(prompts.filter(item => item.purpose === 'generate_browser_script').length, 1);
  for (const { prompt } of prompts) {
    assert.match(prompt, /Repo Map: 18 files/u);
    assert.match(prompt, /\/api\/status-0/u);
    assert.match(prompt, /Tables: jobs/u);
    assert.match(prompt, /exports: route/u);
    assert.match(prompt, /login-email.*email.*Sign in/u);
    assert.match(prompt, /job-card/u);
    assert.ok(prompt.length < 16_000);
    assert.equal(fixture.candidateFiles.slice(2).some(file => prompt.includes(file.content)), false);
  }
  assert.equal(scripts.httpTestCode.match(/from "node:test"/gu).length, 1);
  const validated = validateAcceptanceScript(scripts.httpTestCode, 'http', { requiredTestCaseIds: fixture.testCases.slice(0, 15).map(item => item.id) });
  assert.equal(validated.ok, true, validated.errors.join(' '));
  assert.equal(validated.testCount, 15);
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: CANDIDATE });
  const result = await runAcceptanceSuiteOnWorkspace({ workspace, startRuntime: localRuntime, runBrowser: false, ...scripts });
  assert.equal(result.http.ok, true, result.http.stderr);
  assert.equal(result.http.passed, 15);
});

test('chunked generation repairs only the rejected batch and retains accepted coverage', async () => {
  const fixture = largeFixture();
  const prompts = [];
  const result = await generateAcceptanceScripts({
    ...fixture, requirements: 'Exercise status.', testSwitches: { runApiTest: true, runE2eTest: false },
    coverageBaseline: { httpReqIds: ['REQ-015'], minHttpTests: 15 },
    llm: { async chat({ messages }) {
      const prompt = messages.at(-1).content;
      const section = prompt.split('## Structured Test Cases')[1].split('## Read-Only')[0];
      const assigned = JSON.parse(section.slice(section.indexOf('[\n')));
      prompts.push(assigned[0].id);
      const code = httpBatchScript(assigned.map(item => `[${item.reqIds[0]}][${item.id}] status`), prompts.length);
      if (prompts.length === 2) return modelResponse({ httpTestCode: code + '\nexport const rejected = true;' });
      if (prompts.length === 3) {
        assert.match(prompt, /Rejected draft/u);
        assert.match(prompt, /line 12:1.*export const rejected = true;/u);
      }
      return modelResponse({ httpTestCode: code });
    } },
  });
  assert.deepEqual(prompts, ['TC-001', 'TC-007', 'TC-007', 'TC-013']);
  assert.equal(validateAcceptanceScript(result.httpTestCode).testCount, 15);
  assert.doesNotMatch(result.httpTestCode, /rejected/u);
});

test('combined generation retains HTTP and repairs browser without inheriting rejected coverage', async () => {
  const httpTestCode = IMPORTS + '\n' + namedCase(1);
  const browserTestCode = IMPORTS + '\ntest("[REQ-001] browser", () => { assert.ok(view("desktop")); assert.ok(view("mobile")); });';
  const rejected = browserTestCode.replace('view("desktop")', 'true').replace('[REQ-001]', '[REQ-999][TC-999]');
  const purposes = [];
  const result = await generateAcceptanceScripts({
    requirements: 'Exercise status and both viewports.', candidateFiles: CANDIDATE,
    coverageBaseline: { minHttpTests: 1, httpReqIds: ['REQ-001'], browserReqIds: ['REQ-001'] },
    llm: { async chat({ purpose, messages }) {
      purposes.push(purpose);
      if (purposes.length === 1) return modelResponse({ httpTestCode, browserTestCode: rejected });
      const prompt = messages.at(-1).content;
      assert.match(prompt, /Rejected draft[\s\S]*\[REQ-999\]\[TC-999\]/u);
      assert.match(prompt, /Vacuous assertion.*line 2:/u);
      assert.doesNotMatch(prompt, /Previous Test Scripts/u);
      assert.match(prompt, /Generate ONLY browserTestCode/u);
      return modelResponse({ browserTestCode });
    } },
  });
  assert.deepEqual(purposes, ['generate_tests_1', 'generate_browser_script']);
  assert.equal(result.httpTestCode, httpTestCode);
  assert.equal(result.browserTestCode, browserTestCode);
});

test('merged HTTP coverage failure reports the accepted baseline tag without replaying batches', async () => {
  const purposes = [];
  const previous = IMPORTS + '\n' + namedCase(998);
  await assert.rejects(generateAcceptanceScripts({
    requirements: 'Retain the accepted endpoint coverage.',
    candidateFiles: largeFixture().candidateFiles,
    previousScripts: { httpTestCode: previous },
    llm: { async chat({ purpose }) {
      purposes.push(purpose);
      return modelResponse({ httpTestCode: IMPORTS + '\n' + namedCase(1) });
    } },
  }), /Revised http\.test\.mjs dropped covered tags: REQ-998/u);
  assert.deepEqual(purposes, ['generate_http_script']);
});

test('same-candidate verification rounds retain their own logs, JUnit and review reports', async t => {
  const rootDir = await tempWorkspace(t);
  const tracer = createPipelineTracer();
  let generated = 0;
  const llm = {
    async chat({ role, purpose }) {
      if (role === 'verification') {
        const name = ++generated === 1 ? 'initial' : 'revised';
        return modelResponse({ httpTestCode: httpBatchScript(['[REQ-001] ' + name], 1) });
      }
      const issues = generated === 1 && purpose === 'review_seat_test_ux_adequacy' ? [{
        category: 'verification_gap', severity: 'blocking', key: 'status_shape', title: 'Status response coverage',
        detail: 'Check the response shape.', target: 'http.test.mjs',
        evidence: { path: 'http.test.mjs', startLine: 5, endLine: 5, quote: 'async function runFlow() { assert.equal((await requestJson(endpoint)).status, 200); }' },
      }] : [];
      return modelResponse({ verdict: issues.length ? 'fail' : 'pass', checklist: buildValidReviewChecklist(), issues });
    },
  };
  const result = await runAgenticAcceptance({
    llm, requirements: 'Verify the status response', candidateFiles: CANDIDATE, candidateCommit: COMMIT,
    rootDir, startRuntime: localRuntime, runBrowser: false, tracer,
  });
  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.rounds.length, 2);
  const artifacts = artifactMap(tracer);
  assert.match(artifacts.get('http-test-log-a1-r1.txt').content, /initial/u);
  assert.match(artifacts.get('http-test-log-a1-r2.txt').content, /revised/u);
  assert.equal(artifacts.get('http-test-log-r1.txt').content, artifacts.get('http-test-log-a1-r2.txt').content);
  assert.notEqual(artifacts.get('review-report-a1-r1.md').sha256, artifacts.get('review-report-a1-r2.md').sha256);
  assert.equal(artifacts.get('review-report-r1.md').content, artifacts.get('review-report-a1-r2.md').content);
  assert.match(artifacts.get('junit-api-a1-r1.xml').content, /initial/u);
  assert.equal(artifacts.get('junit-api.xml').content, artifacts.get('junit-api-a1-r2.xml').content);
});

test('JUnit serializes escaped names, failures, skipped cases and seconds', async () => {
  const { renderJunitXml } = await import('../lib/agentic/acceptance/junit.mjs');
  const xml = renderJunitXml({
    suiteName: 'a<&>"\'', durationMs: 1250,
    cases: [{ name: 'a<&>"\'', passed: false, durationMs: 17 }, { name: 'later', skipped: true }],
    failures: [{ name: 'a<&>"\'', message: 'a<&>"\'', stack: 'at x<&>\u0000' }],
  });
  assert.match(xml, /<testsuite name="a&lt;&amp;&gt;&quot;&apos;" tests="2" failures="1" errors="0" skipped="1" time="1.250">/u);
  assert.match(xml, /<testcase [^>]*time="0.017"><failure message="a&lt;&amp;&gt;&quot;&apos;">at x&lt;&amp;&gt;<\/failure><\/testcase>/u);
  assert.match(xml, /<skipped\/><\/testcase>/u);
});

async function mockBrowser(workspace) {
  const modulePath = path.join(workspace, 'mock-playwright.mjs');
  await writeFile(modulePath, [
    'export const chromium = { async connect() { return {',
    '  async newContext({ viewport }) { const connection = setInterval(() => {}, 100); return {',
    '    async newPage() { return { route() {}, on() {}, async goto() {}, isClosed() { return false; },',
    '      async screenshot() {',
    '        const png = Buffer.from(' + JSON.stringify(PNG.toString('base64')) + ', "base64");',
    '        return viewport.width === 390 ? Buffer.concat([png, Buffer.alloc(512 * 1024)]) : png;',
    '      }',
    '    }; }, async close() { clearInterval(connection); }',
    '  }; }, async close() {}',
    '}; } };',
  ].join('\n'));
  return {
    version: 'mock-edge', wsEndpoint: 'mock', playwrightModuleUrl: pathToFileURL(modulePath).href,
    close: async () => ({ kind: 'browser', terminationConfirmed: true }),
  };
}

test('E2E failure returns bounded PNG evidence that seals with test cases and JUnit reports', async t => {
  const { recordBrowserComplete } = await import('../lib/agentic/acceptance.mjs');
  const root = await tempWorkspace(t);
  const workspace = path.join(root, 'candidate');
  await mkdir(workspace);
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: CANDIDATE });
  const browserTestCode = IMPORTS + '\n' + [
    'import { openPage } from "./harness.mjs";',
    'test("[TC-001] wrong page title", async () => {',
    '  for (let n = 0; n < 5; n++) await openPage({ viewport: "desktop" });',
    '  const mobile = await openPage({ viewport: "mobile" });',
    '  assert.equal(mobile.baseUrl, "wrong URL");',
    '});',
  ].join('\n');
  const httpTestCode = httpBatchScript(['[REQ-001] status'], 1);
  const execution = await runAcceptanceSuiteOnWorkspace({
    workspace, runApiTest: true, startRuntime: localRuntime, timeoutMs: 10_000,
    launchBrowser: () => mockBrowser(root), httpTestCode, browserTestCode,
  });
  const suite = execution.browserSuite;
  assert.equal(execution.http.ok, true, execution.http.stderr);
  assert.equal(suite.failed, 1);
  assert.equal(suite.screenshots.length, 4);
  assert.deepEqual(suite.screenshots.map(item => item.viewport), Array(4).fill('desktop'));
  assert.equal(suite.screenshots[0].testName, '[TC-001] wrong page title');
  assert.deepEqual(Buffer.from(suite.screenshots[0].bytesBase64, 'base64'), PNG);

  const tracer = createPipelineTracer();
  const scripts = hashAcceptanceScripts(httpTestCode, browserTestCode);
  recordBrowserComplete({ tracer, attempt: 1, round: 1, browserResult: suite, scripts });
  const artifacts = artifactMap(tracer);
  const filename = 'e2e-failure-a1-r1-1.png';
  assert.equal(artifacts.get(filename).kind, 'image');
  assert.match(artifacts.get('junit-e2e-a1-r1.xml').content, /<failure/u);
  const store = { getRun: () => ({ run: { artifacts: tracer.listArtifacts() } }) };
  const router = createAgenticRouter({ store });
  const response = {
    writeHead(status, headers) { assert.equal(status, 200); assert.equal(headers['Content-Type'], 'image/png'); },
    end(bytes) { assert.deepEqual(bytes, PNG); },
  };
  assert.equal(await router.handle({
    response, url: new URL('http://localhost/'), method: 'GET',
    segments: ['api', 'projects', 'w1', 'runs', 'w1', 'artifacts', filename],
  }), true);

  const testCases = [{ id: 'TC-001' }];
  const archive = await sealAgenticDeliveryArchive({
    projectId: 'w1', runId: 'w1', requirements: 'Verify status', spec: {}, files: CANDIDATE, candidateCommit: COMMIT,
    testCases, screenshotArtifacts: tracer.listArtifacts(),
    acceptance: {
      candidateCommit: COMMIT, sourceHash: computeSourceHash(CANDIDATE), scripts, execution: {
        ...execution, browserSuite: { ok: true, passed: 1, failed: 0, cases: [{ name: 'Fixed title', passed: true }] },
      },
      status: 'passed', routing: 'accepted', evidenceIndex: 'status passed',
      review: { openBlockingIssues: 0, verdict: 'pass', advisories: [] },
    },
  });
  const { entries } = readWebArchiveEntries(archive.zipBytes);
  assert.deepEqual(JSON.parse(entries.get('delivery/test-cases.json').content), testCases);
  assert.match(entries.get('delivery/acceptance/junit-api.xml').content, /status/u);
  assert.match(entries.get('delivery/acceptance/junit-e2e.xml').content, /Fixed title/u);
  const screenshotPath = 'delivery/acceptance/screenshots/' + filename;
  const image = entries.get(screenshotPath);
  assert.deepEqual(image.content, PNG);
  assert.equal(image.sha256, archive.manifest.files.find(item => item.path === screenshotPath).sha256);
  assert.equal(artifacts.get(filename).sha256, image.sha256);
  assert.equal(artifacts.get(filename).bytes, PNG.length);
});
