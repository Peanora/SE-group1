import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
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
    ' expect(view.verification.sourceHash).toBe(view.sourceHash);',
    ' expect(view.verification.cases.map(row => row.name)).toEqual(["home", "another view"]);',
    ' expect(view.verification.cases.every(row => row.passed && !row.skipped)).toBe(true);',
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
  const { verifyBehavior } = await import('../lib/agentic/reports/behavior-evidence.mjs');
  assert.deepEqual(suite.browserSuite.cases.map(c =>
    verifyBehavior({ status: 'verified' }, requirement, 'browser', [c]).status), ['verified', 'untested', 'untested']);
});

test('review routing handles localized punctuation, rejects mixed paths and does not infer scope from prose', async () => {
  const { issueSuite } = await import('../lib/agentic/review/decision.mjs');
  const cases = [
    ['browser.test.mjs：TM-001、TM-020', 'browser'],
    ['browser.test.mjs： TM-028，版本与证据', 'browser'],
    ['tests/http.test.mjs：13-18，测试项', 'http'],
    ['delivery/acceptance/browser.test.mjs: [REQ-101]', 'browser'],
    ['browser.test.mjs：TM-001、http.test.mjs：15', null],
    ['src/browser.test.mjs：TM-020', null],
    ['src/app.mjs：browser.test.mjs', null],
    ['browser.test.mjs：TM-020x', null],
    ['browser.test.mjs：TM-020、src/app.mjs', null],
  ];
  for (const [target, expected] of cases) assert.equal(issueSuite({ target }), expected, target);
});

test('assign matching verified test IDs only, preserving overlapping targets and every unrelated block', async () => {
  const { buildTargetedGapRepair, assignedGaps, interruptedGapDraft } = await import('../lib/agentic/acceptance/browser-gaps.mjs');
  const titles = ['[TM-001] First', '[TM-010] Isolated', '[TM-020] Restart', '[TM-028] Read docs'];
  const browserSuite = { ok: true, cases: titles.map((title, i) => ({ caseId: 'case-' + i, passed: true, title })) };
  const gaps = ['TM-001、TM-020', 'TM-028，核验历史说明'].map((target, i) => ({
    target: 'browser.test.mjs：' + target, detail: 'Adjacent example [TM-010]', key: 'gap-' + i,
    severity: 'blocking', category: 'verification_gap', evidenceStatus: 'reported',
  }));
  const scripts = { browserTestCode: 'frozen', browserTitles: titles };
  const stage = { scripts, execution: { allPassed: true, browserSuite, sourceHash } };
  const draft = interruptedGapDraft(stage, { issues: gaps });
  assert.equal(draft.resumeCode, 'frozen');
  assert.deepEqual(draft.cases.map(c => c.passed), [false, true, false, false]);
  assert.ok(browserSuite.cases.every(c => c.passed));
  assert.equal(assignedGaps(draft.issues, { caseId: 'case-3' })[0].key, 'gap-1');
  assert.equal(assignedGaps(draft.issues, { caseId: 'case-1' }).length, 0);
  assert.equal(interruptedGapDraft(stage, { issues: gaps, httpFailures: [{}] }), undefined);
  assert.equal(interruptedGapDraft(stage, { issues: [{ ...gaps[0], evidenceStatus: 'unverified' }] }), undefined);
  for (const extra of [{ target: 'browser.test.mjs：TM-001、TM-999' }, { matrixGap: true }, { caseId: 'unknown' }]) {
    assert.equal(buildTargetedGapRepair(browserSuite, scripts, [{ ...gaps[0], ...extra }, gaps[1]]), null);
  }
});

test('current delivery receipt binds both independent test code and actual source and omits private HTTP details', async () => {
  const { deliverySnapshot } = await import('../lib/agentic/acceptance/delivery-evidence.mjs');
  const { createHash } = await import('node:crypto');
  const script = '// independent';
  const scriptHash = createHash('sha256').update(script).digest('hex');
  const http = { ...completed, passed: 1, testedScriptHash: scriptHash, testedSourceHash: sourceHash,
    cases: [{ name: 'home', passed: true, requestLog: ['private'] }] };
  const proof = deliverySnapshot(material, http, sourceHash, script).verification;
  assert.deepEqual(proof, { sourceHash, scriptHash, cases: [{ name: 'home', passed: true, skipped: false }] });
  assert.throws(() => deliverySnapshot(material, http, sourceHash, 'different'), /different HTTP run/u);
  assert.throws(() => deliverySnapshot(material, { ...http, testedSourceHash: '0'.repeat(64) }, sourceHash, script), /different HTTP run/u);
  assert.equal(deliverySnapshot(material, completed, sourceHash).verification, null);
});

test('interrupted targeted edits retain per-case progress and isolate independent feedback', async () => {
  const cases = [first, next].map((title, i) => ({ title, passed: false, gapRepair: true, line: i * 7 + 3, caseId: 'case-' + (i + 1) }));
  const issues = cases.map(c => ({ caseId: c.caseId, key: 'gap-' + c.caseId, title: c.title }));
  const block = name => '{\n' + body(name, '', 'Start').slice(header.length + 1) + '\n}';
  const saved = [], prompts = [];
  const options = {
    requirements: 'Start button', candidateFiles, startRuntime, launchBrowser: launchEdgeBrowser,
    cases, titles: [first, next], feedback: { issues }, resumeCode: [header, block(first), block(next)].join('\n'),
    onBrowserDraft(d) { saved.push(structuredClone(d)); },
    async chat({ messages }) {
      const prompt = messages.at(-1).content;
      prompts.push(prompt);
      if (prompts.length === 2) throw Error('interrupted after one edit');
      assert.match(prompt, /gap-case-2/u);
      assert.doesNotMatch(prompt, /gap-case-1/u);
      return { content: body(next, ' await expect(button).toBeEnabled();', 'Start') };
    },
  };
  await assert.rejects(authorBrowserTestsDirect(options), /interrupted after one edit/u);
  const draft = saved.at(-1);
  assert.deepEqual(draft.completed, ['case-2']);
  const result = await authorBrowserTestsDirect({ ...options, draft, resumeCode: draft.resumeCode, async chat({ messages }) {
    assert.match(messages.at(-1).content, /gap-case-1/u);
    assert.doesNotMatch(messages.at(-1).content, /gap-case-2/u);
    return { content: body(first, ' await expect(button).toBeVisible();', 'Start') };
  } });
  assert.ok(result.code.includes('toBeVisible') && result.code.includes('toBeEnabled'));
  assert.deepEqual(saved.at(-1).completed, ['case-2', 'case-1']);
});

test('document repair sees only exact managed Markdown and excludes stale and unrelated files', async () => {
  const { executeReadOnlySourceTool, buildHealerUserPrompt } = await import('../lib/agentic/acceptance/playwright-healer.mjs');
  const { deliverySnapshot } = await import('../lib/agentic/acceptance/delivery-evidence.mjs');
  const delivery = deliverySnapshot(material, completed, sourceHash);
  const read = (path, snapshot) => executeReadOnlySourceTool('read_file', { path }, material, snapshot);
  assert.match(read('README.md'), /not found/u);
  assert.match(read('docs/verification.md', delivery), /Button smoke test/u);
  assert.match(read('README.md', { documents: { 'README.md': 'different' } }), /not found/u);
  assert.match(read('docs/../README.md', delivery), /not found/u);
  const options = { input: { candidateFiles: material, requirements: 'Show a button', delivery },
    scenario: { name: 'button' }, code: 'const evidence = await readDelivery();', history: [] };
  assert.match(buildHealerUserPrompt(options), /Button smoke test/u);
  assert.doesNotMatch(buildHealerUserPrompt({ ...options, code: 'await page.click("button");' }), /Button smoke test/u);
});

test('healer retains complete tool batches, newest observations and assigned document before broad file reads', async () => {
  const { healerWindow } = await import('../lib/agentic/acceptance/healer-context.mjs');
  const { estimateMessagesTokens } = await import('../lib/agentic/context-budget.mjs');
  const fixed = [{ role: 'system', content: 'contract' }, { role: 'user', content: 'actual failed step' }];
  const calls = replies => [{ role: 'assistant', content: '', tool_calls: replies.map((_, i) =>
    ({ id: String(i), type: 'function', function: { name: 'read_file', arguments: '{}' } })) },
  ...replies.map((content, i) => ({ role: 'tool', tool_call_id: String(i), content }))];
  const doc = 'FILE docs/verification.md (lines 1-9 of 9):\n' + 'verified case\n'.repeat(100) + 'ORIGINAL_RECEIPT';
  const small = [...fixed, ...calls([doc, 'file a', 'file b', 'file c', 'file d', 'file e'])];
  assert.deepEqual(healerWindow(small, []).messages, small);
  const large = [...fixed, ...calls(['obsolete read']), ...calls([doc, ...Array(5).fill('x'.repeat(15000))])];
  const tools = [{ type: 'function', description: 'items'.repeat(520) }];
  const { messages, stats } = healerWindow(large, tools);
  assert.ok(stats.removed > 0 && stats.olderGroups === 1);
  assert.equal(stats.sent, estimateMessagesTokens(messages, tools));
  assert.ok(stats.sent <= stats.budget && stats.budget <= 48000);
  assert.equal(messages[3].content, doc);
  assert.deepEqual(messages.slice(3).map(m => m.tool_call_id), messages[2].tool_calls.map(c => c.id));
  assert.doesNotMatch(JSON.stringify(messages), /obsolete read/u);
  assert.throws(() => healerWindow(large, tools, { limit: 90 }), { code: 'context_budget_exceeded' });
});

test('after replay the next healer sees the current failing module and evidence instead of superseded tool calls', async () => {
  const { healCaseWithTools } = await import('../lib/agentic/acceptance/playwright-healer.mjs');
  const initialCode = body('edit', '', 'STALE_BUTTON');
  const updated = body('edit', '', 'FRESH_BUTTON');
  let calls = 0;
  const result = await healCaseWithTools({ input: { requirements: 'show the actual text', candidateFiles,
    repairNotes: [], async chat({ messages, _contextWindow }) {
      calls++;
      assert.ok(_contextWindow.sent <= _contextWindow.budget);
      const code = calls === 1 ? updated : body('edit', '', 'Start');
      if (calls === 2) {
        assert.equal(messages.length, 2);
        assert.match(messages[1].content, /FRESH_BUTTON/u);
        assert.match(messages[1].content, /updated locator/u);
        assert.doesNotMatch(messages[1].content, /STALE_BUTTON/u);
        assert.match(messages[1].content, /Previous Repair Attempts/u);
      }
      const args = { code, cause: 'selector', diagnosis: 'updated locator' };
      return { toolCalls: [{ id: String(calls), name: 'run_playwright_case', arguments: args, argumentsText: JSON.stringify(args) }] };
    } }, scenario: { name: 'edit' }, initialCode, initialFailure: { message: 'missing initial locator' },
  runCase: async () => calls === 1 ? { message: 'updated locator does not match' } : null });
  assert.equal(calls, 2);
  assert.equal(result.status, 'passed');
});
