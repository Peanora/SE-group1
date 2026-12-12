import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgenticAcceptance, validateAcceptanceScript, assertNoScriptRelaxation } from '../lib/agentic/acceptance.mjs';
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

test('only native tests with hard Playwright assertions are accepted; HTTP keeps its original contract', () => {
  assert.equal(validateAcceptanceScript(httpTestCode, 'http').ok, true);
  assert.equal(validateAcceptanceScript(click, 'browser').ok, true);
  for (const code of [
    httpTestCode + '\n// desktop mobile', click.replace('test("', 'test.fixme("'), click.replace('test("', 'test.only("'),
    click.replace('test("', 'test.skip("'), click.replace('expect(', 'expect.soft('), click.replace('await expect(', 'expect('),
    click.replace('toHaveText', 'toString'), click.replace('await expect', 'return; await expect'),
    click.replace('page.locator("#result")', '"123"'), click.replace('await expect', 'await import("node:fs"); await expect'),
  ]) assert.equal(validateAcceptanceScript(code, 'browser').ok, false, code);
  assert.throws(() => assertNoScriptRelaxation(click, click.replace(second, first), 'browser'), /name|title|case/iu);
  assert.throws(() => assertNoScriptRelaxation(click, click.replace('123', '999'), 'browser'), /expected|assert|value/iu);
});

function fixtureRuntime(hits) {
  return async () => {
    const server = createServer((req, res) => {
      hits.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html);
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
      return tool('generator_write_test', { fileName: 'tests/case-2.spec.mjs', code: click });
    }
    assert.equal(purpose, 'independent_review');
    return { content: JSON.stringify({ verdict: 'pass', summary: 'Both projects passed.', issues: [],
      checklist: buildValidReviewChecklist('Two native Playwright projects passed.') }) };
  } };
}

test('official MCP pauses on a broken locator, repairs just that spec, then native CLI verifies both views and the frozen ZIP', async t => {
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
  assert.equal(result.execution.browserSuite.passed, 4);
  assert.equal(result.execution.browserSuite.runner, 'playwright-test');
  assert.deepEqual(new Set(result.execution.browserSuite.cases.map(c => c.project)), new Set(['desktop', 'mobile']));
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
  assert.equal(verified.browserSuite.passed, 4);
  assert.equal(verified.terminationConfirmed, true);
  assert.equal(verified.sourceUnchanged, true);
  if (sandbox) {
    assert.equal(verified.coldStart.passed, true);
    assert.equal(verified.coldStart.skipped, false);
    assert.equal(verified.coldStart.stopAcknowledged, true);
    assert.equal(verified.coldStart.portClosed, true);
  } else {
    assert.ok(hits.length >= before + 5);
  }
  t.diagnostic(JSON.stringify({ sandbox, mcp: logs, browser: result.execution.browser, mockCalls: calls,
    suite: result.execution.browserSuite.cases, archive: { hash: sealed.sha256, status: verified.status,
      coldStart: verified.coldStart, http: verified.http.passed, browser: verified.browserSuite.passed } }));
});

test('native first failure reports the failing project and separately marks unexecuted projects; resume repairs only the failing case', async t => {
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
  assert.equal(suite.notRun, 2);
  assert.equal(suite.failures[0].name, second + ' (desktop)');
  assert.match(suite.failures[0].message, /getByTestId/u);
  assert.equal(suite.passed, 1);
  const calls = [];
  const recovered = await runAgenticAcceptance({ ...options, tracer: createPipelineTracer(), llm: model(calls), resumeE2E: tracer.snapshot() });
  assert.deepEqual(calls, ['playwright_healer', 'playwright_healer', 'independent_review']);
  assert.equal(recovered.execution.http.reused, true);
  assert.equal(recovered.execution.browserSuite.passed, 4);
  assert.equal(recovered.scripts.browserTestCode.includes(read), true);
  assert.equal(recovered.status, 'passed');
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
    return tool('generator_write_test', { code: click });
  } };
  const result = await runAgenticAcceptance({ rootDir, candidateCommit, candidateFiles: files, requirements: 'Click the button.',
    llm, tracer, startRuntime: fixtureRuntime([]), runBrowser: true, maxTestRounds: 1 });
  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.execution.browserSuite.passed, 2);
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
