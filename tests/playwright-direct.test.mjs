import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { extractWhiteboxUiContext, formatDomSnapshot } from '../lib/agentic/acceptance/playwright-probe.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const HEADER = 'import { test, expect } from "./fixtures.mjs";';
const CANDIDATE_COMMIT = 'a'.repeat(40);

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Demo Tracker</title></head>
<body>
  <main data-testid="app-shell">
    <h1>任务看板</h1>
    <form data-testid="create-form">
      <input data-testid="title-input" name="title" placeholder="输入标题" required>
      <select data-testid="priority-select" name="priority">
        <option value="normal">普通</option>
        <option value="high">紧急</option>
      </select>
      <button type="submit" data-testid="submit-btn">新增任务</button>
    </form>
    <p data-testid="status-banner"></p>
    <ul data-testid="item-list"></ul>
  </main>
  <script src="/app.js"></script>
</body>
</html>`;

const APP_JS = `const form = document.querySelector('[data-testid="create-form"]');
const input = document.querySelector('[data-testid="title-input"]');
const select = document.querySelector('[data-testid="priority-select"]');
const banner = document.querySelector('[data-testid="status-banner"]');
const list = document.querySelector('[data-testid="item-list"]');

async function render() {
  const res = await fetch('/api/items');
  const data = await res.json();
  list.innerHTML = data.items.map(item =>
    '<li data-testid="item-row">' + item.title + ' [' + item.priority + ']</li>'
  ).join('');
}

form.addEventListener('submit', async e => {
  e.preventDefault();
  const res = await fetch('/api/items', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: input.value.trim(), priority: select.value }),
  });
  const data = await res.json();
  if (!res.ok) {
    banner.textContent = data.error || '创建失败';
    return;
  }
  input.value = '';
  banner.textContent = '已创建：' + data.title;
  await render();
});

render();
`;

const CANDIDATE_FILES = [
  { path: 'src/app.mjs', content: 'export function createApp() { return { async handle() { return { status: 200, body: "ok" }; }, close() {} }; }\n' },
  { path: 'public/index.html', content: INDEX_HTML },
  { path: 'public/app.js', content: APP_JS },
];

const HTTP_TEST_CODE = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'test("[REQ-001] list items", async () => {',
  '  const res = await requestJson("/api/items");',
  '  assert.equal(res.status, 200);',
  '  assert.ok(Array.isArray(res.json.items));',
  '});',
].join('\n');

function createDemoRuntime({ extraHtml = '' } = {}) {
  return async () => {
    const items = [];
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(INDEX_HTML.replace('</body>', `${extraHtml}</body>`));
        return;
      }
      if (req.method === 'GET' && req.url === '/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(APP_JS);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/items') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/items') {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (!String(body.title || '').trim()) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: '标题不能为空' }));
            return;
          }
          const created = { id: items.length + 1, title: body.title, priority: body.priority || 'normal' };
          items.push(created);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify(created));
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}/`,
      async stop() {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        return { status: 'stopped', sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

test('extractWhiteboxUiContext and formatDomSnapshot expose real data-testid and controls while ignoring backend/minified files', () => {
  const ui = extractWhiteboxUiContext([
    { path: 'src/server-secret.mjs', content: 'const SECRET_KEY = "never-expose";' },
    { path: 'public/vendor/lib.min.js', content: 'minified()' },
    { path: 'public/app.js', content: APP_JS },
    { path: 'public/index.html', content: INDEX_HTML },
  ]);
  assert.ok(ui.indexOf('public/index.html') < ui.indexOf('public/app.js'));
  assert.match(ui, /data-testid="submit-btn"/u);
  assert.match(ui, /已创建：/u);
  assert.doesNotMatch(ui, /SECRET_KEY|never-expose|minified/u);

  const formatted = formatDomSnapshot({
    pathname: '/',
    title: 'Demo Tracker',
    headings: [{ tag: 'h1', testId: '', text: '任务看板' }],
    controls: [
      { tag: 'select', visible: true, testId: 'priority-select', parentTestId: 'create-form', options: [{ value: 'normal', label: '普通' }, { value: 'high', label: '紧急' }] },
      { tag: 'button', visible: true, testId: 'submit-btn', label: '新增任务', parentTestId: 'create-form', disabled: false },
    ],
    testIds: [{ testId: 'status-banner', tag: 'p', visible: true, text: '已创建：Alpha' }],
    requests: ['GET /api/items 200', 'POST /api/items 201'],
    visibleText: '任务看板 新增任务 已创建：Alpha',
  });
  assert.match(formatted, /data-testid="priority-select"/u);
  assert.match(formatted, /options=\[normal:普通, high:紧急\]/u);
  assert.match(formatted, /in=\[create-form\]/u);
  assert.match(formatted, /POST \/api\/items 201/u);
});

test('Plan 1 default direct mode authors 2 E2E scenarios in 2 LLM calls with live DOM probe, whitebox UI, native CLI, and verifiable ZIP', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-direct-pass-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const calls = [];
  const tracer = createPipelineTracer();
  const title1 = '[REQ-001] 首页渲染表单与选项';
  const title2 = '[REQ-002] 新增紧急任务并刷新持久化';

  const code1 = [
    HEADER,
    `test(${JSON.stringify(title1)}, async ({ page }) => {`,
    '  await expect(page.getByTestId("submit-btn")).toBeVisible();',
    '  await expect(page.getByTestId("priority-select")).toHaveValue("normal");',
    '});',
  ].join('\n');
  const code2 = [
    HEADER,
    `test(${JSON.stringify(title2)}, async ({ page }) => {`,
    '  await page.getByTestId("title-input").fill("交付验收");',
    '  await page.getByTestId("priority-select").selectOption("high");',
    '  await page.getByTestId("submit-btn").click();',
    '  await expect(page.getByTestId("status-banner")).toHaveText("已创建：交付验收");',
    '  await expect(page.getByTestId("item-row").filter({ hasText: "交付验收 [high]" })).toBeVisible();',
    '  await page.reload();',
    '  await expect(page.getByTestId("item-row").filter({ hasText: "交付验收 [high]" })).toBeVisible();',
    '});',
  ].join('\n');

  const llm = {
    async chat({ purpose, messages, tools }) {
      calls.push(purpose);
      const prompt = messages.map(m => m.content).join('\n');
      if (purpose.startsWith('generate_http')) return { content: HTTP_TEST_CODE };
      if (purpose === 'playwright_planner') {
        assert.equal(tools, undefined, 'Direct mode must not pass MCP tool schemas');
        assert.match(prompt, /data-testid="priority-select"/u);
        assert.match(prompt, /high:紧急/u);
        assert.doesNotMatch(prompt, /ws:\/\/|127\.0\.0\.1:|node_modules/u);
        return {
          content: JSON.stringify({
            overview: '核心桌面流程',
            suites: [{
              name: 'Desktop',
              tests: [
                { name: title1, steps: [{ perform: '打开首页', expect: ['显示新增按钮与默认优先级'] }] },
                { name: title2, steps: [{ perform: '输入标题选择紧急并提交后刷新', expect: ['列表与状态栏显示且刷新保留'] }] },
              ],
            }],
          }),
        };
      }
      if (purpose === 'playwright_generator') {
        assert.equal(tools, undefined, 'Direct mode must not pass MCP tool schemas');
        assert.match(prompt, /### File: public\/index\.html/u);
        assert.match(prompt, /### File: public\/app\.js/u);
        assert.match(prompt, /data-testid="status-banner"/u);
        return {
          content: JSON.stringify({
            tests: [
              { name: title1, code: code1 },
              { name: title2, code: code2 },
            ],
          }),
        };
      }
      assert.equal(purpose, 'independent_review');
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: 'Verified directly.',
          issues: [],
          checklist: buildValidReviewChecklist('All desktop E2E scenarios passed.'),
        }),
      };
    },
  };

  const result = await runAgenticAcceptance({
    rootDir,
    candidateCommit: CANDIDATE_COMMIT,
    candidateFiles: CANDIDATE_FILES,
    requirements: '用户可以查看表单、新增任务并选择优先级，刷新后保留。',
    llm,
    tracer,
    startRuntime: createDemoRuntime(),
    runBrowser: true,
    maxTestRounds: 1,
  });

  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(
    calls.filter(c => c.startsWith('playwright_')),
    ['playwright_planner', 'playwright_generator'],
    '2 scenarios should require only 1 planner + 1 batch generator call (0 MCP calls)',
  );
  assert.equal(tracer.snapshot().e2e_test.logs.filter(l => l.category === 'playwright_mcp').length, 0);
  assert.ok(tracer.snapshot().e2e_test.logs.some(l => l.category === 'playwright_dom_probe'));
  assert.equal(result.execution.browserSuite.passed, 2);
  assert.equal(result.execution.browserSuite.runner, 'playwright-test');

  const sealed = await sealAgenticDeliveryArchive({
    projectId: 'direct-demo',
    runId: 'run-1',
    requirements: '用户可以查看表单、新增任务并选择优先级，刷新后保留。',
    spec: {},
    files: CANDIDATE_FILES,
    candidateCommit: CANDIDATE_COMMIT,
    acceptance: result,
  });
  const { entries } = readWebArchiveEntries(sealed.zipBytes);
  assert.doesNotMatch(entries.get('delivery/acceptance/fixtures.mjs').content, /TASKFLOW_FAILURE_DIR/u);
  const verified = await verifyAgenticDeliveryArchive({
    zipBytes: sealed.zipBytes,
    expectedSha256: sealed.sha256,
    outputDir: rootDir,
    startRuntime: createDemoRuntime(),
    runBrowser: true,
    coldStartCheck: false,
  });
  assert.equal(verified.status, 'checks_passed', JSON.stringify(verified.browserSuite?.failures));
  assert.equal(verified.browserSuite.passed, 2);
});

test('Plan 1 captures failure-instant DOM & API snapshot and repairs only the broken scenario in 1 healer call', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-direct-heal-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const calls = [];
  const title1 = '[REQ-001] 首页按钮可见';
  const title2 = '[REQ-002] 创建任务显示状态栏';
  const good1 = `${HEADER}\ntest(${JSON.stringify(title1)}, async ({ page }) => { await expect(page.getByTestId("submit-btn")).toBeVisible(); });`;
  const broken2 = [
    HEADER,
    `test(${JSON.stringify(title2)}, async ({ page }) => {`,
    '  await page.getByTestId("title-input").fill("修复演练");',
    '  await page.getByTestId("submit-btn").click();',
    '  await expect(page.getByTestId("wrong-banner")).toHaveText("已创建：修复演练", { timeout: 900 });',
    '});',
  ].join('\n');
  const fixed2 = broken2.replace('wrong-banner', 'status-banner');

  const llm = {
    async chat({ purpose, messages }) {
      calls.push(purpose);
      const prompt = messages.map(m => m.content).join('\n');
      if (purpose.startsWith('generate_http')) return { content: HTTP_TEST_CODE };
      if (purpose === 'playwright_planner') {
        return {
          content: JSON.stringify({
            overview: 'Two scenarios',
            suites: [{
              name: 'Desktop',
              tests: [
                { name: title1, steps: [{ perform: '打开首页', expect: ['按钮可见'] }] },
                { name: title2, steps: [{ perform: '提交任务', expect: ['状态栏显示已创建'] }] },
              ],
            }],
          }),
        };
      }
      if (purpose === 'playwright_generator') {
        return { content: JSON.stringify({ tests: [{ name: title1, code: good1 }, { name: title2, code: broken2 }] }) };
      }
      if (purpose === 'playwright_healer') {
        assert.match(prompt, /wrong-banner/u);
        assert.match(prompt, /Failure-Instant Live DOM/u);
        assert.match(prompt, /data-testid="status-banner".*已创建：修复演练/u);
        assert.match(prompt, /POST \/api\/items 201/u);
        assert.doesNotMatch(prompt, /ws:\/\/|127\.0\.0\.1:/u);
        return {
          content: JSON.stringify({
            action: 'patch',
            cause: 'selector',
            diagnosis: 'Actual banner testid in failure DOM is status-banner.',
            code: fixed2,
          }),
        };
      }
      assert.equal(purpose, 'independent_review');
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: 'Repaired cleanly.',
          issues: [],
          checklist: buildValidReviewChecklist('All scenarios passed after targeted repair.'),
        }),
      };
    },
  };

  const result = await runAgenticAcceptance({
    rootDir,
    candidateCommit: CANDIDATE_COMMIT,
    candidateFiles: CANDIDATE_FILES,
    requirements: '用户可以提交任务并看到状态栏提示。',
    llm,
    startRuntime: createDemoRuntime(),
    runBrowser: true,
    maxTestRounds: 1,
  });

  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(
    calls.filter(c => c.startsWith('playwright_')),
    ['playwright_planner', 'playwright_generator', 'playwright_healer'],
  );
  assert.equal(result.execution.browserSuite.passed, 2);
  assert.equal(result.execution.browserSuite.repairNotes.length, 1);
  assert.equal(result.execution.browserSuite.repairNotes[0].replay, 'passed');
});

test('Plan 1 records genuine business_defect and teardown browser errors without wasting extra repair loops', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-direct-defect-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const title = '[REQ-001] 首页无报错';
  const okTest = `${HEADER}\ntest(${JSON.stringify(title)}, async ({ page }) => { await expect(page.getByTestId("submit-btn")).toBeVisible(); });`;
  const calls = [];

  const llm = {
    async chat({ purpose }) {
      calls.push(purpose);
      if (purpose.startsWith('generate_http')) return { content: HTTP_TEST_CODE };
      if (purpose === 'playwright_planner') {
        return { content: JSON.stringify({ overview: 'Check errors', suites: [{ name: 'Desktop', tests: [{ name: title, steps: [{ perform: '打开首页', expect: ['无报错'] }] }] }] }) };
      }
      if (purpose === 'playwright_generator') {
        return { content: JSON.stringify({ tests: [{ name: title, code: okTest }] }) };
      }
      return { content: JSON.stringify({ verdict: 'fail', summary: 'Runtime error', issues: [{ key: 'console_err', title: 'Console error', category: 'code_defect', severity: 'blocking', detail: 'Console error on load', target: 'public/app.js' }] }) };
    },
  };

  const result = await runAgenticAcceptance({
    rootDir,
    candidateCommit: CANDIDATE_COMMIT,
    candidateFiles: CANDIDATE_FILES,
    requirements: '首页加载不能有控制台报错。',
    llm,
    startRuntime: createDemoRuntime({ extraHtml: '<script>console.error("fatal boom")</script>' }),
    runBrowser: true,
    maxTestRounds: 1,
  });

  assert.equal(result.routing, 'rework_code');
  assert.equal(calls.includes('playwright_healer'), false, 'Runtime console error should immediately record applicationFailure without calling healer');
  assert.ok(result.execution.browserSuite.failures.some(f => f.message.includes('fatal boom')));
});

test('Plan 1 resume repairs only the failed case from a frozen suite without replanning or re-running HTTP', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-direct-resume-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const title1 = '[REQ-001] 按钮存在';
  const title2 = '[REQ-002] 表单提交';
  const block1 = `{\ntest(${JSON.stringify(title1)}, async ({ page }) => { await expect(page.getByTestId("submit-btn")).toBeVisible(); });\n}`;
  const brokenBlock2 = `{\ntest(${JSON.stringify(title2)}, async ({ page }) => {\n  await page.getByTestId("title-input").fill("续跑测试");\n  await page.getByTestId("submit-btn").click();\n  await expect(page.getByTestId("missing-id")).toHaveText("已创建：续跑测试", { timeout: 800 });\n});\n}`;
  const fixed2 = `${HEADER}\ntest(${JSON.stringify(title2)}, async ({ page }) => {\n  await page.getByTestId("title-input").fill("续跑测试");\n  await page.getByTestId("submit-btn").click();\n  await expect(page.getByTestId("status-banner")).toHaveText("已创建：续跑测试");\n});`;

  const browserTestCode = [HEADER, block1, brokenBlock2].join('\n\n');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const previousScripts = {
    httpTestCode: HTTP_TEST_CODE,
    browserTestCode,
    browserTitles: [title1, title2],
    httpHash: hash(HTTP_TEST_CODE),
    browserHash: hash(browserTestCode),
  };

  const tracer = createPipelineTracer();
  const failed = await runAgenticAcceptance({
    rootDir,
    candidateCommit: CANDIDATE_COMMIT,
    candidateFiles: CANDIDATE_FILES,
    requirements: '提交表单后展示状态栏。',
    previousScripts,
    tracer,
    startRuntime: createDemoRuntime(),
    runBrowser: true,
    maxTestRounds: 1,
    llm: {
      async chat() {
        return { content: JSON.stringify({ verdict: 'fail', summary: 'Broken selector', issues: [{ key: 'sel', title: 'Selector', category: 'verification_gap', severity: 'blocking', detail: 'Fix selector', target: 'browser.test.mjs' }] }) };
      },
    },
  });
  assert.equal(failed.execution.browserSuite.passed, 1);
  assert.equal(failed.execution.browserSuite.failed, 1);

  const calls = [];
  const recovered = await runAgenticAcceptance({
    rootDir,
    candidateCommit: CANDIDATE_COMMIT,
    candidateFiles: CANDIDATE_FILES,
    requirements: '提交表单后展示状态栏。',
    previousScripts,
    resumeE2E: tracer.snapshot(),
    startRuntime: createDemoRuntime(),
    runBrowser: true,
    maxTestRounds: 1,
    llm: {
      async chat({ purpose, messages }) {
        calls.push(purpose);
        if (purpose === 'playwright_healer') {
          const prompt = messages.map(m => m.content).join('\n');
          assert.match(prompt, /data-testid="status-banner".*已创建：续跑测试/u);
          return { content: JSON.stringify({ action: 'patch', cause: 'selector', diagnosis: 'Use status-banner', code: fixed2 }) };
        }
        assert.equal(purpose, 'independent_review');
        return { content: JSON.stringify({ verdict: 'pass', summary: 'OK', issues: [], checklist: buildValidReviewChecklist('Resumed and passed.') }) };
      },
    },
  });

  assert.equal(recovered.status, 'passed', recovered.error);
  assert.deepEqual(calls, ['playwright_healer', 'independent_review']);
  assert.equal(recovered.execution.http.reused, true);
  assert.equal(recovered.execution.browserSuite.passed, 2);
});
