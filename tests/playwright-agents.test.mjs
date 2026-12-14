import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { computeSourceHash } from '../lib/agentic/coder.mjs';
import { runAgenticAcceptance } from '../lib/agentic/acceptance.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const candidateFiles = [
  { path: 'src/app.mjs', content: 'export function createApp() {}' },
  { path: 'public/index.html', content: '<button onclick="this.textContent = 123">Press me</button>' },
];
const candidateCommit = 'd'.repeat(40);
const sourceHash = computeSourceHash(candidateFiles);
const hash = value => createHash('sha256').update(value).digest('hex');
const httpTestCode = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("api", async () => { const r = await requestJson("/api"); assert.equal(r.status, 200); assert.fail("API must not rerun"); });';
const browserTestCode = [
  'import test from "node:test"; import assert from "node:assert/strict";',
  'import { openPage, resetApp } from "./harness.mjs";',
  'test("Button (desktop)", async () => { const s = await openPage({viewport:"desktop"});',
  '  try { assert.equal(await s.page.title(), "Example"); } finally { await s.close(); } });',
  'test("Button (mobile)", async () => { await resetApp(); const s = await openPage({viewport:"mobile"});',
  '  try { await s.page.getByText("Wrong button").click(); assert.equal(await s.page.locator("button").textContent(), "123"); } finally { await s.close(); } });',
].join('\n');

function example() {
  const inputContext = { candidateCommit, sourceHash };
  const httpHash = hash(httpTestCode);
  const browserHash = hash(browserTestCode);
  const api = { status: 'passed', inputContext, handoffToNext: { artifactHashes: { 'http.mjs': httpHash } },
    testSuite: { kind: 'api_http_sqlite', scriptArtifact: 'http.mjs', passed: 1, failed: 0, failures: [],
      cases: [{ name: 'api', passed: true, skipped: false, durationMs: 42 }] } };
  const e2e = { status: 'failed', inputContext, handoffToNext: { artifactHashes: { 'http.mjs': httpHash, 'ui.mjs': browserHash } },
    testSuite: { kind: 'e2e_browser_edge', scriptArtifact: 'ui.mjs', passed: 1, failed: 1,
      cases: [{ name: 'Button (desktop)', passed: true, skipped: false }, { name: 'Button (mobile)', passed: false, skipped: false }],
      failures: [{ name: 'Button (mobile)', message: 'Wrong button was missing' }] } };
  return {
    candidateFiles, candidateCommit, runBrowser: true, maxTestRounds: 1, requirements: 'Click the button and check 123.',
    previousScripts: { httpTestCode, browserTestCode, httpHash, browserHash },
    resumeE2E: { api_test: api, e2e_test: e2e },
  };
}

test('E2E checkpoint binds API evidence to the exact source and both scripts; no skips or stale results', async () => {
  const { readE2ECheckpoint } = await import('../lib/agentic/acceptance/e2e-resume.mjs');
  assert.equal(readE2ECheckpoint(example(), sourceHash).http.passed, 1);
  assert.throws(() => readE2ECheckpoint(example(), 'changed'), /checkpoint/iu);
  for (const mutate of [
    x => { x.candidateCommit = 'b'.repeat(40); },
    x => { x.runBrowser = false; },
    x => { x.previousScripts.browserTestCode += '\n'; },
    x => { x.previousScripts.httpTestCode += '\n'; },
    x => { x.resumeE2E.api_test.testSuite.cases[0].skipped = true; },
    x => { x.resumeE2E.api_test.testSuite.passed = 0; },
    x => { x.resumeE2E.api_test.testSuite.failed = 1; },
    x => { x.resumeE2E.e2e_test.status = 'passed'; },
  ]) {
    const input = example();
    mutate(input);
    assert.throws(() => readE2ECheckpoint(input, sourceHash), /checkpoint/iu);
  }
});

test('Playwright result verification rejects missing or skipped cases on resume', async () => {
  const { checkHealedCases } = await import('../lib/agentic/acceptance/e2e-resume.mjs');
  const before = example().resumeE2E.e2e_test.testSuite.cases;
  const desktop = [{ name: 'Button (desktop)', title: 'Button', project: 'desktop', passed: true }];
  assert.doesNotThrow(() => checkHealedCases(before, { ok: true, cases: desktop }));
  assert.throws(() => checkHealedCases(before, { ok: true, cases: [] }), /Button/u);
  assert.throws(() => checkHealedCases(before, { ok: true, cases: [before[1]] }), /Button/u);
  assert.throws(() => checkHealedCases(before, { ok: true, cases: [...before, { name: 'x', skipped: true }] }), /skip/iu);
});

async function startRuntime() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Example</title>' + candidateFiles[1].content);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: 'http://127.0.0.1:' + server.address().port + '/', async stop() {
    await new Promise(resolve => server.close(resolve));
    return { status: 'stopped', sourceUnchanged: true, terminationConfirmed: true };
  } };
}

function scriptedModel(calls) {
  const tool = (name, args) => ({ toolCalls: [{ id: name, name, arguments: args, argumentsText: JSON.stringify(args) }] });
  return { async chat({ purpose, messages, tools }) {
    calls.push(purpose);
    const prompt = messages.map(m => m.content).join('\n');
    if (purpose === 'playwright_planner') {
      assert.match(prompt, /Wrong button was missing/u);
      assert.match(prompt, /Press me/u);
      assert.doesNotMatch(prompt, /assert.fail|openPage|node:test/u);
      return tool('planner_save_plan', { name: 'Buttons', overview: 'Click and check',
        suites: [{ name: 'Actions', tests: [{ name: 'Button', steps: [{ perform: 'Click', expect: ['123'] }] }] }] });
    }
    if (purpose === 'playwright_generator') {
      assert.equal(tools.some(t => /unsafe|file_upload|navigate|test_run/u.test(t.function.name)), false);
      assert.doesNotMatch(prompt, /ws:\/\/|127\.0\.0\.1:|node_modules/u);
      if (messages.at(-1).role === 'user') {
        const target = prompt.match(/"Press me" \[ref=(\w+)\]/u)[1];
        return tool('browser_click', { target, intent: 'Click Press me' });
      }
      assert.match(prompt, /123.*ref=/u);
      if (messages.at(-1).tool_call_id !== 'generator_read_log') return tool('generator_read_log', {});
      assert.match(prompt, /getByRole\('button'/u);
      return tool('generator_write_test', { code: [
        'import {test, expect} from "./fixtures.mjs";',
        'test("Button", async ({ page }) => { await page.getByRole("button").click();',
        '  await expect(page.getByRole("button")).toHaveText("123"); });',
      ].join('\n') });
    }
    assert.equal(purpose, 'independent_review');
    return { content: JSON.stringify({ verdict: 'pass', summary: 'Verified desktop.', issues: [],
      checklist: buildValidReviewChecklist('Checked the successful browser cases.') }) };
  } };
}

test('E2E resume treats legacy scripts as evidence only, preserves API and performs one native acceptance', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'pw-acceptance-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const calls = [], phases = [];
  const result = await runAgenticAcceptance({
    ...example(), rootDir, startRuntime, browserAuthoringMode: 'mcp', llm: scriptedModel(calls), onProgress: p => phases.push(p.phase),
  });
  assert.deepEqual(calls, ['playwright_planner', 'playwright_generator', 'playwright_generator', 'playwright_generator', 'independent_review']);
  assert.equal(phases.includes('execute_tests'), false);
  assert.equal(result.status, 'passed', result.error);
  assert.equal(result.rounds.length, 1);
  assert.equal(result.execution.http.reused, true);
  assert.equal(result.execution.http.cases[0].durationMs, 42);
  assert.equal(result.execution.browserSuite.passed, 1);
  assert.equal(result.execution.sourceUnchanged, true);
  assert.equal(result.execution.terminationConfirmed, true);
  assert.equal(result.scripts.httpHash, hash(httpTestCode));
  assert.notEqual(result.scripts.browserHash, hash(browserTestCode));
});
