import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { assertNoBrowserRelaxation, assertNoHttpRelaxation, runAcceptanceSuiteOnWorkspace } from '../lib/agentic/acceptance.mjs';
import { launchEdgeBrowser, runBrowserStageOnWorkspace } from '../lib/agentic/acceptance/runner.mjs';
import { verifyAndHeal } from '../lib/agentic/acceptance/playwright-agents.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';

const HTTP_HEADER = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { requestJson } from "./harness.mjs";';
const PW_HEADER = 'import { test, expect } from "./fixtures.mjs";\n';
const PW_TITLE = '[REQ-002] delete Task A keeps Task B';
const STUB_FILES = [{ path: 'src/app.mjs', content: 'export function createApp() { return { async handle() { return { status: 200, body: "ok" }; }, close() {} }; }\n' }];

function renderTodoHtml(items) {
  const row = it => `<li data-testid="todo-row" data-id="${it.id}"><span data-testid="todo-title">${it.title}</span>`
    + `<button type="button" data-testid="delete-todo" data-id="${it.id}">Delete</button></li>`;
  return `<!doctype html><html><body><main><h1>Todos</h1><p data-testid="todo-count">${items.length}</p>`
    + `<ul data-testid="todo-list">${items.map(row).join('')}</ul></main><script>
const list = document.querySelector('[data-testid="todo-list"]');
const count = document.querySelector('[data-testid="todo-count"]');
list.addEventListener('click', async e => {
  const btn = e.target.closest('[data-testid="delete-todo"]');
  if (!btn) return;
  const { items } = await (await fetch('/api/todos/' + btn.dataset.id, { method: 'DELETE' })).json();
  count.textContent = String(items.length);
  list.innerHTML = items.map(it => '<li data-testid="todo-row" data-id="' + it.id + '"><span data-testid="todo-title">'
    + it.title + '</span><button type="button" data-testid="delete-todo" data-id="' + it.id + '">Delete</button></li>').join('');
});
</script></body></html>`;
}

function readJsonBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function handleTodoPost(req, res, state, opts) {
  const body = await readJsonBody(req);
  const title = typeof body.title === 'string' ? body.title : '';
  if (!title.trim() && !opts.acceptEmptyTitle) { sendJson(res, 400, { error: 'Title is required' }); return; }
  const created = { id: String(++state.seq), title };
  state.items = [...state.items, created];
  opts.onState?.(state.items);
  sendJson(res, 201, created);
}

async function handleTodoRequest(req, res, state, opts) {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(renderTodoHtml(state.items));
    return;
  }
  if (req.method === 'GET' && req.url === '/api/todos') { sendJson(res, 200, { items: state.items }); return; }
  if (req.method === 'POST' && req.url === '/api/todos') { await handleTodoPost(req, res, state, opts); return; }
  if (req.method === 'DELETE' && req.url?.startsWith('/api/todos/')) {
    const id = req.url.slice('/api/todos/'.length);
    const dropId = opts.deleteWrongRow ? (state.items.find(it => it.id !== id)?.id ?? id) : id;
    state.items = state.items.filter(it => it.id !== dropId);
    opts.onState?.(state.items);
    sendJson(res, 200, { items: state.items });
    return;
  }
  sendJson(res, 404, { error: 'Not found' });
}

function createTodoRuntime(opts = {}) {
  return async () => {
    const state = { items: [{ id: '1', title: 'Task A' }, { id: '2', title: 'Task B' }], seq: 2 };
    const server = createServer((req, res) => { void handleTodoRequest(req, res, state, opts); });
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

async function createTempWorkspace(t) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'se-l-defect-replay-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: STUB_FILES });
  return workspace;
}

function hasInstalledEdge() {
  if (process.platform !== 'win32') return false;
  return [process.env.EDGE_EXE, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']
    .filter(Boolean).some(p => existsSync(p));
}

async function launchBrowserOrSkip(t) {
  try {
    return await launchEdgeBrowser({ timeoutMs: 20_000 });
  } catch (error) {
    if (!hasInstalledEdge() && /executable doesn't exist|not found|channel|cannot find|no such file/iu.test(error?.message ?? '')) {
      t.skip('Microsoft Edge not installed on this host.');
      return null;
    }
    throw error;
  }
}

function mockHealerSession() {
  const writes = [];
  const failure = {
    project: 'desktop',
    snapshot: 'listitem "Task A" button "Delete"; listitem "Task B" button "Delete"',
    completed: { test_run: 'Error: locator not found: getByTestId("delete-task-a-legacy")\n> 3 | await page.getByTestId("delete-task-a-legacy").click();', test_debug: 'Paused on error' },
  };
  return {
    writes,
    session: {
      tools: () => [{ function: { name: 'generator_write_test', parameters: { properties: {} } } }],
      async journal() { return '# Steps\n'; },
      async write(file, code) { writes.push({ file, code }); },
      async runCase() { return writes.length === 1 ? failure : null; },
    },
  };
}

const healerWrite = code => ({
  finishReason: 'tool_calls',
  toolCalls: [{ id: 'tc-write', name: 'generator_write_test', arguments: { code }, argumentsText: JSON.stringify({ code }) }],
});

test('HTTP empty-title defect replay: freeze blocks <500 relaxation, allows benign rename, and catches 201 fault', async t => {
  const workspace = await createTempWorkspace(t);
  const httpBase = `${HTTP_HEADER}\ntest("[REQ-001] reject empty title", async () => {\n`
    + '  const res = await requestJson("/api/todos", { method: "POST", body: { title: "" } });\n  assert.equal(res.status, 400);\n});\n';
  const httpWeakened = httpBase.replace('assert.equal(res.status, 400);', 'assert.ok(res.status < 500);');
  const httpBenign = httpBase.replace('const res =', 'const reply =').replace('assert.equal(res.status, 400);', 'assert.strictEqual(reply.status, 400);');

  assert.throws(() => assertNoHttpRelaxation(httpBase, httpWeakened), /201.*relaxation|relaxation/iu);
  assert.doesNotThrow(() => assertNoHttpRelaxation(httpBase, httpBenign));

  const runHttp = (code, opts) => runAcceptanceSuiteOnWorkspace({ workspace, httpTestCode: code, runBrowser: false, startRuntime: createTodoRuntime(opts) });
  let storedInFault = null;
  const masked = await runHttp(httpWeakened, { acceptEmptyTitle: true, onState: items => { storedInFault = items; } });
  assert.equal(masked.ok, true);
  assert.equal(storedInFault?.length, 3);
  assert.equal(storedInFault?.at(-1)?.title, '');

  const onNormal = await runHttp(httpBenign, { acceptEmptyTitle: false });
  assert.equal(onNormal.ok, true, JSON.stringify(onNormal.http.failures));
  assert.equal(onNormal.http.passed, 1);

  const onFaulty = await runHttp(httpBenign, { acceptEmptyTitle: true });
  assert.equal(onFaulty.ok, false);
  assert.equal(onFaulty.http.failed, 1);
  assert.match(onFaulty.http.failures[0]?.message ?? '', /201[\s\S]*400|400[\s\S]*201/u);
  assert.doesNotMatch(onFaulty.http.failures[0]?.message ?? '', /timeout|deadline/iu);
});

test('Playwright delete-wrong-row defect replay: repair blocks visibility downgrade, accepts locator fix, and catches wrong deletion', async t => {
  const pwInitial = PW_HEADER + [
    `test("${PW_TITLE}", async ({ page }) => {`,
    '  await page.getByTestId("delete-task-a-legacy").click();',
    '  await expect(page.getByTestId("todo-count")).toHaveText("1");',
    '  await expect(page.getByTestId("todo-row")).toHaveCount(1);',
    '  const titles = await page.getByTestId("todo-title").allTextContents();',
    '  expect(titles).not.toContain("Task A");',
    '  expect(titles).toContain("Task B");',
    '});',
  ].join('\n');
  const pwVisibilityOnly = `${PW_HEADER}test("${PW_TITLE}", async ({ page }) => {\n  await expect(page.getByTestId("delete-todo").first()).toBeVisible();\n});`;
  const pwClickThenVisibility = `${PW_HEADER}test("${PW_TITLE}", async ({ page }) => {\n`
    + '  await page.getByTestId("todo-row").filter({ hasText: "Task A" }).getByTestId("delete-todo").click();\n'
    + '  await expect(page.getByTestId("delete-todo").first()).toBeVisible();\n});';
  const pwLocatorFix = pwInitial.replace('page.getByTestId("delete-task-a-legacy")', 'page.getByTestId("todo-row").filter({ hasText: "Task A" }).getByTestId("delete-todo")');
  const specCase = { name: PW_TITLE, file: 'tests/case-1.spec.mjs' };

  assert.throws(() => assertNoBrowserRelaxation(pwInitial, pwClickThenVisibility), { code: 'playwright_relaxation' });

  const bad = mockHealerSession();
  await assert.rejects(
    verifyAndHeal(bad.session, { repairNotes: [], applicationFailures: [], requirements: '删除 A 后仅剩 B。', chat: async () => healerWrite(pwVisibilityOnly) }, specCase, pwInitial),
    { code: 'playwright_relaxation' },
  );
  assert.equal(bad.writes.length, 1);

  const good = mockHealerSession();
  let turn = 0;
  const repairedBody = await verifyAndHeal(good.session, {
    repairNotes: [], applicationFailures: [], requirements: '删除 A 后仅剩 B。',
    async chat({ messages }) {
      turn += 1;
      if (turn === 1) return healerWrite(pwVisibilityOnly);
      assert.match(messages.at(-1).content, /relaxation/iu);
      return healerWrite(pwLocatorFix);
    },
  }, specCase, pwInitial);
  assert.equal(turn, 2);
  const acceptedSpec = `${PW_HEADER}${repairedBody}\n`;

  const edge = await launchBrowserOrSkip(t);
  if (!edge) return;
  t.after(async () => { assert.equal((await edge.close()).terminationConfirmed, true); });

  const workspace = await createTempWorkspace(t);
  const httpStub = `${HTTP_HEADER}\ntest("[REQ-001] ok", async () => { assert.equal((await requestJson("/api/todos")).status, 200); });\n`;
  const runBrowser = (browserTestCode, deleteWrongRow) => runBrowserStageOnWorkspace({
    workspace, httpTestCode: httpStub, browserTestCode, browserTitles: [PW_TITLE], runBrowser: true,
    launchBrowser: async () => ({ ...edge, close: async () => ({ kind: 'browser', terminationConfirmed: true }) }),
    startRuntime: createTodoRuntime({ deleteWrongRow }),
  }, { ok: true, terminationConfirmed: true, reused: true });

  assert.equal((await runBrowser(pwClickThenVisibility, true)).browserSuite.ok, true);

  const onNormal = await runBrowser(acceptedSpec, false);
  assert.equal(onNormal.ok, true, JSON.stringify(onNormal.browserSuite.failures));
  assert.equal(onNormal.browserSuite.passed, 1);

  const onFaulty = await runBrowser(acceptedSpec, true);
  assert.equal(onFaulty.ok, false);
  assert.equal(onFaulty.browserSuite.failed, 1);
  const failureMsg = onFaulty.browserSuite.failures[0]?.message ?? '';
  assert.match(failureMsg, /Task A/u);
  assert.doesNotMatch(failureMsg, /timed out|timeout/iu);
});
