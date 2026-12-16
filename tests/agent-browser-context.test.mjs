import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { verifyBehavior } from '../lib/agentic/reports/behavior-evidence.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { launchEdgeBrowser, runAcceptanceSuiteOnWorkspace } from '../lib/agentic/acceptance/runner.mjs';
import { authorBrowserTestsDirect } from '../lib/agentic/acceptance/playwright-direct.mjs';

const first = '[TM-101] initial value';
const next = '[TM-102] action';
const candidateFiles = [
  { path: 'src/app.mjs', content: 'export function createApp() {}' },
  { path: 'public/app.js', content: '// ' + 'separate validated scenarios '.repeat(800) },
];
const plan = { tests: [{ name: first }, { name: next }] };
const header = 'import { test, expect } from "./fixtures.mjs";';
const body = (name, step, label) => [header, 'test("' + name + '", async ({ page }) => {',
  ' const button = page.getByRole("button");', step, ' await expect(button).toHaveText("' + label + '");', '});'].join('\n');

async function startRuntime() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<button onclick="this.textContent=123">Start</button>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + server.address().port + '/', async stop() {
    await new Promise(r => server.close(r));
    return { status: 'stopped', sourceUnchanged: true, terminationConfirmed: true };
  } };
}

test('resume generation at the first missing browser batch and execute all cases including the saved block', async () => {
  const logs = [], saved = [];
  let calls = 0;
  const options = {
    requirements: 'Start and change the button to 123.', candidateFiles, startRuntime, launchBrowser: launchEdgeBrowser,
    tracer: { log(...args) { logs.push(args); }, registerArtifact() {} },
    onBrowserDraft(d) { saved.push(structuredClone(d)); },
    async chat({ purpose }) {
      if (purpose === 'playwright_planner') return { content: JSON.stringify(plan) };
      assert.equal(purpose, 'playwright_generator');
      if (++calls > 1) throw Error('provider interruption');
      return { content: body(first, '', 'Start') };
    },
  };
  await assert.rejects(authorBrowserTestsDirect(options), /provider interruption/u);
  const draft = saved.at(-1);
  assert.equal(draft.nextCase, 1);
  assert.equal(draft.blocks.length, 1);
  assert.match(draft.blocks[0], /TM-101/u);
  assert.equal(draft.applicationFailures.length, 0);
  let used = 0;
  const result = await authorBrowserTestsDirect({ ...options, draft, async chat({ purpose, messages }) {
    assert.equal(purpose, 'playwright_generator');
    assert.match(messages.at(-1).content, /TM-102/u);
    assert.equal(++used, 1);
    return { content: body(next, ' await button.click();', '123') };
  } });
  assert.equal(used, 1);
  assert.deepEqual(result.titles, [first, next]);
  assert.equal(logs.filter(args => args.includes('case_verified')).length, 2);
});

const material = [
  { path: 'src/app.mjs', content: 'export function createApp() {}' },
  { path: 'README.md', content: 'Initial action: Start.' },
  { path: 'docs/verification.md', content: 'Button smoke test.' },
  { path: 'public/code.js', content: 'const unrelated = 23;' },
];
const sourceHash = computeSourceHash(material);
const completed = { passed: 2, failed: 0, terminationConfirmed: true, cases: [], failures: [], ok: true };
const requirement = { scenario: '打开 README.md 对照版本及验证记录。', expectedResult: '检查页面操作和自动化结果' };

test('delivery evidence uses the current version only, omits unrelated files, and is sent only for documentation scenarios', async () => {
  const { deliverySnapshot, deliveryGuidance } = await import('../lib/agentic/acceptance/delivery-evidence.mjs');
  assert.throws(() => deliverySnapshot(material, completed, '0'.repeat(64)), /hash mismatch/u);
  assert.equal(deliverySnapshot(material, { ...completed, skipped: true }, sourceHash), null);
  const snapshot = deliverySnapshot(material, completed, sourceHash);
  assert.deepEqual(Object.keys(snapshot.documents), ['README.md', 'docs/verification.md']);
  assert.equal(deliveryGuidance(snapshot, [{ name: 'Add one item' }]), '');
  const guidance = deliveryGuidance(snapshot, [{ name: 'Check version', steps: [requirement] }]);
  assert.match(guidance, /readDelivery/u);
  assert.match(guidance, /Button smoke test/u);
  assert.doesNotMatch(guidance, /unrelated|app\.mjs/u);
});

test('browser labels cannot verify documentation before reading managed evidence and performing checks', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'tf-doc-check-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5 }));
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: material });
  const quoted = JSON.stringify(sourceHash);
  const code = [
    header,
    'test("real", async ({ page, readDelivery }) => {',
    ' const view = await readDelivery();',
    ' expect(view.sourceHash).toBe(' + quoted + ');',
    ' expect(Object.keys(view.documents)).toEqual(["README.md","docs/verification.md"]);',
    ' expect(view.http).toEqual({passed: 2,failed: 0,notRun: 0});',
    ' await expect(page.getByRole("button")).toHaveText(view.documents["README.md"].split(": ")[1].slice(0,-1));',
    '});',
    'test("tag only", async ({ page }) => {',
    ' await test.step("Inspect frozen delivery evidence", async () => {',
    '   await expect(page.getByRole("button")).toHaveText("Start");',
    '   await expect(page.getByRole("button")).toBeVisible();',
    ' });',
    '});',
    'test("late read", async ({ page, readDelivery }) => {',
    ' await expect(page.getByRole("button")).toHaveText("Start"); await readDelivery();',
    '});',
  ].join('\n');
  const suite = await runAcceptanceSuiteOnWorkspace({ workspace, startRuntime, runBrowser: true, browserTestCode: code,
    browserTitles: ['real', 'tag only', 'late read'], httpTestCode: [
      'import test from "node:test"; import assert from "node:assert/strict";',
      'import { requestJson } from "./harness.mjs";',
      'test("home", async () => assert.equal((await requestJson("/")).status, 200));',
      'test("another view", async () => assert.equal((await requestJson("/?v=2")).status, 200));',
    ].join('\n') });
  assert.equal(suite.http.passed, 2, JSON.stringify(suite.http.failures));
  assert.equal(suite.sourceHash, sourceHash);
  assert.equal(suite.browserSuite.passed, 3, JSON.stringify(suite.browserSuite.failures));
  assert.deepEqual(suite.browserSuite.cases.map(c =>
    verifyBehavior({ status: 'verified' }, requirement, 'browser', [c]).status), ['verified', 'untested', 'untested']);
});
