import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { evaluateAcceptanceMatrixGaps } from '../lib/agentic/acceptance/matrix-gap.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { resolveVerificationGapRetryNode } from '../lib/agentic/reports/summary-evidence.mjs';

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
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

function makeItemAppFiles({ acceptEmptyTitle = false } = {}) {
  const emptyCheck = acceptEmptyTitle
    ? '        const title = String(body.title ?? "");'
    : '        if (!body.title || !String(body.title).trim()) {\n'
      + '          return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "title required" }) };\n'
      + '        }\n'
      + '        const title = String(body.title).trim();';
  return [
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
        '      if (req.method === "GET" && url.pathname === "/api/private") {',
        '        if (req.headers["x-auth"] !== "ok") {',
        '          return { status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "unauthorized" }) };',
        '        }',
        '        return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) };',
        '      }',
        '      if (req.method === "POST" && url.pathname === "/api/items") {',
        '        const body = JSON.parse(req.body || "{}");',
        emptyCheck,
        '        const info = db.prepare("INSERT INTO items (title) VALUES (?)").run(title);',
        '        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: Number(info.lastInsertRowid), title }) };',
        '      }',
        '      return { status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not found" }) };',
        '    },',
        '    close() { db.close(); },',
        '  };',
        '}',
      ].join('\n'),
    },
  ];
}

const VALID_APP_FILES = makeItemAppFiles({ acceptEmptyTitle: false });
const BUGGY_APP_FILES = makeItemAppFiles({ acceptEmptyTitle: true });

const BASE_SPEC = {
  title: 'Items App',
  requirements: [
    { id: 'REQ-001', title: '新增任务', priority: 'P0', description: '支持正常新增与空标题 400 校验' },
  ],
  apiRoutes: ['GET /api/items', 'POST /api/items'],
};

const THREE_ROW_TEST_PLAN = {
  testMatrix: [
    { id: 'TM-001', reqId: 'REQ-001', dimension: '正常路径', scenario: '正常新增', inputType: 'positive', viewport: 'api', expectedResult: '201' },
    { id: 'TM-002', reqId: 'REQ-001', dimension: '参数校验', scenario: '空标题400', inputType: 'negative', viewport: 'api', expectedResult: '400' },
    { id: 'TM-003', reqId: 'REQ-001', dimension: '桌面交互', scenario: '桌面端新增', inputType: 'positive', viewport: 'desktop', expectedResult: '列表展示新任务' },
  ],
};

const HTTP_HEADER = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson, resetApp } from "./harness.mjs";',
].join('\n');

const HTTP_ONLY_TM001 = [
  HTTP_HEADER,
  'test("[REQ-001][TM-001] 正常新增", async () => {',
  '  await resetApp();',
  '  const res = await requestJson("/api/items", { method: "POST", body: { title: "Buy milk" } });',
  '  assert.equal(res.status, 201);',
  '  assert.equal(res.json.title, "Buy milk");',
  '});',
].join('\n');

const HTTP_WITH_TM001_AND_TM002 = [
  HTTP_ONLY_TM001,
  'test("[REQ-001][TM-002] 空标题400", async () => {',
  '  await resetApp();',
  '  const res = await requestJson("/api/items", { method: "POST", body: { title: "   " } });',
  '  assert.equal(res.status, 400);',
  '  assert.equal(typeof res.json.error, "string");',
  '});',
].join('\n');

const HTTP_SINGLE_REQ = [
  HTTP_HEADER,
  'test("[REQ-001] 正常新增", async () => {',
  '  await resetApp();',
  '  const res = await requestJson("/api/items", { method: "POST", body: { title: "Single" } });',
  '  assert.equal(res.status, 201);',
  '});',
].join('\n');

const HTTP_MULTI_TAG = [
  HTTP_HEADER,
  'test("[REQ-001][TM-001][TM-002] 正常新增与空标题400", async () => {',
  '  await resetApp();',
  '  const ok = await requestJson("/api/items", { method: "POST", body: { title: "Multi" } });',
  '  assert.equal(ok.status, 201);',
  '  const bad = await requestJson("/api/items", { method: "POST", body: { title: "   " } });',
  '  assert.equal(bad.status, 400);',
  '});',
].join('\n');

function buildMockBrowserRunner(casesByHash) {
  return async (options, httpResult) => {
    const cases = casesByHash(options.browserTitles, options.browserTestCode);
    const browserSuite = {
      ok: cases.every(c => c.passed && !c.skipped),
      skipped: false,
      runner: 'playwright-test',
      passed: cases.filter(c => c.passed && !c.skipped).length,
      failed: cases.filter(c => !c.passed && !c.skipped).length,
      notRun: cases.filter(c => c.skipped).length,
      cases,
      failures: [],
    };
    options.onBrowserComplete?.(browserSuite);
    return {
      ok: httpResult.ok && browserSuite.ok,
      allPassed: httpResult.ok && browserSuite.ok,
      http: httpResult,
      browserSuite,
      browser: { closed: true, terminationConfirmed: true },
      processes: [],
      sourceUnchanged: true,
      terminationConfirmed: true,
      sourceHash: null,
    };
  };
}

function makeBrowserSpec(title, selector = 'app') {
  return [
    'import { test, expect } from "./fixtures.mjs";',
    '{',
    `test(${JSON.stringify(title)}, async ({ page }) => {`,
    `  await expect(page.getByTestId(${JSON.stringify(selector)})).toBeVisible();`,
    '});',
    '}',
  ].join('\n');
}

test('SE-O1: missing negative TM-002 when review wrongly says accepted routes back via reverify_same_candidate and passes after HTTP supplement', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-o-http-gap-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tracer = createPipelineTracer();
  const verificationPrompts = [];
  let verCalls = 0;

  const llm = {
    async chat({ role, messages }) {
      if (role === 'verification') {
        verCalls += 1;
        verificationPrompts.push(messages[1].content);
        return { content: JSON.stringify({ httpTestCode: verCalls === 1 ? HTTP_ONLY_TM001 : HTTP_WITH_TM001_AND_TM002 }) };
      }
      // Reviewer mock falsely reports accepted on every round
      return { content: JSON.stringify({ verdict: 'pass', summary: 'Looks accepted', issues: [] }) };
    },
  };

  const commit = '1'.repeat(40);
  const result = await runAgenticAcceptance({
    llm,
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '支持新增任务并拒绝空标题（400）。',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: commit,
    rootDir,
    startRuntime: createLocalSqliteRuntime(),
    runBrowser: false,
    tracer,
  });

  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.routing, 'accepted');
  assert.equal(result.candidateCommit, commit);
  assert.equal(result.rounds.length, 2);
  assert.equal(verCalls, 2);

  // Round 1 must be intercepted before release and routed to reverify_same_candidate
  const r1Review = result.rounds[0].review;
  assert.equal(r1Review.verdict, 'fail');
  assert.equal(r1Review.routing, 'reverify_same_candidate');
  assert.equal(r1Review.blockingCodeDefects.length, 0);
  assert.equal(r1Review.blockingVerificationGaps.length, 1);
  const gap = r1Review.blockingVerificationGaps[0];
  assert.equal(gap.category, 'verification_gap');
  assert.equal(gap.severity, 'blocking');
  assert.equal(gap.target, 'http.test.mjs');
  assert.equal(gap.matrixGap.id, 'TM-002');
  assert.equal(gap.matrixGap.reqId, 'REQ-001');
  assert.equal(gap.matrixGap.inputType, 'negative');
  assert.equal(gap.matrixGap.targetSuite, 'http');
  assert.equal(gap.matrixGap.reason, '缺少对应执行证据');
  assert.equal(resolveVerificationGapRetryNode(gap), 'api_test');
  assert.match(r1Review.reportMarkdown, /TM-002/u);
  assert.match(r1Review.reportMarkdown, /reverify_same_candidate/u);

  // Round 2 HTTP prompt receives exact missing ID, original criterion, and target
  assert.match(verificationPrompts[1], /TM-002/u);
  assert.match(verificationPrompts[1], /缺少对应执行证据/u);
  assert.match(verificationPrompts[1], /http\.test\.mjs/u);
  assert.match(verificationPrompts[1], /空标题400/u);

  // Round 2 executes both TM-001 and TM-002 and accepts cleanly
  assert.equal(result.rounds[1].review.routing, 'accepted');
  assert.equal(result.execution.http.passed, 2);
});

test('SE-O2: retrying with stale previousScripts missing TM-002 does not replay forever; stubborn omission stalls within existing round limit', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-o-retry-stall-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  // Case A: previousScripts missing TM-002 triggers supplement on round 2 instead of replaying old script
  let reviseCalls = 0;
  const recoverResult = await runAgenticAcceptance({
    llm: {
      async chat({ role }) {
        if (role === 'verification') {
          reviseCalls += 1;
          return { content: JSON.stringify({ httpTestCode: HTTP_WITH_TM001_AND_TM002 }) };
        }
        return { content: JSON.stringify({ verdict: 'pass', summary: 'pass', issues: [] }) };
      },
    },
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '新增任务并校验空标题',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: '2'.repeat(40),
    previousScripts: { httpTestCode: HTTP_ONLY_TM001, browserTestCode: '' },
    rootDir,
    startRuntime: createLocalSqliteRuntime(),
    runBrowser: false,
  });
  assert.equal(recoverResult.status, 'passed');
  assert.equal(recoverResult.rounds.length, 2);
  assert.equal(reviseCalls, 1);

  // Case B: stubborn mock keeps omitting TM-002 -> stalls without expanding maxTestRounds
  for (const maxTestRounds of [1, 2]) {
    let verCalls = 0;
    const stalled = await runAgenticAcceptance({
      llm: {
        async chat({ role }) {
          if (role === 'verification') {
            verCalls += 1;
            return { content: JSON.stringify({ httpTestCode: HTTP_ONLY_TM001 }) };
          }
          return { content: JSON.stringify({ verdict: 'pass', summary: 'pass', issues: [] }) };
        },
      },
      spec: BASE_SPEC,
      testPlan: THREE_ROW_TEST_PLAN,
      requirements: '新增任务并校验空标题',
      candidateFiles: VALID_APP_FILES,
      candidateCommit: '3'.repeat(40),
      rootDir,
      startRuntime: createLocalSqliteRuntime(),
      runBrowser: false,
      maxTestRounds,
    });
    assert.equal(stalled.status, 'failed');
    assert.equal(stalled.routing, 'stalled');
    assert.equal(stalled.stalled, true);
    assert.equal(stalled.rounds.length, maxTestRounds);
    assert.equal(verCalls, maxTestRounds);
    assert.equal(stalled.review.blockingVerificationGaps[0].matrixGap.id, 'TM-002');
    assert.equal(stalled.review.blockingVerificationGaps[0].target, 'http.test.mjs');
  }
});

test('SE-O3: supplemented negative TM-002 exposing a real candidate bug routes cleanly to rework_code', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-o-bug-expose-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  let verCalls = 0;

  const result = await runAgenticAcceptance({
    llm: {
      async chat({ role }) {
        if (role === 'verification') {
          verCalls += 1;
          return { content: JSON.stringify({ httpTestCode: verCalls === 1 ? HTTP_ONLY_TM001 : HTTP_WITH_TM001_AND_TM002 }) };
        }
        return { content: JSON.stringify({ verdict: 'pass', summary: 'lenient pass', issues: [] }) };
      },
    },
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '新增任务并拒绝空标题',
    candidateFiles: BUGGY_APP_FILES,
    candidateCommit: '4'.repeat(40),
    rootDir,
    startRuntime: createLocalSqliteRuntime(),
    runBrowser: false,
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.routing, 'rework_code');
  assert.equal(result.rounds.length, 2);
  assert.equal(result.rounds[0].review.routing, 'reverify_same_candidate');
  assert.equal(result.rounds[1].review.routing, 'rework_code');
  assert.equal(result.execution.http.failed, 1);
});

test('SE-O4: missing desktop TM-003 (wrong-channel in HTTP) routes to browser.test.mjs without regenerating HTTP and passes after browser supplement', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-o-browser-gap-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tracer = createPipelineTracer();

  // HTTP covers TM-001, TM-002, and even tags TM-003 (wrong channel for desktop!)
  const httpWithWrongChannel = [
    HTTP_HEADER,
    'test("[REQ-001][TM-001][TM-002][TM-003] api checks", async () => {',
    '  await resetApp();',
    '  assert.equal((await requestJson("/api/items", { method: "POST", body: { title: "ok" } })).status, 201);',
    '  assert.equal((await requestJson("/api/items", { method: "POST", body: { title: "" } })).status, 400);',
    '});',
  ].join('\n');

  let httpGenCalls = 0;
  const authorCalls = [];
  const browserR1Code = makeBrowserSpec('[REQ-001][TM-004] 桌面端列表');
  const browserR2Code = [
    'import { test, expect } from "./fixtures.mjs";',
    '{',
    'test("[REQ-001][TM-004] 桌面端列表", async ({ page }) => {',
    '  await expect(page.getByTestId("app")).toBeVisible();',
    '});',
    '}',
    '{',
    'test("[REQ-001][TM-003] 桌面端新增", async ({ page }) => {',
    '  await expect(page.getByTestId("app")).toHaveText("Items");',
    '});',
    '}',
  ].join('\n');

  const result = await runAgenticAcceptance({
    llm: {
      async chat({ role }) {
        if (role === 'verification') {
          httpGenCalls += 1;
          return { content: JSON.stringify({ httpTestCode: httpWithWrongChannel }) };
        }
        return { content: JSON.stringify({ verdict: 'pass', summary: 'pass', issues: [] }) };
      },
    },
    spec: BASE_SPEC,
    testPlan: {
      testMatrix: [
        ...THREE_ROW_TEST_PLAN.testMatrix,
        { id: 'TM-004', reqId: 'REQ-001', dimension: '桌面列表', scenario: '桌面端列表', inputType: 'positive', viewport: 'desktop', expectedResult: '显示列表' },
      ],
    },
    requirements: '新增任务与桌面端展示',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: '5'.repeat(40),
    rootDir,
    startRuntime: createLocalSqliteRuntime(),
    runBrowser: true,
    tracer,
    async authorBrowser(args) {
      authorCalls.push({ feedback: args.feedback, resumeCode: args.resumeCode ?? null });
      if (authorCalls.length === 1) {
        return {
          code: browserR1Code,
          titles: ['[REQ-001][TM-004] 桌面端列表'],
          applicationFailures: [],
          repairNotes: [],
        };
      }
      return {
        code: browserR2Code,
        titles: ['[REQ-001][TM-004] 桌面端列表', '[REQ-001][TM-003] 桌面端新增'],
        applicationFailures: [],
        repairNotes: [],
      };
    },
    runBrowserStage: buildMockBrowserRunner(titles => titles.map((title, idx) => ({
      name: `${title} (desktop)`,
      title,
      caseId: `case-${idx + 1}`,
      project: 'desktop',
      passed: true,
      skipped: false,
    }))),
  });

  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.routing, 'accepted');
  assert.equal(result.rounds.length, 2);
  assert.equal(httpGenCalls, 1, 'HTTP suite must be preserved without regenerating when only browser matrix item is missing');
  assert.equal(authorCalls.length, 2);

  // Round 1 gap must target browser.test.mjs with exact wrong-channel criterion
  const r1Gap = result.rounds[0].review.blockingVerificationGaps[0];
  assert.equal(r1Gap.target, 'browser.test.mjs');
  assert.equal(r1Gap.matrixGap.id, 'TM-003');
  assert.equal(r1Gap.matrixGap.targetSuite, 'browser');
  assert.equal(r1Gap.matrixGap.reason, '仅有接口用例，缺少桌面浏览器执行证据');
  assert.equal(resolveVerificationGapRetryNode(r1Gap), 'e2e_test');

  // Round 2 authorBrowser receives feedback without resumeCode so browserTitles can add [TM-003]
  assert.equal(authorCalls[1].resumeCode, null);
  assert.equal(authorCalls[1].feedback.issues[0].matrixGap.id, 'TM-003');
  assert.equal(authorCalls[1].feedback.issues[0].target, 'browser.test.mjs');
});

test('SE-O5: NFR missing execution evidence and latency sample shortage route to HTTP supplement, while unaffected HTTP batches are preserved', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-o-nfr-batch-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const nfrSpec = {
    title: 'NFR App',
    requirements: [
      { id: 'REQ-001', title: 'R1' },
      { id: 'REQ-002', title: 'R2' },
      { id: 'REQ-003', title: 'R3' },
      { id: 'REQ-004', title: 'R4' },
      { id: 'REQ-005', title: 'R5' },
    ],
    nonFunctionalRequirements: [
      { id: 'NFR-001', category: 'security', requirement: 'API requires login', testableClause: '未携带凭据返回 401' },
      { id: 'NFR-002', category: 'performance', requirement: '列表延迟', testableClause: '列表接口至少 5 次请求，P95 < 500ms' },
    ],
    apiRoutes: ['GET /api/items', 'POST /api/items', 'GET /api/private'],
  };
  const nfrTestPlan = {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '正常新增' },
      { id: 'TM-002', reqId: 'REQ-001', viewport: 'api', inputType: 'negative', scenario: '空标题400' },
      { id: 'TM-005', reqId: 'REQ-005', viewport: 'api', inputType: 'positive', scenario: '查询列表' },
      { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api', inputType: 'security', scenario: '未认证返回401' },
      { id: 'TM-NFR-002', reqId: 'NFR-002', viewport: 'api', inputType: 'boundary', scenario: '至少5次列表请求P95<500ms' },
    ],
  };

  const batch1Initial = [
    HTTP_HEADER,
    'test("[REQ-001][TM-001][TM-002] CRUD", async () => {',
    '  await resetApp();',
    '  assert.equal((await requestJson("/api/items", { method: "POST", body: { title: "A" } })).status, 201);',
    '  assert.equal((await requestJson("/api/items", { method: "POST", body: { title: "" } })).status, 400);',
    '});',
    'test("[TM-NFR-002] 仅采样2次", async () => {',
    '  assert.equal((await requestJson("/api/items")).status, 200);',
    '  assert.equal((await requestJson("/api/items")).status, 200);',
    '});',
  ].join('\n');

  const batch1Fixed = [
    batch1Initial,
    'test("[NFR-001][TM-NFR-001] 未认证返回401", async () => {',
    '  const res = await requestJson("/api/private");',
    '  assert.equal(res.status, 401);',
    '});',
    'test("[NFR-002][TM-NFR-002] 补足5次请求采样", async () => {',
    '  for (let i = 0; i < 5; i += 1) {',
    '    const res = await requestJson("/api/items");',
    '    assert.equal(res.status, 200);',
    '  }',
    '});',
  ].join('\n');

  const batch2Code = [
    HTTP_HEADER,
    'test("[REQ-005][TM-005] 查询列表", async () => {',
    '  const res = await requestJson("/api/items");',
    '  assert.equal(res.status, 200);',
    '});',
  ].join('\n');

  const verPurposes = [];
  const result = await runAgenticAcceptance({
    llm: {
      async chat({ role, purpose }) {
        if (role === 'verification') {
          verPurposes.push(purpose);
          if (purpose === 'generate_http_script_1') return { content: JSON.stringify({ httpTestCode: batch1Initial }) };
          if (purpose === 'generate_http_script_2') return { content: JSON.stringify({ httpTestCode: batch2Code }) };
          if (purpose === 'revise_http_script_1') return { content: JSON.stringify({ httpTestCode: batch1Fixed }) };
          assert.fail(`Unaffected batch 2 should not be regenerated; unexpected purpose=${purpose}`);
        }
        return { content: JSON.stringify({ verdict: 'pass', summary: 'pass', issues: [] }) };
      },
    },
    spec: nfrSpec,
    testPlan: nfrTestPlan,
    requirements: '任务与鉴权性能要求',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: '6'.repeat(40),
    rootDir,
    startRuntime: createLocalSqliteRuntime(),
    runBrowser: false,
  });

  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.rounds.length, 2);
  assert.deepEqual(verPurposes, ['generate_http_script_1', 'generate_http_script_2', 'revise_http_script_1']);

  const r1Gaps = result.rounds[0].review.blockingVerificationGaps;
  const gapById = Object.fromEntries(r1Gaps.map(g => [g.matrixGap.id, g]));
  assert.ok(gapById['TM-NFR-001'], 'missing NFR security matrix item must be caught');
  assert.equal(gapById['TM-NFR-001'].target, 'http.test.mjs');
  assert.ok(gapById['TM-NFR-002'], 'insufficient NFR latency sample count must be caught');
  assert.match(gapById['TM-NFR-002'].matrixGap.reason, /已采集 2 次，要求 5 次/u);
});

test('SE-O6: anti-gaming criteria enforce zero-HTTP-request, stale candidate version, and bare/substring ID boundaries without tag-only downgrade', () => {
  const commit = 'a'.repeat(40);
  const hash = 'h'.repeat(64);
  const testPlan = {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '正常新增' },
      { id: 'TM-002', reqId: 'REQ-001', viewport: 'api', inputType: 'negative', scenario: '空标题400' },
    ],
  };

  // 1. Zero recorded HTTP requests on TM-002 cannot pass
  const zeroHttp = evaluateAcceptanceMatrixGaps({
    testPlan,
    spec: BASE_SPEC,
    candidateCommit: commit,
    sourceHash: hash,
    runBrowser: false,
    execution: {
      http: {
        cases: [
          { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-002] 空标题400', passed: true, recordedRequests: 0, requestLog: [] },
        ],
      },
      browserSuite: { skipped: true, cases: [] },
    },
  });
  assert.equal(zeroHttp.missingMatrixItems.length, 1);
  assert.equal(zeroHttp.missingMatrixItems[0].id, 'TM-002');
  assert.equal(zeroHttp.missingMatrixItems[0].reason, '关联接口用例无真实 HTTP 请求记录');

  // 2. Stale candidate version case cannot verify current candidate
  const staleVersion = evaluateAcceptanceMatrixGaps({
    testPlan,
    spec: BASE_SPEC,
    candidateCommit: commit,
    sourceHash: hash,
    runBrowser: false,
    execution: {
      http: {
        cases: [
          { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1, candidateCommit: commit },
          { name: '[REQ-001][TM-002] 空标题400', passed: true, recordedRequests: 1, candidateCommit: 'b'.repeat(40) },
        ],
      },
      browserSuite: { skipped: true, cases: [] },
    },
  });
  assert.equal(staleVersion.missingMatrixItems.length, 1);
  assert.equal(staleVersion.missingMatrixItems[0].id, 'TM-002');
  assert.match(staleVersion.missingMatrixItems[0].reason, /旧候选版本/u);

  // 3. Bare TM-002 or substring [TM-0020] cannot satisfy TM-002
  const bareAndSubstring = evaluateAcceptanceMatrixGaps({
    testPlan,
    spec: BASE_SPEC,
    candidateCommit: commit,
    sourceHash: hash,
    runBrowser: false,
    execution: {
      http: {
        cases: [
          { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-0020] mentions TM-002 in prose', passed: true, recordedRequests: 1 },
        ],
      },
      browserSuite: { skipped: true, cases: [] },
    },
  });
  assert.equal(bareAndSubstring.missingMatrixItems.length, 1);
  assert.equal(bareAndSubstring.missingMatrixItems[0].id, 'TM-002');
  assert.equal(bareAndSubstring.missingMatrixItems[0].reason, '缺少对应执行证据');

  // 4. Declared spec NFR satisfied by [NFR-001] (without [TM-NFR-001]) stays compatible with release NFR rules
  const nfrSpec = {
    nonFunctionalRequirements: [
      { id: 'NFR-001', category: 'security', requirement: 'API requires login', testableClause: 'Anonymous returns 401' },
      { id: 'NFR-002', category: 'usability', requirement: 'Mobile layout', testableClause: '390px no overflow' },
    ],
  };
  const nfrPlan = {
    testMatrix: [
      { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api', inputType: 'security', scenario: '401 check' },
      { id: 'TM-NFR-002', reqId: 'NFR-002', viewport: 'desktop', inputType: 'boundary', scenario: '390px layout' },
    ],
  };
  const nfrCompatible = evaluateAcceptanceMatrixGaps({
    testPlan: nfrPlan,
    spec: nfrSpec,
    candidateCommit: commit,
    sourceHash: hash,
    runBrowser: true,
    execution: {
      http: { cases: [{ name: '[NFR-001] anonymous 401', passed: true, recordedRequests: 1 }] },
      browserSuite: { skipped: false, cases: [{ name: '[TM-NFR-002] desktop layout', project: 'desktop', passed: true }] },
    },
  });
  assert.deepEqual(nfrCompatible.missingMatrixItems, []);
});

test('SE-O7: compatibility preserved for matrix-less, single-REQ match, multi-tag, runBrowser=false partial run, pause, incomplete review, and code_defect routing', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-o-compat-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const runtime = createLocalSqliteRuntime();

  const passLlm = script => ({
    async chat({ role }) {
      if (role === 'verification') return { content: JSON.stringify({ httpTestCode: script }) };
      return { content: JSON.stringify({ verdict: 'pass', summary: 'ok', issues: [] }) };
    },
  });

  // 1. Matrix-less
  const noMatrix = await runAgenticAcceptance({
    llm: passLlm(HTTP_SINGLE_REQ),
    spec: BASE_SPEC,
    testPlan: null,
    requirements: '新增任务',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: '7'.repeat(40),
    rootDir,
    startRuntime: runtime,
    runBrowser: false,
  });
  assert.equal(noMatrix.status, 'passed');
  assert.equal(noMatrix.rounds.length, 1);

  // 2. Single-row REQ matching without explicit [TM-001]
  const singleRow = await runAgenticAcceptance({
    llm: passLlm(HTTP_SINGLE_REQ),
    spec: BASE_SPEC,
    testPlan: { testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', viewport: 'api', scenario: '正常新增' }] },
    requirements: '新增任务',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: '8'.repeat(40),
    rootDir,
    startRuntime: runtime,
    runBrowser: false,
  });
  assert.equal(singleRow.status, 'passed');
  assert.equal(singleRow.rounds.length, 1);

  // 3. Legitimate multi-tag + partial run (runBrowser=false ignores desktop TM-003)
  const multiTagPartial = await runAgenticAcceptance({
    llm: passLlm(HTTP_MULTI_TAG),
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '新增任务与空标题校验',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: '9'.repeat(40),
    rootDir,
    startRuntime: runtime,
    runBrowser: false,
  });
  assert.equal(multiTagPartial.status, 'passed');
  assert.equal(multiTagPartial.rounds.length, 1);

  // 4. Pause boundary stays paused without invoking review
  const paused = await runAgenticAcceptance({
    llm: passLlm(HTTP_ONLY_TM001),
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '新增任务',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: 'a'.repeat(40),
    rootDir,
    startRuntime: runtime,
    runBrowser: false,
    onAcceptanceBoundary: async () => true,
  });
  assert.equal(paused.status, 'paused');

  // 5. Incomplete review preserves reviewIncomplete/stalled even when TM-002 is missing
  const incomplete = await runAgenticAcceptance({
    llm: {
      async chat({ role }) {
        if (role === 'verification') return { content: JSON.stringify({ httpTestCode: HTTP_ONLY_TM001 }) };
        return { content: 'not valid json at all' };
      },
    },
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '新增任务',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: 'b'.repeat(40),
    rootDir,
    startRuntime: runtime,
    runBrowser: false,
  });
  assert.equal(incomplete.status, 'failed');
  assert.equal(incomplete.routing, 'stalled');
  assert.equal(incomplete.reviewIncomplete, true);
  assert.equal(incomplete.rounds.length, 1);

  // 6. Existing code_defect routing is preserved untouched even when TM-002 is missing
  const codeDefect = await runAgenticAcceptance({
    llm: {
      async chat({ role }) {
        if (role === 'verification') return { content: JSON.stringify({ httpTestCode: HTTP_ONLY_TM001 }) };
        return {
          content: JSON.stringify({
            verdict: 'fail',
            summary: 'Missing validation in src/app.mjs',
            issues: [{
              category: 'code_defect',
              severity: 'blocking',
              key: 'empty_title_defect',
              title: 'Empty title defect',
              detail: 'Fix POST /api/items validation.',
              target: 'src/app.mjs',
            }],
          }),
        };
      },
    },
    spec: BASE_SPEC,
    testPlan: THREE_ROW_TEST_PLAN,
    requirements: '新增任务',
    candidateFiles: VALID_APP_FILES,
    candidateCommit: 'c'.repeat(40),
    rootDir,
    startRuntime: runtime,
    runBrowser: false,
  });
  assert.equal(codeDefect.status, 'failed');
  assert.equal(codeDefect.routing, 'rework_code');
  assert.equal(codeDefect.rounds.length, 1);
  assert.equal(codeDefect.review.blockingVerificationGaps.length, 0);
});
