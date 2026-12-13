import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgenticAcceptance, validateAcceptanceScript } from '../lib/agentic/acceptance.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { startWebRuntime } from '../lib/runtime/web-runtime.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const html = '<button id="result" onclick="this.textContent=123">Press me</button>';
const files = [{ path: 'src/app.mjs', content: [
  'export function createApp() {',
  '  return { async handle(req) {',
  '    if (req.path === "/app.js") return { status: 200, headers: { "content-type": "text/javascript" },',
  '      body: \'document.getElementById("result").onclick = e => { e.target.textContent = "123"; };\' };',
  '    return { status: 200, headers: { "content-type": "text/html" },',
  '      body: \'<button id="result">Press me</button><script src="/app.js"></script>\' };',
  '  }, close() {} };',
  '}',
].join('\n') }];
const candidateCommit = 'd'.repeat(40);
const httpTestCode = [
  'import test from "node:test"; import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'test("[REQ-001] home", async () => assert.equal((await requestJson("/")).status, 200));',
].join('\n');
const first = '[REQ-001] Initial page';
const second = '[REQ-002] Button changes';
const header = 'import { test, expect } from "./fixtures.mjs";';
const read = header + '\ntest("' + first + '", async ({ page }) => { await expect(page.getByRole("button")).toHaveText("Press me"); });';
const click = [header, 'test("' + second + '", async ({ page }) => {',
  '  await page.getByRole("button").click();',
  '  await expect(page.locator("#result")).toHaveText("123", { timeout: 700 });',
  '});'].join('\n');
const broken = click.replace('locator("#result")', 'getByTestId("result")');

function tool(name, args) {
  return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'op-' + name, name, arguments: args, argumentsText: JSON.stringify(args) }] };
}

test('native tests keep runtime isolation without prescribing an assertion method or comparing source text', () => {
  assert.equal(validateAcceptanceScript(httpTestCode, 'http').ok, true);
  for (const code of [click, stockDraft, stockRepair, click.replace('123', '999'),
    click.replace('expect(', 'expect.soft('), click.replace('expect(', 'expect.configure({ timeout: 900 })('),
    click.replace('toHaveText', 'toContainText')]) {
    assert.equal(validateAcceptanceScript(code, 'browser').ok, true, code);
  }
  for (const code of [httpTestCode, click.replace('await expect', 'await import("node:fs"); await expect'),
    click.replace('await expect', 'process.exit(0); await expect'), click.replace('await expect', 'page.route("**", () => {}); await expect'),
    click + '\nexport * from "node:fs";', click + '\ntest.use({ baseURL: "https://invalid.example" });']) {
    assert.equal(validateAcceptanceScript(code, 'browser').ok, false, code);
  }
});

function fixtureRuntime(hits, pageHtml = html) {
  return async () => {
    const server = createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(pageHtml);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: 'http://127.0.0.1:' + server.address().port + '/', async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', sourceUnchanged: true, terminationConfirmed: true };
    } };
  };
}

function planner() {
  return tool('planner_save_plan', {
    overview: 'Two isolated user journeys', name: 'Demo', fileName: 'specs/demo.md',
    suites: [{ name: 'Portal', seedFile: 'tests/seed.spec.mjs', tests: [first, second].map((name, i) => ({
      name, file: 'tests/case-' + (i + 1) + '.spec.mjs', steps: [{ perform: i ? 'Click the button' : 'Observe the button', expect: [i ? '123' : 'Press me'] }],
    })) }],
  });
}

function model(calls) {
  let index = 0;
  return { async chat({ purpose, messages, tools }) {
    calls.push(purpose);
    const prompt = messages.map(m => m.content).join('\n');
    const names = tools?.map(t => t.function.name) ?? [];
    assert.equal(names.some(name => /unsafe|file_upload|navigate|storage_state|browser_route/u.test(name)), false);
    if (purpose.startsWith('generate_http')) return { content: httpTestCode };
    if (purpose === 'playwright_planner') {
      assert.match(prompt, /Press me/u);
      assert.ok(names.includes('planner_save_plan'));
      return planner();
    }
    if (purpose === 'playwright_generator') {
      if (messages.at(-1).role === 'user') {
        const target = prompt.match(/"Press me" \[ref=(\w+)\]/u)[1];
        return index ? tool('browser_click', { target, intent: 'Click it' })
          : tool('browser_verify_text_visible', { text: 'Press me', intent: 'Check button label' });
      }
      if (!messages.some(m => m.tool_call_id === 'op-generator_read_log')) return tool('generator_read_log', {});
      assert.ok(names.includes('generator_write_test'));
      const code = index++ ? broken : read;
      return tool('generator_write_test', { fileName: 'tests/case-' + index + '.spec.mjs', code });
    }
    if (purpose === 'playwright_healer') {
      assert.doesNotMatch(prompt, /127\.0\.0\.1:|ws:\/\/|node_modules|Initial page/u);
      assert.match(prompt, /Paused on error/iu);
      assert.match(prompt, /button "123"/u);
      assert.match(prompt, /getByTestId/u);
      assert.ok(names.includes('browser_snapshot'));
      if (messages.at(-1).role === 'user') return tool('browser_snapshot', {});
      return tool('generator_write_test', { fileName: 'tests/case-2.spec.mjs', cause: 'locator', evidence: 'getByTestId', code: click });
    }
    assert.equal(purpose, 'independent_review');
    return { content: JSON.stringify({ verdict: 'pass', summary: 'Desktop passed.', issues: [],
      checklist: buildValidReviewChecklist('Native desktop tests passed.') }) };
  } };
}

test('official MCP pauses on a broken locator, repairs just that spec, then native CLI verifies desktop and the frozen ZIP', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-native-test-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const hits = [], calls = [], tracer = createPipelineTracer();
  const sandbox = process.env.TASKFLOW_TEST_REAL_SANDBOX === '1';
  const startRuntime = sandbox ? startWebRuntime : fixtureRuntime(hits);
  const requirements = 'Show Press me. Clicking it should change the button label to 123.';
  const result = await runAgenticAcceptance({ rootDir, candidateCommit, candidateFiles: files, requirements, llm: model(calls),
    startRuntime, tracer, runBrowser: true, maxTestRounds: 1 });
  assert.equal(result.status, 'passed', result.error);
  const logs = tracer.snapshot().e2e_test.logs.filter(l => l.category === 'playwright_mcp').map(l => l.message);
  for (const name of ['planner_setup_page', 'planner_save_plan', 'generator_setup_page', 'generator_write_test',
    'generator_read_log', 'test_list', 'test_run', 'test_debug', 'browser_snapshot']) assert.ok(logs.includes(name), name);
  assert.ok(logs.lastIndexOf('test_run') > logs.indexOf('test_debug'));
  assert.equal(logs.filter(n => n === 'test_debug').length, 1);
  assert.equal(logs.filter(n => n === 'generator_setup_page').length, 2);
  assert.equal(calls.filter(n => n === 'independent_review').length, 1);
  assert.equal(result.execution.browserSuite.passed, 2);
  assert.equal(result.execution.browserSuite.runner, 'playwright-test');
  assert.deepEqual(new Set(result.execution.browserSuite.cases.map(c => c.project)), new Set(['desktop']));
  assert.doesNotMatch(result.scripts.browserTestCode, /node:test|openPage|harness\.mjs|getByTestId/u);
  assert.match(result.scripts.browserTestCode, /#result/u);
  assert.equal(result.scripts.browserHash, createHash('sha256').update(result.scripts.browserTestCode).digest('hex'));
  const before = hits.length;
  const sealed = await sealAgenticDeliveryArchive({ projectId: 'demo', runId: 'test', requirements, spec: {}, files, candidateCommit, acceptance: result });
  const { entries } = readWebArchiveEntries(sealed.zipBytes);
  const fixture = entries.get('delivery/acceptance/fixtures.mjs').content;
  const config = entries.get('delivery/acceptance/playwright.config.cjs').content;
  assert.match(fixture, /@playwright\/test/u);
  assert.match(config, /msedge/u);
  assert.doesNotMatch(config + fixture, /ws:\/\/|node_modules|127\.0\.0\.1:/u);
  assert.equal(entries.get('delivery/acceptance/browser.test.mjs').content, result.scripts.browserTestCode);
  const verified = await verifyAgenticDeliveryArchive({ zipBytes: sealed.zipBytes, expectedSha256: sealed.sha256,
    outputDir: rootDir, startRuntime, runBrowser: true, coldStartCheck: sandbox });
  assert.equal(verified.status, 'checks_passed', JSON.stringify(verified.browserSuite?.failures));
  assert.equal(verified.http.passed, 1);
  assert.equal(verified.browserSuite.runner, 'playwright-test');
  assert.equal(verified.browserSuite.passed, 2);
  assert.equal(verified.terminationConfirmed, true);
  assert.equal(verified.sourceUnchanged, true);
  if (sandbox) {
    assert.equal(verified.coldStart.passed, true);
    assert.equal(verified.coldStart.skipped, false);
    assert.equal(verified.coldStart.stopAcknowledged, true);
    assert.equal(verified.coldStart.portClosed, true);
  } else {
    assert.ok(hits.length >= before + 3);
  }
  t.diagnostic(JSON.stringify({ sandbox, mcp: logs, browser: result.execution.browser, mockCalls: calls,
    suite: result.execution.browserSuite.cases, archive: { hash: sealed.sha256, status: verified.status,
      coldStart: verified.coldStart, http: verified.http.passed, browser: verified.browserSuite.passed } }));
});

test('native first failure reports the failing desktop case; resume repairs only the failing case', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-replay-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const startRuntime = fixtureRuntime([]);
  const requirements = 'Press me changes to 123.';
  const tracer = createPipelineTracer();
  const browserTestCode = [read, broken.slice(header.length)].join('\n');
  const hash = code => createHash('sha256').update(code).digest('hex');
  const previousScripts = { httpTestCode, browserTestCode, httpHash: hash(httpTestCode), browserHash: hash(browserTestCode) };
  const options = { rootDir, candidateFiles: files, candidateCommit, requirements, tracer, startRuntime, runBrowser: true, maxTestRounds: 1, previousScripts };
  const failed = await runAgenticAcceptance({ ...options, llm: { async chat({ purpose }) {
    assert.equal(purpose, 'failure_triage_review');
    return { content: JSON.stringify({ verdict: 'fail', summary: 'Wrong locator', issues: [{
      key: 'selector', title: 'Broken selector', category: 'verification_gap', severity: 'blocking',
      detail: 'Check DOM ID', target: 'browser.test.mjs',
    }] }) };
  } } });
  const suite = failed.execution.browserSuite;
  assert.equal(suite.failed, 1);
  assert.equal(suite.notRun, 0);
  assert.equal(suite.failures[0].name, second + ' (desktop)');
  assert.match(suite.failures[0].message, /getByTestId/u);
  assert.equal(suite.passed, 1);
  const calls = [];
  const recovered = await runAgenticAcceptance({ ...options, tracer: createPipelineTracer(), llm: model(calls), resumeE2E: tracer.snapshot() });
  assert.deepEqual(calls, ['playwright_healer', 'playwright_healer', 'independent_review']);
  assert.equal(recovered.execution.http.reused, true);
  assert.equal(recovered.execution.browserSuite.passed, 2);
  assert.equal(recovered.scripts.browserTestCode.includes(read), true);
  assert.equal(recovered.status, 'passed');
});

test('native application errors survive authoring and force a Dev fix without weakening the frozen script', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-native-app-error-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tracer = createPipelineTracer();
  const calls = [];
  const use = model(calls);
  const llm = {
    async chat(request) {
      if (request.purpose === 'playwright_planner') {
        const response = planner();
        const plan = response.toolCalls[0].arguments;
        plan.suites[0].tests = plan.suites[0].tests.slice(0, 1);
        return tool('planner_save_plan', plan);
      }
      if (request.purpose === 'failure_triage_review') {
        calls.push(request.purpose);
        return { content: JSON.stringify({ verdict: 'pass', summary: 'False positive review', issues: [] }) };
      }
      return use.chat(request);
    },
  };
  const options = { rootDir, llm, requirements: 'Show Press me.', runBrowser: true, candidateFiles: files, candidateCommit, tracer };
  const failing = await runAgenticAcceptance({ ...options, startRuntime: fixtureRuntime([], html + '<script>console.error("late read after logout")</script>') });
  assert.equal(failing.routing, 'rework_code');
  assert.ok(failing.execution.browserSuite.failures.some(f => f.message.includes('late read after logout')));
  assert.equal(failing.execution.browserSuite.ok, false);
  assert.ok(failing.scripts.browserTestCode.includes('Press me'));
  assert.equal(calls.includes('playwright_healer'), false);
  assert.ok(tracer.listArtifacts().some(a => a.name === 'e2e-test-log-r1.txt' && a.content.includes('late read after logout')));
  const before = calls.length;
  const fixed = await runAgenticAcceptance({ ...options, attempt: 2, previousScripts: failing.scripts,
    candidateCommit: 'e'.repeat(40), startRuntime: fixtureRuntime([]) });
  assert.equal(fixed.routing, 'accepted');
  assert.equal(fixed.scripts.browserHash, failing.scripts.browserHash);
  assert.deepEqual(calls.slice(before), ['independent_review']);
});

test('Playwright roles can read completed steps without resetting a page or repeating execution', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-completed-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tracer = createPipelineTracer();
  const stages = {
    playwright_planner: ['planner_setup_page'],
    playwright_generator: ['generator_setup_page'],
    playwright_healer: ['test_list', 'test_run', 'test_debug'],
  };
  const llm = { async chat({ purpose, tools, messages }) {
    if (purpose.startsWith('generate_http')) return { content: httpTestCode };
    if (purpose === 'independent_review') return model([]).chat({ purpose, tools, messages });
    const names = tools.map(t => t.function.name);
    const last = messages.at(-1);
    // The real model requested setup even when the old adapter omitted it.
    if (last.role === 'user') return tool(stages[purpose][0], {});
    const previous = last.tool_call_id.slice(3);
    assert.doesNotMatch(messages[0].content, /(?:Invoke|Run) the `\w+_setup_page`|run `test_(?:run|debug)`/iu);
    for (const name of Object.values(stages).flat()) {
      assert.equal(names.includes(name), stages[purpose].includes(name), name);
    }
    for (const name of stages[purpose]) {
      const { properties, additionalProperties } = tools.find(t => t.function.name === name).function.parameters;
      assert.deepEqual(properties, {});
      assert.equal(additionalProperties, false);
    }
    if (purpose === 'playwright_planner') {
      assert.match(last.content, /Press me/u);
      const one = planner();
      one.toolCalls[0].arguments.suites[0].tests.shift();
      return tool('planner_save_plan', one.toolCalls[0].arguments);
    }
    if (purpose === 'playwright_generator') {
      if (previous === 'generator_setup_page') {
        const target = last.content.match(/"Press me" \[ref=(\w+)\]/u)[1];
        return tool('browser_click', { target, intent: 'Click it' });
      }
      if (previous === 'browser_click') return tool('generator_read_log', {});
      assert.equal(previous, 'generator_read_log');
      assert.match(last.content, /getByRole/u);
      return tool('generator_write_test', { code: broken });
    }
    assert.doesNotMatch(messages[0].content, /test\.fixme|fixing assertions and expected values/iu);
    if (previous === 'test_list') {
      assert.match(last.content, /Button changes/u);
      assert.doesNotMatch(last.content, /Taskflow seed/u);
      return tool('test_run', {});
    }
    if (previous === 'test_run') {
      assert.match(last.content, /getByTestId/u);
      return tool('test_debug', {});
    }
    if (previous === 'test_debug') {
      assert.match(last.content, /Paused on error/iu);
      return tool('browser_snapshot', {});
    }
    assert.equal(previous, 'browser_snapshot');
    assert.match(last.content, /button "123"/u);
    return tool('generator_write_test', { cause: 'locator', evidence: 'getByTestId', code: click });
  } };
  const result = await runAgenticAcceptance({ rootDir, candidateCommit, candidateFiles: files, requirements: 'Click the button.',
    llm, tracer, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1 });
  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.execution.browserSuite.passed, 1);
  const calls = tracer.snapshot().e2e_test.logs.filter(l => l.category === 'playwright_mcp').map(l => l.message);
  assert.deepEqual(calls.filter(name => Object.values(stages).flat().includes(name)), [
    'planner_setup_page', 'generator_setup_page', 'test_list', 'test_run', 'test_debug', 'test_list', 'test_run',
  ]);
});

test('Playwright roles cannot access a different stage or request arbitrary host actions', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-boundary-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const llm = { async chat({ purpose }) {
    if (purpose.startsWith('generate_http')) return { content: httpTestCode };
    assert.equal(purpose, 'playwright_planner');
    return tool('test_run', {});
  } };
  await assert.rejects(runAgenticAcceptance({ rootDir, candidateCommit, candidateFiles: files, requirements: 'Click the button.',
    llm, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1 }), /Invalid Playwright action: test_run/u);
});

const stockTitle = '[REQ-006] Return two devices';
const stockPage = available => '<main><span data-testid="equipment-total">5</span>' +
  '<span data-testid="equipment-available">' + available + '</span></main>';
const stockDraft = [header, 'test("' + stockTitle + '", async ({ page }) => {',
  '  await expect(page.getByText("5")).toBeVisible({ timeout: 800 });', '});'].join('\n');
const stockRepair = [header, 'test("' + stockTitle + '", async ({ page }) => {',
  '  await test.step("Check the available quantity", async () => {',
  '    await expect(page.getByTestId("equipment-available")).toHaveText("5", { timeout: 800 });',
  '  });', '});'].join('\n');

function stockScripts(browserTestCode) {
  const hash = code => createHash('sha256').update(code).digest('hex');
  return { httpTestCode, browserTestCode, httpHash: hash(httpTestCode), browserHash: hash(browserTestCode) };
}

function stockModel(calls) {
  return { async chat({ purpose, messages }) {
    calls.push(purpose);
    if (purpose.startsWith('generate_http')) return { content: httpTestCode };
    if (purpose === 'playwright_planner') return tool('planner_save_plan', {
      overview: 'Check returned stock', name: 'Stock', suites: [{ name: 'Inventory',
        tests: [{ name: stockTitle, steps: [{ perform: 'Read available stock', expect: ['5'] }] }] }],
    });
    if (purpose === 'playwright_generator') {
      if (messages.at(-1).role === 'user') return tool('browser_snapshot', {});
      if (messages.at(-1).tool_call_id !== 'op-generator_read_log') return tool('generator_read_log', {});
      return tool('generator_write_test', { code: stockDraft });
    }
    if (purpose === 'playwright_healer') {
      assert.match(messages[1].content, /strict mode violation/u);
      return tool('generator_write_test', { cause: 'locator', evidence: 'strict mode violation', code: stockRepair });
    }
    assert.equal(purpose, 'independent_review');
    return { content: JSON.stringify({ verdict: 'pass', summary: 'Return verified.', issues: [],
      checklist: buildValidReviewChecklist('Verified available stock on desktop.') }) };
  } };
}

test('stock regression: Playwright can change the assertion method on a draft and verify the new locator on desktop', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-stock-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const calls = [];
  const tracer = createPipelineTracer();
  const result = await runAgenticAcceptance({ rootDir, candidateCommit, candidateFiles: files, requirements: 'Available stock is 5.',
    llm: stockModel(calls), tracer, startRuntime: fixtureRuntime([], stockPage(5)), runBrowser: true, maxTestRounds: 1 });
  assert.equal(result.status, 'passed', result.error);
  assert.equal(calls.filter(c => c === 'playwright_healer').length, 1);
  assert.match(result.scripts.browserTestCode, /equipment-available/u);
  assert.equal(result.execution.browserSuite.passed, 1);
  assert.equal(result.execution.browserSuite.notRun, 0);
  assert.ok(result.execution.browserSuite.cases.every(item => item.pageChecked && item.assertions > 0));
  assert.deepEqual(tracer.snapshot().e2e_test.logs.filter(l => l.category === 'playwright_mcp' && l.message.startsWith('test_'))
    .map(l => l.message), ['test_list', 'test_run', 'test_debug', 'test_list', 'test_run']);
});

test('stock regression: a different assertion also works on a native checkpoint, and a real 3 instead of 5 fails', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-stock-resume-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const options = { rootDir, candidateCommit, candidateFiles: files, requirements: 'Available stock is 5.',
    runBrowser: true, maxTestRounds: 1 };
  const triage = { async chat({ purpose }) {
    assert.equal(purpose, 'failure_triage_review');
    return { content: JSON.stringify({ verdict: 'fail', summary: 'Review the failed check', issues: [{
      key: 'stock', title: 'Stock test', category: 'verification_gap', severity: 'blocking',
      detail: 'Inspect the available stock field', target: 'browser.test.mjs',
    }] }) };
  } };
  const tracer = createPipelineTracer();
  // A scoped module with a local variable cannot be found by parsing literal test names.
  const scoped = stockDraft.replace(header, header + '\n{\n  const title = "' + stockTitle + '";')
    .replace('test("' + stockTitle + '"', 'test(title') + '\n}';
  const previousScripts = stockScripts(scoped);
  const failed = await runAgenticAcceptance({ ...options, tracer, previousScripts, llm: triage, startRuntime: fixtureRuntime([], stockPage(5)) });
  assert.match(failed.execution.browserSuite.failures[0].message, /strict mode violation/u);
  const calls = [];
  const healed = await runAgenticAcceptance({ ...options, previousScripts, resumeE2E: tracer.snapshot(), llm: stockModel(calls),
    startRuntime: fixtureRuntime([], stockPage(5)) });
  assert.deepEqual(calls, ['playwright_healer', 'independent_review']);
  assert.equal(healed.execution.http.reused, true);
  assert.doesNotMatch(healed.scripts.browserTestCode, /const title/u);
  assert.equal(healed.execution.browserSuite.passed, 1);
  const wrong = await runAgenticAcceptance({ ...options, previousScripts: healed.scripts, llm: triage,
    startRuntime: fixtureRuntime([], stockPage(3)) });
  assert.equal(wrong.status, 'failed');
  assert.equal(wrong.execution.browserSuite.failed, 1);
  assert.equal(wrong.execution.browserSuite.notRun, 0);
  assert.match(wrong.execution.browserSuite.failures[0].message, /equipment-available/u);
  assert.match(wrong.execution.browserSuite.failures[0].message, /Received.*3/u);
});

test('frozen desktop scenarios follow host IDs despite short repeated titles and reordered suites', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-host-ids-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const short = 'Session persistence across page reloads';
  const titles = ['TM-NFR-007 [REQ-009] ' + short, second, first];
  const nested = group => [
    '{', 'test.describe("' + group + '", () => {',
    '  test("' + short + '", async ({ page }) => {',
    '    await page.reload();',
    '    await expect(page.getByRole("button")).toHaveText("Press me");',
    '  });', '});', '}',
  ].join('\n');
  const code = [header, nested('A'), '{', click.slice(header.length), '}', nested('B')].join('\n');
  const previousScripts = { ...stockScripts(code), browserTitles: titles };
  const result = await runAgenticAcceptance({ rootDir, candidateCommit, candidateFiles: files, previousScripts,
    requirements: 'Click and reload.', runBrowser: true, maxTestRounds: 1, startRuntime: fixtureRuntime([]), llm: model([]) });
  assert.equal(result.status, 'passed', result.error);
  const cases = result.execution.browserSuite.cases;
  assert.equal(cases.length, 3);
  for (const [i, title] of titles.entries()) {
    const item = cases.find(c => c.caseId === 'case-' + (i + 1));
    assert.equal(item.title, title);
    assert.ok(item.passed && item.pageChecked && item.assertions);
    if (i !== 1) assert.equal(item.playwrightTitle, short);
  }
  assert.equal(result.scripts.browserTestCode, code);
  const archive = await sealAgenticDeliveryArchive({ projectId: 'test', runId: 'case-id', requirements: 'Click and reload.',
    spec: {}, files, candidateCommit, acceptance: result });
  const checked = await verifyAgenticDeliveryArchive({ zipBytes: archive.zipBytes, expectedSha256: archive.sha256,
    outputDir: rootDir, startRuntime: fixtureRuntime([]), runBrowser: true, coldStartCheck: false });
  assert.equal(checked.status, 'checks_passed');
  assert.deepEqual(checked.browserSuite.cases.map(c => [c.caseId, c.title]), cases.map(c => [c.caseId, c.title]));
});

test('frozen browser results must cover the plan, start the app and reject skipped or focused runs', async t => {
  const { runBrowserStageOnWorkspace } = await import('../lib/agentic/acceptance/runner.mjs');
  const { installWebShell } = await import('../lib/runtime/web-delivery.mjs');
  const { applyProjectFiles } = await import('../lib/runtime/project-files.mjs');
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'pw-check-results-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files });
  const run = async (code, titles = [first]) => {
    const result = await runBrowserStageOnWorkspace({
      workspace, httpTestCode, browserTestCode: code, browserTitles: titles, runBrowser: true,
      startRuntime: fixtureRuntime([]),
    }, { ok: true, terminationConfirmed: true, reused: true });
    assert.equal(result.terminationConfirmed, true);
    assert.equal(result.sourceUnchanged, true);
    assert.equal(result.allPassed, false);
    assert.equal(result.browserSuite.runner, 'playwright-test');
    assert.equal(result.browserSuite.ok, false);
    return result.browserSuite;
  };
  const skipped = await run(read.replace('test("', 'test.skip("'));
  assert.equal(skipped.notRun, 1);
  assert.equal(skipped.passed, 0);
  const focused = await run(read.replace('test("', 'test.only("'));
  assert.notEqual(focused.exitCode, 0);
  assert.equal(focused.passed, 0);
  const empty = await run(header + '\ntest("' + first + '", async () => {});');
  assert.match(empty.failures[0].message, /isolated app/iu);
  const noCheck = await run(header + '\ntest("' + first + '", async ({ page }) => { await page.title(); });');
  assert.match(noCheck.failures[0].message, /No Playwright assertion/u);
  assert.ok(noCheck.cases.every(item => item.pageChecked && item.assertions === 0));
  const incomplete = await run(read, [first, second]);
  assert.deepEqual(incomplete.failures.map(f => f.name), [second + ' (desktop)']);
  const misplaced = await run([header, '{', read.slice(header.length), click.slice(header.length), '}', '{}'].join('\n'), [first, second]);
  assert.equal(misplaced.passed, 1);
  assert.ok(misplaced.failures.some(f => /duplicate/u.test(f.message)));
  assert.ok(misplaced.failures.some(f => f.name === second + ' (desktop)' && /Missing/u.test(f.message)));
  const soft = await run(read.replace('expect(', 'expect.soft(').replace('toHaveText("Press me")', 'toHaveText("Wrong", { timeout: 400 })'));
  assert.equal(soft.failed, 1);
  assert.equal(soft.notRun, 0);
});

test('a planner that asks to continue stays in the same MCP session and completed case drafts resume without regeneration', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-draft-test-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const calls = [], tracer = createPipelineTracer();
  const base = model(calls);
  let resumed = false;
  const llm = { async chat(input) {
    if (input.purpose === 'playwright_planner' && !resumed) {
      resumed = true;
      return { content: '已经完成探索。如果你希望我继续，我可以保存。', finishReason: 'stop', toolCalls: [] };
    }
    return base.chat(input);
  } };
  let stage;
  const input = {
    rootDir, candidateCommit, candidateFiles: files, requirements: 'Show Press me. Clicking it should change the button label to 123.',
    llm, tracer, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1,
    onAcceptanceBoundary(value) { if (value.nodeId === 'api_test') stage = value; },
    onBrowserDraft(draft) {
      stage.draft = structuredClone(draft);
      if (draft.nextCase === 2) throw new Error('simulated interruption after the last scenario');
    },
  };
  await assert.rejects(runAgenticAcceptance(input), /simulated interruption/u);
  assert.equal(stage.draft.blocks.length, 2);
  assert.equal(tracer.snapshot().e2e_test.logs.filter(l => l.message === 'planner_setup_page').length, 1);
  const count = calls.length;
  const result = await runAgenticAcceptance({ ...input, resumeStage: stage });
  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(calls.slice(count), ['independent_review']);
  assert.equal(result.execution.browserSuite.passed, 2);
});

test('MCP malformed snapshot options stay out of Playwright and can be corrected on the same page', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-snapshot-arguments-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const tracer = createPipelineTracer();
  const base = model([]);
  let i = 0;
  const llm = { async chat(input) {
    if (input.purpose !== 'playwright_generator') return base.chat(input);
    i++;
    if (i === 1) return tool('browser_snapshot', { extraOption: true });
    if (i === 2) {
      assert.match(input.messages.at(-1).content, /not executed.*browser_snapshot.*extraOption/iu);
      return tool('browser_snapshot', {});
    }
    assert.match(input.messages.at(-1).content, /Press me/u);
    throw new Error('done after corrected snapshot');
  } };
  await assert.rejects(runAgenticAcceptance({
    rootDir, candidateCommit, candidateFiles: files, requirements: 'Show Press me. Clicking it should change the button label to 123.',
    llm, tracer, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1,
  }), /done after corrected snapshot/u);
  const logs = tracer.snapshot().e2e_test.logs;
  assert.equal(logs.filter(l => l.message === 'browser_snapshot').length, 1);
  assert.equal(logs.filter(l => l.message === 'generator_setup_page').length, 1);
});

test('a generator must encode an expected rejection as an executable assertion, never a narrative verdict', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-negative-assertion-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const base = model([]);
  let count = 0;
  const llm = { async chat(input) {
    if (input.purpose !== 'playwright_generator') return base.chat(input);
    if (++count === 1) return { content: '业务缺陷：已拒绝无效输入，不能写入。', toolCalls: [] };
    assert.match(input.messages.at(-1).content, /expected rejection/iu);
    assert.match(input.messages.at(-1).content, /generator_write_test/u);
    throw new Error('recorded correction');
  } };
  await assert.rejects(runAgenticAcceptance({
    rootDir, candidateCommit, candidateFiles: files, requirements: 'Show Press me. Clicking it should change the button label to 123.',
    llm, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1,
  }), /recorded correction/u);
  assert.equal(count, 2);
});

test('an early generator submission is verified without repeatedly fetching the journal and losing the draft', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-early-write-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  const base = model([]);
  let actions = 0;
  const tracer = createPipelineTracer();
  const llm = { async chat(input) {
    if (input.purpose !== 'playwright_generator') return base.chat(input);
    if (++actions === 1) return tool('browser_verify_text_visible', { text: 'Press me', intent: 'Check button label' });
    if (actions === 2) return tool('generator_write_test', { code: read });
    throw new Error('draft discarded');
  } };
  await assert.rejects(runAgenticAcceptance({
    rootDir, candidateCommit, candidateFiles: files, requirements: 'Show Press me. Clicking it should change the button label to 123.',
    llm, tracer, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1,
    onBrowserDraft(draft) { if (draft.blocks?.length) throw new Error('verified submitted case'); },
  }), /verified submitted case/u);
  assert.equal(actions, 2);
  const logs = tracer.snapshot().e2e_test.logs.map(l => l.message);
  for (const name of ['generator_read_log', 'generator_write_test', 'test_run']) assert.equal(logs.filter(l => l === name).length, 1);
});

test('Playwright rolling context keeps newest journal, accessibility state and complete action pairs only', async () => {
  const { compactPlaywrightMessages } = await import('../lib/agentic/acceptance/playwright-agents.mjs');
  const messages = [{ role: 'system', content: 'instructions' }, { role: 'user', content: 'task and plan' }];
  for (let i = 0; i < 16; i++) {
    const id = 'tool-' + i;
    const journal = i % 2 === 0;
    const name = journal ? 'generator_read_log' : 'browser_snapshot';
    messages.push({ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] });
    const prefix = journal ? '# Steps\n' : '### Snapshot\n';
    messages.push({ role: 'tool', tool_call_id: id, content: prefix + 'version:' + i + ' ' + 'abc'.repeat(3000) });
  }
  const original = structuredClone(messages);
  const compact = compactPlaywrightMessages(messages);
  assert.deepEqual(messages, original);
  assert.deepEqual(compact.slice(0, 2), original.slice(0, 2));
  assert.deepEqual(compact.map(m => m.tool_call_id || m.tool_calls?.[0]?.id), original.map(m => m.tool_call_id || m.tool_calls?.[0]?.id));
  assert.match(JSON.stringify(compact), /version:14/u);
  assert.match(JSON.stringify(compact), /version:15/u);
  assert.ok(JSON.stringify(compact).length < 26000);
});

test('healer sees prior setup, a concise failure history and durable repairs without leaking placeholder values as data', async () => {
  const { verifyAndHeal } = await import('../lib/agentic/acceptance/playwright-agents.mjs');
  const trial = { name: 'Submit', file: 'tests/case-2.spec.mjs' };
  const drafts = [], prompts = [];
  const setup = 'await page.getByTestId("add-entry").click()';
  const session = {
    tools() { return [{ function: { name: 'generator_write_test', parameters: { properties: {} } } }]; },
    async write() {},
    async runCase() {
      return drafts.length < 2 ? {
        project: 'desktop', snapshot: 'form is empty',
        completed: { test_run: 'Error: value mismatch\nExpected: "1"\nReceived: ""\n - waiting for getByTestId("amount").locator(":invalid")', test_debug: 'Paused on error' },
      } : null;
    },
  };
  const input = {
    repairNotes: [], setupExamples: [setup],
    candidateFiles: [{ path: 'public/index.html', content: '<input data-testid="amount" type="number" placeholder="123" min="1">' }],
    requirements: 'Add a resource before submission.', applicationFailures: [],
    async chat({ messages }) {
      prompts.push(messages.map(m => m.content).join('\n'));
      return tool('generator_write_test', { cause: 'locator', evidence: 'value mismatch',
        code: read.replace('page.getByRole("button")', 'page.getByTestId("target-' + prompts.length + '")') + '\n// repaired ' + prompts.length });
    },
  };
  const result = await verifyAndHeal(session, input, trial, read, code => { drafts.push(code); });
  assert.equal(drafts.length, 2);
  assert.equal(input.repairNotes.length, 2);
  assert.match(input.repairNotes[0].diagnosis, /Expected.*Received/u);
  assert.notEqual(input.repairNotes[0].before, input.repairNotes[0].after);
  assert.match(result, /repaired 2/u);
  assert.match(prompts[0], /add-entry/u);
  assert.match(prompts[0], /placeholder.*not.*value/iu);
  assert.match(prompts[0], /Add a resource/u);
  assert.match(prompts[0], /field\.evaluate\(.+matches\(":invalid"\).+validationMessage/u);
  assert.match(prompts[0], /descendants.+invalid field itself/u);
  assert.doesNotMatch(input.repairNotes[0].diagnosis, /validationMessage/u);
  assert.match(prompts[1], /Previous failed checks/u);
  assert.match(prompts[1], /value mismatch/u);
});

test('UI hints expose option values and displayed templates, never unrelated source or server literals', async () => {
  const { caseEvidence } = await import('../lib/agentic/acceptance/playwright-evidence.mjs');
  const evidence = caseEvidence({
    candidateFiles: [
      { path: 'public/index.html', content: '<select id="s"><option value="">All</option><option value="ok">Accepted</option></select>' },
      { path: 'public/ui.js', content: [
        'const hidden = "do-not-send";',
        'description.textContent = `By: ${item.name}`;',
        "showBanner(ref, 'Created successfully');",
        'dialog.textContent = "SessionID=never-display-that";',
      ].join('\n') },
      { path: 'server.js', content: 'el.textContent = "private-source";' },
    ],
  }, { name: 'Create a record' });
  assert.match(evidence, /value=""[^\n]*All/u);
  assert.match(evidence, /value="ok"[^\n]*Accepted/u);
  assert.match(evidence, /By: /u);
  assert.match(evidence, /Created successfully/u);
  assert.doesNotMatch(evidence, /do-not-send|item\.name|never-display-that|private-source/u);
});

test('teardown reports application errors alongside failed assertions', async () => {
  const { fixtureSource } = await import('../lib/agentic/acceptance/playwright-native.mjs');
  const assertErrors = fixtureSource.indexOf("expect(errors, 'Unexpected browser errors')");
  const earlyReturn = fixtureSource.indexOf("if (info.status !== 'passed')");
  assert.ok(assertErrors > 0 && earlyReturn > assertErrors);
});

test('native runner keeps a failure that disappears in the debugger as a blocking diagnostic', async () => {
  const { runCase } = await import('../lib/agentic/acceptance/playwright-session.mjs');
  const result = await runCase(async name => ({
    test_list: '[id=fixture-1] [project=desktop] tests/case-1.spec.mjs:3',
    test_run: '1) [id=fixture-1] [project=desktop] timeout waiting for stable table',
    test_debug: '1 passed (0.5s)',
  })[name], 'tests/case-1.spec.mjs', 'switch account');
  assert.equal(result.project, 'desktop');
  assert.match(result.applicationError, /intermittent|flaky/iu);
  assert.match(result.applicationError, /waiting for stable table/u);
});

test('a detached modalStates snapshot keeps the actual case failure and never hides cancellation', async () => {
  const { runCase } = await import('../lib/agentic/acceptance/playwright-session.mjs');
  const mockCall = message => async name => {
    if (name === 'browser_snapshot') throw new Error(message);
    return {
      test_list: '[id=c4] [project=desktop] tests/case-4.spec.mjs:4',
      test_run: '1) [id=c4] [project=desktop] Error: strict mode violation: getByText("Alice")',
      test_debug: 'Paused on error: two records found',
    }[name];
  };
  const failure = await runCase(mockCall("Cannot read properties of undefined (reading 'modalStates')"), 'tests/case-4.spec.mjs', 'Approve');
  assert.equal(failure.detached, true);
  assert.match(failure.completed.test_run, /strict mode violation/u);
  assert.match(failure.completed.test_debug, /two records found/u);
  assert.equal(failure.applicationError, undefined);
  await assert.rejects(runCase(mockCall('stopped_by_user'), 'tests/case-4.spec.mjs', 'Approve'), /stopped_by_user/u);
});

test('debug ariaSnapshot after test ended still exposes native assertion evidence to the healer', async () => {
  const { runCase } = await import('../lib/agentic/acceptance/playwright-session.mjs');
  const failure = await runCase(async name => {
    if (name === 'test_list') return '[id=c4] [project=desktop] tests/case-4.spec.mjs:4';
    if (name === 'test_run') return '1) [id=c4] [project=desktop] Error: locator strict mode';
    if (name === 'test_debug') throw new Error('test_debug: page.ariaSnapshot: Test ended.');
    assert.fail('Detached debugger cannot be queried');
  }, 'tests/case-4.spec.mjs', 'Approve');
  assert.ok(failure.detached);
  assert.match(failure.completed.test_run, /locator strict mode/u);
  assert.match(failure.completed.test_debug, /Test ended/u);
});

test('automatic verification repair heals the failing native case and keeps passing scripts without replanning', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-local-repair-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const browserTestCode = [read, broken.slice(header.length)].join('\n');
  const hash = code => createHash('sha256').update(code).digest('hex');
  const previousScripts = { httpTestCode, browserTestCode, httpHash: hash(httpTestCode), browserHash: hash(browserTestCode) };
  const calls = [], good = model(calls);
  const llm = { async chat(input) {
    if (input.purpose === 'failure_triage_review') {
      calls.push(input.purpose);
      return { content: JSON.stringify({ verdict: 'fail', summary: 'Wrong locator', issues: [{
        key: 'selector', title: 'Broken selector', category: 'verification_gap', severity: 'blocking',
        detail: 'Check DOM ID', target: 'browser.test.mjs',
      }] }) };
    }
    assert.ok(['playwright_healer', 'independent_review'].includes(input.purpose), input.purpose);
    if (input.purpose === 'independent_review') {
      const browser = JSON.parse(input.messages.at(-1).content).executionSummary.browser;
      assert.ok(browser.repairNotes[0].diagnosis, 'review must receive the original assertion evidence');
    }
    return good.chat(input);
  } };
  const result = await runAgenticAcceptance({ llm, rootDir, candidateFiles: files, candidateCommit,
    requirements: 'Press me changes to 123.', tracer: createPipelineTracer(), startRuntime: fixtureRuntime([]),
    runBrowser: true, maxTestRounds: 2, previousScripts });
  assert.equal(result.status, 'passed');
  assert.equal(result.rounds.length, 2);
  assert.equal(result.execution.http.ok, true);
  assert.equal(result.scripts.httpHash, previousScripts.httpHash);
  assert.equal(result.scripts.browserTestCode.includes(read), true);
  assert.equal(result.execution.browserSuite.passed, 2);
  assert.deepEqual(calls, ['failure_triage_review', 'playwright_healer', 'playwright_healer', 'independent_review']);
});

test('fail-fast repair continues when a different frozen scenario fails after the previous one passes', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-next-failure-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const wrong = read.replace('page.getByRole("button")', 'page.getByTestId("absent")')
    .replace('toHaveText("Press me")', 'toHaveText("Press me", { timeout: 600 })');
  const browserTestCode = [wrong, broken.slice(header.length)].join('\n');
  const hash = code => createHash('sha256').update(code).digest('hex');
  const previousScripts = { httpTestCode, browserTestCode, httpHash: hash(httpTestCode), browserHash: hash(browserTestCode) };
  let repairs = 0;
  const llm = { async chat(input) {
    if (input.purpose === 'failure_triage_review') return { content: JSON.stringify({
      verdict: 'fail', summary: 'Repair the actual locator.', issues: [
        { category: 'verification_gap', severity: 'blocking', key: 'selector', title: 'Wrong locator',
          detail: 'Check the target in the failing scenario.', target: 'browser.test.mjs' },
      ],
    }) };
    if (input.purpose === 'independent_review') return model([]).chat(input);
    assert.equal(input.purpose, 'playwright_healer');
    return tool('generator_write_test', { cause: 'locator', evidence: 'getByTestId', code: repairs++ ? click : read });
  } };
  const result = await runAgenticAcceptance({
    llm, rootDir, candidateFiles: files, candidateCommit, requirements: 'Press me changes to 123.',
    tracer: createPipelineTracer(), startRuntime: fixtureRuntime([]), runBrowser: true, previousScripts,
  });
  assert.equal(result.status, 'passed', result.error);
  assert.deepEqual(result.rounds.map(r => r.execution.browserSuite.passed), [0, 1, 2]);
  assert.equal(repairs, 2);
  assert.equal(result.scripts.httpHash, previousScripts.httpHash);
  assert.equal(result.execution.browserSuite.repairNotes.length, 2);
});

test('healer applies exact local edits to the failed module and replays the whole case through the official writer', async () => {
  const { verifyAndHeal } = await import('../lib/agentic/acceptance/playwright-agents.mjs');
  const initial = read.replace('Press me', 'Push me');
  const replacement = { find: '"Push me"', replace: '"Press me"' };
  const writes = [], drafts = [], rejections = [];
  const session = {
    tools() { return [{ function: { name: 'generator_write_test', parameters: { properties: { code: { type: 'string' } } } } }]; },
    async write(file, code) { writes.push([file, code]); },
    async runCase() {
      return writes.length === 1 ? { project: 'desktop', snapshot: 'button Press me', completed: { test_run: 'Error: button label failed' } } : null;
    },
  };
  let step = 0;
  const invalid = [
    [{ find: 'not in the script', replace: 'x' }],
    [replacement, replacement],
    [{ find: 'await expect(page.getByRole("button")).toHaveText("Push me");', replace: '' }],
    [{ find: '"Push me"', replace: 'process.env.name' }],
  ];
  const result = await verifyAndHeal(session, {
    applicationFailures: [], repairNotes: [], requirements: 'The button should say Press me',
    async chat({ messages, tools }) {
      const schema = tools.find(t => t.function.name === 'generator_write_test').function.parameters;
      assert.ok(schema.properties.edits?.items?.properties?.find);
      assert.equal(schema.properties.fileName, undefined);
      if (step) rejections.push(messages.at(-1).content);
      return tool('generator_write_test', { cause: 'assertion', evidence: 'button Press me', contract: 'The button should say Press me', edits: invalid[step++] ?? [replacement] });
    },
  }, { name: 'label', file: 'tests/case-4.spec.mjs' }, initial, code => drafts.push(code));
  assert.match(result, /Press me/u);
  assert.deepEqual(writes, [['tests/case-4.spec.mjs', initial], ['tests/case-4.spec.mjs', read]]);
  assert.deepEqual(drafts, [read]);
  assert.equal(rejections.length, invalid.length);
  assert.match(rejections.join(' '), /unique/iu);
  assert.match(rejections.join(' '), /overlap/iu);
  assert.match(rejections.join(' '), /assertion/iu);
  assert.match(rejections.join(' '), /Forbidden/iu);
});

test('debugger keeps the failed step and DOM evidence without guessing a cause from a button name or page text', async () => {
  const { runCase } = await import('../lib/agentic/acceptance/playwright-session.mjs');
  for (const [reason, snapshot] of [
    ['Received: disabled\nwaiting for getByTestId("login-submit")', '登录失败，请检查用户名或密码。\nbutton "登录" [disabled]'],
    ['Received: disabled\nwaiting for getByTestId("publish")', 'button "Publish" [disabled]'],
    ['Expected: name\nReceived string: "自定义：undefined"', '自定义：undefined'],
  ]) {
    const observed = await runCase(async name => ({
      test_list: '[id=c4] [project=desktop] tests/case-4.spec.mjs:4',
      test_run: '1) [id=c4] [project=desktop] ' + reason,
      test_debug: 'Paused on error', browser_snapshot: snapshot,
    })[name], 'tests/case-4.spec.mjs', 'handover');
    assert.equal(observed.applicationError, undefined);
    assert.ok(observed.completed.test_run.endsWith(reason));
    assert.equal(observed.snapshot, snapshot);
  }
});

test('surgical repairs cannot reverse a required control state while keeping the assertion count unchanged', async () => {
  const { applyPlaywrightEdits } = await import('../lib/agentic/acceptance/playwright-edits.mjs');
  const source = header + '\ntest("logout", async ({page}) => { await expect(page.getByTestId("logout")).toBeEnabled(); });';
  const change = replace => applyPlaywrightEdits(source, [{ find: '.toBeEnabled()', replace }]);
  assert.throws(() => change('.toBeDisabled()'), /revers/iu);
  assert.throws(() => change('.not.toBeEnabled()'), /revers/iu);
  assert.throws(() => change('.toBeEnabled({ enabled: false })'), /revers/iu);
  assert.doesNotThrow(() => change('.not.toBeDisabled()'));
  assert.doesNotThrow(() => applyPlaywrightEdits(source, [{ find: 'getByTestId("logout")', replace: 'getByTestId("logout-button")' }]));
});

test('native case evidence keeps the approved counting rule even when the previous UI message used a different unit', async () => {
  const { caseEvidence } = await import('../lib/agentic/acceptance/playwright-evidence.mjs');
  const rule = '待审批数按 pending 行的 quantity 求和，申请条数另计';
  const input = { requirements: '展示借出数和待审批数', spec: { dataModel: ['entity', rule],
    sliceOutline: { sharedRules: ['借出数包含所有未归还数量'] } }, candidateFiles: [] };
  const evidence = caseEvidence(input, { name: '学生申请' });
  assert.ok(evidence.includes(rule));
  assert.match(evidence, /借出数包含所有未归还数量/u);
  assert.match(evidence, /count.*sum/iu);
  assert.doesNotMatch(evidence, /sliceOutline|apiIndex/u);
});

test('resume rechecks a disputed business diagnosis at its own case before continuing later work', async () => {
  const { authorCases } = await import('../lib/agentic/acceptance/playwright-agents.mjs');
  const blocks = [read, click].map(c => '{\n' + c.slice(header.length).trim() + '\n}');
  const scenarios = [first, second].map((name, i) => ({ name, file: 'tests/case-' + (i + 1) + '.spec.mjs' }));
  const failure = { name: first + ' (desktop)', stage: 'debug', message: 'BUSINESS DEFECT' };
  const draft = { scenarios, blocks, applicationFailures: [failure], sourceHash: 'same' };
  const verified = [], saved = [];
  const session = {
    setup(plan) { verified.push(JSON.parse(plan).name); },
    write(file, code) { assert.equal(file, scenarios[0].file); assert.equal(code, read); },
    runCase() { return null; },
  };
  const input = { draft, repairNotes: [], applicationFailures: [failure], sourceHash: 'same',
    retryNote: 'Check the approved metric against the fixture.', onBrowserDraft(d) { saved.push(d); } };
  const result = await authorCases(session, input);
  assert.deepEqual(verified, [first]);
  assert.deepEqual(input.applicationFailures, []);
  assert.deepEqual(saved.at(-1).blocks, blocks);
  assert.deepEqual(saved.at(-1).applicationFailures, []);
  assert.equal(result.code, [header, ...blocks].join('\n\n'));
  assert.equal(draft.applicationFailures.length, 1);
  const changed = { ...input, applicationFailures: [], retryNote: '', sourceHash: 'new' };
  await authorCases({ ...session, runCase() { return { project: 'desktop', applicationError: '401 on resource load' }; } }, changed);
  assert.equal(changed.applicationFailures[0].stage, 'authoring');
  assert.deepEqual(verified, [first, first]);
});

test('a runtime error on the same revision blocks the next planned case even with operator instructions', async () => {
  const { authorCases } = await import('../lib/agentic/acceptance/playwright-agents.mjs');
  const failure = { name: first + ' (desktop)', message: '401 on resource load', stage: 'authoring' };
  const draft = { sourceHash: 'same', blocks: [read.slice(header.length)], scenarios: [{ name: first }, { name: second }],
    applicationFailures: [failure], nextCase: 1 };
  const input = { draft, applicationFailures: [failure], repairNotes: [], sourceHash: 'same', retryNote: 'Investigate' };
  const result = await authorCases({}, input);
  assert.deepEqual(result.pending, [second]);
  assert.deepEqual(result.browserDraft.applicationFailures, [failure]);
  assert.equal(result.browserDraft.nextCase, 1);
});

test('the native CLI reports both a failed assertion and a simultaneous page error as one failed case', async t => {
  const { runBrowserStageOnWorkspace } = await import('../lib/agentic/acceptance/runner.mjs');
  const { installWebShell } = await import('../lib/runtime/web-delivery.mjs');
  const { applyProjectFiles } = await import('../lib/runtime/project-files.mjs');
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'pw-two-errors-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files });
  const html = '<button onclick="throw new Error(\'update could not be applied\')">Press me</button><div id="result">0</div>';
  const { browserSuite } = await runBrowserStageOnWorkspace({
    workspace, httpTestCode, browserTestCode: click, browserTitles: [second],
    runBrowser: true, startRuntime: fixtureRuntime([], html),
  }, { ok: true, terminationConfirmed: true, reused: true });
  assert.equal(browserSuite.ok, false);
  assert.equal(browserSuite.failed, 1);
  assert.equal(browserSuite.failures.length, 1);
  assert.match(browserSuite.failures[0].message, /update could not be applied/u);
  assert.match(browserSuite.failures[0].message, /Received.*0/u);
  assert.match(browserSuite.failures[0].message, /click at line 3/u);
});
