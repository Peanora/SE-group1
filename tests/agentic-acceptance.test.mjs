import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertNoHttpRelaxation,
  runAgenticAcceptance,
  validateAcceptanceScript,
} from '../lib/agentic/acceptance.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';

function createLocalSqliteRuntime() {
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

const SAMPLE_SQLITE_APP = [
  {
    path: 'src/app.mjs',
    content: [
      'import { DatabaseSync } from "node:sqlite";',
      'export async function createApp({ databasePath }) {',
      '  const db = new DatabaseSync(databasePath);',
      '  db.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)");',
      '  return {',
      '    async handle(req) {',
      '      const url = new URL(req.path, "http://localhost");',
      '      if (req.method === "GET" && url.pathname === "/") {',
      '        return { status: 200, headers: { "content-type": "text/html" }, body: "<main data-testid=\\"app\\">Items</main>" };',
      '      }',
      '      if (req.method === "GET" && url.pathname === "/api/items") {',
      '        const rows = db.prepare("SELECT id, title FROM items ORDER BY id ASC").all();',
      '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ items: rows }) };',
      '      }',
      '      if (req.method === "POST" && url.pathname === "/api/items") {',
      '        const body = JSON.parse(req.body || "{}");',
      '        if (!body.title || !String(body.title).trim()) {',
      '          return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "title required" }) };',
      '        }',
      '        const info = db.prepare("INSERT INTO items (title) VALUES (?)").run(String(body.title).trim());',
      '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: Number(info.lastInsertRowid), title: String(body.title).trim() }) };',
      '      }',
      '      return { status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not found" }) };',
      '    },',
      '    close() { db.close(); },',
      '  };',
      '}',
    ].join('\n'),
  },
];

test('validateAcceptanceScript blocks unsafe imports, skipped tests and legacy browser modules', () => {
  const badFs = validateAcceptanceScript('import fs from "node:fs"; import test from "node:test"; import assert from "node:assert/strict"; test("x", () => assert.ok(true));', 'http');
  assert.equal(badFs.ok, false);
  assert.ok(badFs.errors.some(e => /filesystem|Disallowed import/u.test(e)));

  const skipped = validateAcceptanceScript('import test from "node:test"; import assert from "node:assert/strict"; test.skip("x", () => assert.ok(true));', 'http');
  assert.equal(skipped.ok, false);

  const legacyModule = validateAcceptanceScript('import test from "node:test"; import assert from "node:assert/strict"; import { openPage } from "./harness.mjs"; test("d", async () => { const s = await openPage({ viewport: "desktop" }); assert.ok(s); });', 'browser');
  assert.equal(legacyModule.ok, false);
  assert.ok(legacyModule.errors.some(e => /fixtures\.mjs.*desktop/iu.test(e)));

  const prev = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("a",async()=>{const r=await requestJson("/a");assert.equal(r.status,200);assert.ok(r.body);}); test("b",async()=>{const r=await requestJson("/b");assert.equal(r.status,200);assert.ok(r.body);}); test("c",async()=>{const r=await requestJson("/c");assert.equal(r.status,200);});';
  const relaxed = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("a",async()=>{const r=await requestJson("/a");assert.equal(r.status,200);});';
  assert.throws(() => assertNoHttpRelaxation(prev, relaxed), /relaxation/u);
});

test('final review uses one independent reviewer per result and fixes a test on the same commit', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'independent-review-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tracer = createPipelineTracer();
  const script = route => [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("item list", async () => {',
    '  const res = await requestJson("' + route + '");',
    '  assert.equal(res.status, 200);',
    '  assert.ok(Array.isArray(res.json.items));',
    '});',
  ].join('\n');
  const calls = [];
  const llm = {
    async chat({ role, purpose, messages }) {
      calls.push(purpose);
      const first = calls.length <= 2;
      const httpTestCode = script(first ? '/api/typo' : '/api/items');
      if (role === 'verification') {
        return { content: JSON.stringify({ httpTestCode }) };
      }
      assert.equal(role, 'review');
      assert.doesNotMatch(messages[0].content, /parallel|checklist|startLine/iu);
      const input = JSON.parse(messages[1].content);
      assert.deepEqual(input.candidateFiles, SAMPLE_SQLITE_APP);
      assert.equal(input.httpTestCode, httpTestCode);
      assert.equal(input.browserTestCode, '', 'No browser script is generated in HTTP-only mode');
      assert.equal(input.executionSummary.allPassed, !first);
      assert.equal(input.previousIssues.some(i => i.key === 'wrong_route'), !first);
      const issue = first
        ? { category: 'verification_gap', severity: 'blocking', key: 'wrong_route', title: 'Route typo',
          detail: 'Use /api/items', target: 'http.test.mjs' }
        : { category: 'documentation_evidence', severity: 'blocking', key: 'readme', title: 'Example',
          detail: 'Add a README example', target: 'README.md' };
      return { content: JSON.stringify({ verdict: first ? 'fail' : 'pass', summary: issue.title, issues: [issue] }) };
    },
  };
  const candidateCommit = 'd'.repeat(40);
  const result = await runAgenticAcceptance({
    llm, requirements: 'List items', candidateFiles: SAMPLE_SQLITE_APP, candidateCommit, rootDir,
    startRuntime: createLocalSqliteRuntime(), runBrowser: false, tracer,
  });
  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(calls, ['generate_http_script_1', 'failure_triage_review', 'revise_http_script_1', 'independent_review']);
  assert.deepEqual(result.rounds.map(r => r.review.routing), ['reverify_same_candidate', 'accepted']);
  assert.ok(result.rounds.every(r => r.execution.sourceHash === result.sourceHash && r.execution.sourceUnchanged));
  assert.equal(result.review.reviewMode, 'single_agent');
  assert.equal(result.review.seats.length, 1);
  assert.equal(result.review.advisories.find(i => i.key === 'readme').severity, 'advisory');
  assert.equal(tracer.snapshot().review.mode, 'single_agent');
  assert.equal(tracer.snapshot().review.inputContext.candidateCommit, candidateCommit);
  assert.match(result.reportMarkdown, /单 Agent 独立代码审查/u);
});

test('parallel review still verifies SQLite restart persistence and downgrades documentation_evidence to advisory', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-acc-pass-'));
  try {
    const httpScript = [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { requestJson, restartApp, resetApp } from "./harness.mjs";',
      'test("creates item, validates empty title, and persists across restart", async () => {',
      '  const bad = await requestJson("/api/items", { method: "POST", body: { title: "   " } });',
      '  assert.equal(bad.status, 400);',
      '  const created = await requestJson("/api/items", { method: "POST", body: { title: "Buy milk" } });',
      '  assert.equal(created.status, 201);',
      '  await restartApp();',
      '  const listed = await requestJson("/api/items");',
      '  assert.equal(listed.status, 200);',
      '  assert.equal(listed.json.items.length, 1);',
      '  assert.equal(listed.json.items[0].title, "Buy milk");',
      '  await resetApp();',
      '  assert.deepEqual((await requestJson("/api/items")).json.items, []);',
      '});',
    ].join('\n');

    let calls = 0;
    const llm = {
      async chat({ role }) {
        calls += 1;
        if (role === 'verification') {
          return {
            content: JSON.stringify({ coverageSummary: 'CRUD + restart', httpTestCode: httpScript }),
            receipt: { role, purpose: 'gen', model: 'mock', finishReason: 'stop', inputTokens: 100, outputTokens: 100, usageKnown: true, durationMs: 5, error: null },
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'fail',
            summary: 'App works well; minor README note missing.',
            checklist: buildValidReviewChecklist('Verified SQLite restart persistence and input checks.'),
            issues: [
              { category: 'documentation_evidence', severity: 'blocking', key: 'missing_readme', title: 'Add README notes', detail: 'Include API examples in README.', target: 'README.md' },
            ],
          }),
          receipt: { role, purpose: 'review', model: 'mock', finishReason: 'stop', inputTokens: 80, outputTokens: 40, usageKnown: true, durationMs: 5, error: null },
        };
      },
    };

    const scopes = [];
    const startLocal = createLocalSqliteRuntime();
    const result = await runAgenticAcceptance({
      llm,
      requirements: 'Item tracker with SQLite persistence.',
      candidateFiles: SAMPLE_SQLITE_APP,
      candidateCommit: 'a'.repeat(40),
      parallelReviewSeats: true,
      rootDir,
      startRuntime(options) {
        scopes.push(options.cookieScope);
        return startLocal(options);
      },
      runBrowser: false,
    });

    assert.equal(result.status, 'passed');
    assert.equal(scopes.length, 3);
    assert.ok(scopes[0] && scopes[2], 'both databases have their own cookie scope');
    assert.equal(scopes[1], scopes[0], 'restart retains the original cookie scope');
    assert.notEqual(scopes[2], scopes[0], 'reset starts a fresh cookie scope');
    assert.equal(result.routing, 'accepted');
    assert.equal(result.execution.sourceUnchanged, true);
    assert.equal(result.execution.terminationConfirmed, true);
    assert.equal(result.execution.http.passed, 1);
    assert.equal(result.execution.http.latencyStats.count, 4);
    assert.equal(result.execution.http.cases[0].requestDurationsMs.length, 4);
    assert.ok(result.execution.http.cases[0].requestDurationsMs.every(ms => ms >= 0));
    assert.equal(result.review.reviewMode, 'multi_agent_parallel');
    assert.equal(result.review.seats.length, 4);
    assert.equal(result.review.openBlockingIssues, 0);
    assert.equal(result.review.advisories.length, 1);
    assert.equal(result.review.advisories[0].severity, 'advisory');
    assert.match(result.reportMarkdown, /多 Agent 并行独立审查（4 席并发）/u);
    assert.match(result.evidenceIndex, /Add README notes/u);
    assert.equal(calls, 5); // 1 HTTP module + 4 parallel review seats
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('verification_gap routes back to Test Agent and re-verifies the exact same candidate commit', () => verifySameCandidate(2));
test('verification_gap at the final round retains candidate rather than asking Dev to repair a test', () => verifySameCandidate(1));

async function verifySameCandidate(maxTestRounds) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-acc-gap-'));
  try {
    const brokenTest = [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { requestJson } from "./harness.mjs";',
      'test("wrong endpoint typo", async () => {',
      '  const res = await requestJson("/api/wrong-route");',
      '  assert.equal(res.status, 200);',
      '});',
    ].join('\n');
    const fixedTest = [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { requestJson } from "./harness.mjs";',
      'test("correct endpoint", async () => {',
      '  const res = await requestJson("/api/items");',
      '  assert.equal(res.status, 200);',
      '  assert.ok(Array.isArray(res.json.items));',
      '});',
    ].join('\n');

    let verCalls = 0;
    let revCalls = 0;
    const llm = {
      async chat({ role, purpose = '' }) {
        if (role === 'verification') {
          verCalls += 1;
          return {
            content: JSON.stringify({
              coverageSummary: verCalls === 1 ? 'initial' : 'fixed route',
              httpTestCode: verCalls === 1 ? brokenTest : fixedTest,
            }),
            receipt: { role, purpose: `ver_${verCalls}`, model: 'mock', finishReason: 'stop', inputTokens: 100, outputTokens: 100, usageKnown: true, durationMs: 5, error: null },
          };
        }
        revCalls += 1;
        if (verCalls === 1 && purpose === 'review_seat_test_ux_adequacy') {
          return {
            content: JSON.stringify({
              verdict: 'fail',
              summary: 'Test called /api/wrong-route instead of /api/items.',
              checklist: buildValidReviewChecklist('Located wrong route in http.test.mjs.'),
              issues: [{
                category: 'verification_gap',
                severity: 'blocking',
                key: 'wrong_route_in_test',
                title: 'Test used wrong path',
                detail: 'Use /api/items.',
                target: 'http.test.mjs',
                evidence: {
                  path: 'http.test.mjs',
                  startLine: 5,
                  endLine: 5,
                  quote: '  const res = await requestJson("/api/wrong-route");',
                },
              }],
            }),
            receipt: { role, purpose: 'rev_1', model: 'mock', finishReason: 'stop', inputTokens: 80, outputTokens: 40, usageKnown: true, durationMs: 5, error: null },
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'All checks passed.',
            checklist: buildValidReviewChecklist('Verified fixed test and candidate.'),
            issues: [],
          }),
          receipt: { role, purpose: 'rev_2', model: 'mock', finishReason: 'stop', inputTokens: 80, outputTokens: 40, usageKnown: true, durationMs: 5, error: null },
        };
      },
    };

    const result = await runAgenticAcceptance({
      llm,
      requirements: 'Item tracker API.',
      candidateFiles: SAMPLE_SQLITE_APP,
      candidateCommit: 'b'.repeat(40),
      parallelReviewSeats: true,
      rootDir,
      startRuntime: createLocalSqliteRuntime(),
      runBrowser: false,
      maxTestRounds,
    });

    if (maxTestRounds === 1) {
      assert.equal(result.status, 'failed');
      assert.equal(result.routing, 'stalled');
      assert.equal(result.candidateCommit, 'b'.repeat(40));
      assert.equal(result.stalled, true);
      return;
    }
    assert.equal(result.status, 'passed');
    assert.equal(result.routing, 'accepted');
    assert.equal(result.rounds.length, 2);
    assert.equal(verCalls, 2); // initial HTTP and correction, browser disabled
    assert.equal(revCalls, 8); // 2 rounds * 4 parallel review seats
    assert.equal(result.candidateCommit, 'b'.repeat(40));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

test('failing tests cannot be overridden by a lenient review verdict and route to rework_code', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-acc-fail-'));
  try {
    const failingTest = [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { requestJson } from "./harness.mjs";',
      'test("delete item must return 200", async () => {',
      '  const res = await requestJson("/api/items/1", { method: "DELETE" });',
      '  assert.equal(res.status, 200);',
      '});',
    ].join('\n');

    const llm = {
      async chat({ role }) {
        if (role === 'verification') {
          return {
            content: JSON.stringify({ coverageSummary: 'delete check', httpTestCode: failingTest }),
            receipt: { role, purpose: 'ver', model: 'mock', finishReason: 'stop', inputTokens: 50, outputTokens: 50, usageKnown: true, durationMs: 5, error: null },
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'Looks fine to me!',
            checklist: buildValidReviewChecklist('Lenient seat completed checklist.'),
            issues: [],
          }),
          receipt: { role, purpose: 'rev', model: 'mock', finishReason: 'stop', inputTokens: 50, outputTokens: 20, usageKnown: true, durationMs: 5, error: null },
        };
      },
    };

    const result = await runAgenticAcceptance({
      llm,
      requirements: 'Item tracker with DELETE /api/items/:id.',
      candidateFiles: SAMPLE_SQLITE_APP,
      candidateCommit: 'c'.repeat(40),
      rootDir,
      startRuntime: createLocalSqliteRuntime(),
      runBrowser: false,
    });

    assert.equal(result.status, 'failed');
    assert.equal(result.routing, 'rework_code');
    assert.equal(result.review.verdict, 'fail');
    assert.ok(result.review.openBlockingIssues >= 1);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('independent acceptance runs real Edge Desktop browser verification cleanly with acceptance batches', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acceptance-batch-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const requirements = Array.from({ length: 9 }, (_, i) => ({ id: 'REQ-00' + (i + 1) }));
  const calls = [];
  const llm = { async chat({ purpose, role, messages, tools }) {
    calls.push(purpose);
    if (role === 'review') return { content: JSON.stringify({
      verdict: 'pass', summary: 'Edge desktop passed.', issues: [],
      checklist: buildValidReviewChecklist('Verified Edge desktop viewports.'),
    }) };
    const op = (name, args) => ({ toolCalls: [{ id: name, name, arguments: args, argumentsText: JSON.stringify(args) }] });
    const title = 'TM-UI [REQ-001] Read items';
    if (purpose === 'playwright_planner') {
      assert.match(messages[1].content, /Items/u);
      assert.match(messages[1].content, /TM-UI/u);
      assert.doesNotMatch(messages[1].content, /TM-API/u);
      return op('planner_save_plan', { name: 'Items', overview: 'Read items', fileName: 'plan.md',
        suites: [{ name: 'Viewer', seedFile: 'seed.spec.mjs', tests: [
          { name: title, file: 'items.spec.mjs', steps: [{ perform: 'Read heading', expect: ['Items'] }] },
        ] }] });
    }
    if (purpose === 'playwright_generator') {
      assert.ok(tools.some(t => t.function.name === 'generator_write_test'));
      if (messages.at(-1).role === 'user') return op('browser_verify_text_visible', { text: 'Items', intent: 'Verify Items' });
      if (messages.at(-1).tool_call_id !== 'generator_read_log') return op('generator_read_log', {});
      return op('generator_write_test', { fileName: 'items.spec.mjs', code: [
        'import { test, expect } from "./fixtures.mjs";',
        'test("' + title + '", async ({ page }) => { await expect(page.getByTestId("app")).toHaveText("Items"); });',
      ].join('\n') });
    }
    const header = 'import { test } from "node:test"; import assert from "node:assert/strict";';
    if (purpose.includes('http')) {
      const tags = messages[1].content.match(/Mandatory Requirement Tags in Test Names: (.*)/u)[1];
      const body = [
        header, 'import { requestJson as send } from "./harness.mjs";',
        'const read = () => send("/api/items");',
        'test("' + tags + '", async () => {',
        '  assert.equal((await send("/")).status, 200);',
        '  const r = await read(); assert.deepEqual(r.json.items, []);',
        '});',
      ];
      return { content: ['```js', ...body, '```'].join('\n') };
    }
    assert.fail('Unexpected model purpose ' + purpose);
  } };
  const result = await runAgenticAcceptance({
    llm, spec: { requirements }, requirements: 'List items', candidateFiles: SAMPLE_SQLITE_APP,
    testPlan: { testMatrix: [{ id: 'TM-API', reqId: 'REQ-001', viewport: 'api' },
      { id: 'TM-UI', reqId: 'REQ-001', viewport: 'mobile' }] },
    candidateCommit: 'a'.repeat(40), rootDir, startRuntime: createLocalSqliteRuntime(), runBrowser: true, browserAuthoringMode: 'mcp',
  });
  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.execution.http.passed, 3);
  assert.deepEqual(calls.filter(c => c.startsWith('playwright_')), [
    'playwright_planner', 'playwright_generator', 'playwright_generator', 'playwright_generator',
  ]);
  assert.equal(result.execution.browserSuite.passed, 1);
  assert.equal(result.execution.browser.closed, true);
  assert.equal(result.execution.sourceUnchanged, true);
  assert.equal(result.execution.terminationConfirmed, true);
  assert.equal(result.rounds.length, 1);
  assert.equal(calls.filter(name => name === 'independent_review').length, 1);
});

test('case details and the exported log show HTTP outcomes without query strings, inputs or credentials', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'http-journey-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tracer = createPipelineTracer();
  const httpTestCode = [
    'import test from "node:test";import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("[REQ-001] create and read", async () => {',
    '  const saved = await requestJson("/api/items", {method:"POST",body:{title:"private body"}});',
    '  assert.equal(saved.status,201);',
    '  assert.equal((await requestJson("/api/items?token=private-query",{headers:{"x-extra":"private-header"}})).status,200);',
    '});',
    'test("rejected object", async () => {',
    '  assert.equal((await requestJson("/api/items/137?id=private-id")).status,404);',
    '});',
  ].join('\n');
  const result = await runAgenticAcceptance({
    rootDir, tracer, requirements: 'Item tracker', candidateFiles: SAMPLE_SQLITE_APP, candidateCommit: 'f'.repeat(40),
    startRuntime: createLocalSqliteRuntime(), runBrowser: false,
    llm: { async chat({ role, messages }) {
      if (role === 'verification') return { content: JSON.stringify({ httpTestCode, coverageSummary: 'create + read' }) };
      assert.doesNotMatch(JSON.stringify(messages), /requestLog/u);
      return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }) };
    } },
  });
  const [first, second] = result.execution.http.cases;
  assert.equal(first.line, 3);
  assert.deepEqual(first.requestLog.map(r => [r.method, r.path, r.status]), [['POST', '/api/items', 201], ['GET', '/api/items', 200]]);
  assert.deepEqual(first.requestLog.map(r => r.durationMs), first.requestDurationsMs);
  assert.equal(second.requestLog[0].path, '/api/items/:id');
  assert.equal(second.requestLog.length, 1);
  const log = tracer.snapshot().api_test.testSuite.rawLog;
  assert.match(log, /POST \/api\/items.*201/u);
  assert.match(log, /GET \/api\/items\/:id.*404/u);
  assert.doesNotMatch(log + JSON.stringify(first.requestLog), /private-|private body/u);
});
