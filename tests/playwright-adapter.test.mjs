import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAndHeal, authorCases } from '../lib/agentic/acceptance/playwright-agents.mjs';
import { caseEvidence, failedCheck } from '../lib/agentic/acceptance/playwright-evidence.mjs';
import { runCase } from '../lib/agentic/acceptance/playwright-session.mjs';

const header = 'import { test, expect } from "./fixtures.mjs";\n';
const initial = header + [
  'test("summary", async ({ page }) => {',
  '  await page.getByRole("button", { name: "Finish" }).click();',
  '  await expect(page.getByTestId("bad")).toHaveText("42");',
  '});',
].join('\n');
const target = { name: 'summary', file: 'tests/case-1.spec.mjs' };
const mismatch = 'Error: expect(locator).toHaveText(expected) failed\nExpected: "42"\nReceived: "7"\n> 4 | await expect(value).toHaveText("42");';
const wrong = { project: 'desktop', snapshot: 'heading "7"', completed: { test_run: mismatch, test_debug: 'Paused on error' } };
const tool = (args, name = 'generator_write_test') => ({
  finishReason: 'tool_calls', toolCalls: [{ id: 'op', name, arguments: args, argumentsText: JSON.stringify(args) }],
});
const tools = () => ['generator_write_test', 'planner_save_plan'].map(name => ({ function: { name, parameters: { properties: {} } } }));
function adapter(first) {
  const writes = [], logs = [];
  return {
    writes, logs, session: {
      tools, async write(file, code) { writes.push(code); },
      async runCase() { return writes.length === 1 ? first : null; },
    },
    input: { repairNotes: [], applicationFailures: [], requirements: 'After Finish the summary must be 42.',
      tracer: { log(...args) { logs.push(args); } } },
  };
}

test('a fresh unprivileged project does not inherit an imposed business journey from any Playwright role', async () => {
  const prompts = [];
  const { input, session } = adapter(null);
  Object.assign(session, { async setup() { return {}; }, async savePlan() { return 'plan'; }, async journal() {} });
  const setup = { name: '[REQ-001] Format', steps: [{ perform: 'Format', expect: ['42'] }] };
  await authorCases(session, { ...input, tracer: null, requirements: 'Format the expression', batch: { rows: [{ id: 'REQ-001' }] },
    chat: async ({ purpose, messages }) => {
      prompts.push(messages.map(m => m.content).join('\n'));
      if (purpose === 'playwright_planner') return tool({ suites: [{ tests: [setup] }] }, 'planner_save_plan');
      return tool({ code: initial });
    } });
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts.join('\n'), /rapid logout|immediate switch|request → approve|as its manager|pending request first|related stock/iu);
  assert.doesNotMatch(caseEvidence({}, target), /consumer|logout|login|sign out/iu);
});

test('healer uses official generator_write_test to fix assertions while still blocking sandbox escapes', async () => {
  const { session, input, writes } = adapter(wrong);
  const fixed = initial.replace('getByTestId("bad")', 'getByRole("heading")')
    .replace('\n});', '\n  await expect(page.getByRole("heading")).toHaveAttribute("data-theme", "dark");\n});');
  let step = 0;
  input.chat = async ({ messages }) => {
    step += 1;
    if (step === 1) return tool({ code: initial.replace('"42"', 'process.env.SECRET') });
    assert.match(messages.at(-1).content, /Forbidden/iu);
    return tool({ code: fixed });
  };
  const body = await verifyAndHeal(session, input, target, initial);
  assert.match(body, /toHaveText\("42"\)/u);
  assert.match(body, /toHaveAttribute\("data-theme", "dark"\)/u);
  assert.deepEqual(writes, [initial, fixed]);
});

test('the healer cannot replace a required summary with an unrelated theme attribute', async () => {
  const { session, input, writes } = adapter(wrong);
  const unrelated = initial.replace('.toHaveText("42")', '.toHaveAttribute("data-theme", "dark")');
  input.chat = async () => tool({ code: unrelated });
  await assert.rejects(verifyAndHeal(session, input, target, initial), { code: 'playwright_relaxation' });
  assert.deepEqual(writes, [initial]);
});

test('only a first draft can correct a static caption from a matching requirement and page', async () => {
  const caption = header + 'test("label", async ({page}) => { await expect(page.getByRole("button")).toHaveText("Save"); });';
  const replacement = caption.replace('"Save"', '"Submit"');
  const label = { name: 'label', file: target.file };
  const requirements = 'The button must display "Submit".';
  const snapshot = 'button "Submit"';
  const run = async ({ requirement = requirements, view = snapshot, script = caption, frozen = null, expected = replacement, accept = false }) => {
    const { session, input, writes } = adapter({ ...wrong, snapshot: view });
    input.requirements = requirement;
    input.chat = async () => tool({ code: expected });
    const result = verifyAndHeal(session, input, label, script, undefined, frozen);
    if (accept) {
      assert.equal(await result, expected.slice(header.length));
      assert.deepEqual(writes, [script, expected]);
    } else {
      await assert.rejects(result, { code: 'playwright_relaxation' });
      assert.deepEqual(writes, [script]);
    }
  };
  await run({ accept: true });
  await run({ accept: true, requirement: '按钮应显示“提交”。', view: '- button "提交" [ref=e12]', expected: replacement.replace('Submit', '提交') });
  await run({ frozen: caption });
  await run({ view: 'heading "Submit"' });
  await run({ view: 'button "Submit later"' });
  await run({ requirement: 'The button must not display "Submit".' });
  await run({ requirement: 'The button must display "Save".' });
  await run({ requirement: 'The heading must display "Submit".' });
  await run({ requirement: 'The button must display "7".', view: 'button "7"', script: caption.replace('"Save"', '"42"'), expected: replacement.replace('"Submit"', '"7"') });
  const act = value => value.replace('await expect', 'await page.getByRole("button").click(); await expect');
  await run({ script: act(caption), expected: act(replacement) });
  const negative = value => value.replace('.toHaveText', '.not.toHaveText');
  await run({ script: negative(caption), expected: negative(replacement) });
});

test('a disabled control or a timeout is an observation, not proof of an application defect', async () => {
  const output = '1) [id=case1] [project=desktop] Received: disabled\nwaiting for getByTestId("logout-button")';
  const call = async name => ({
    test_list: '[id=case1] [project=desktop] tests/case-1.spec.mjs:3',
    test_run: output, test_debug: 'Paused on error', browser_snapshot: 'button "退出登录" [disabled]',
  })[name];
  const state = await runCase(call, target.file, target.name);
  assert.equal(state.applicationError, undefined);
  assert.equal(state.completed.test_run, output);
  assert.match(failedCheck(state), /disabled/u);
});

test('failed-step diagnostics retain native expected and actual evidence without logging typed data or query strings', () => {
  const evidence = failedCheck({ completed: { test_run: mismatch + '\n> 5 | await page.fill("input", "PRIVATE_VALUE");\n  - waiting for https://localhost/search?query=PRIVATE_QUERY' } });
  assert.match(evidence, /Expected.*42.*Received.*7/u);
  assert.doesNotMatch(evidence, /PRIVATE_VALUE|PRIVATE_QUERY/u);
});

test('a diagnosed healer repair records the failing line, previous operation and subsequent replay', async () => {
  const { session, input, writes, logs } = adapter({
    ...wrong,
    snapshot: 'heading "Result"',
    completed: { test_run: "Error: element(s) not found\n - waiting for getByTestId('bad')\n> 4 | await expect(value).toHaveText('42');" },
  });
  const fixed = initial.replace('getByTestId("bad")', 'getByRole("heading")');
  input.chat = async () => tool({ code: fixed });
  const body = await verifyAndHeal(session, input, target, initial);
  assert.match(body, /getByRole\("heading"\)/u);
  assert.equal(writes.length, 2);
  const [note] = input.repairNotes;
  assert.equal(note.cause, 'healer');
  assert.equal(note.observation.signal, 'missing_target');
  assert.deepEqual(note.observation.previous, { action: 'click', line: 3 });
  assert.equal(note.observation.line, 4);
  assert.equal(note.replay, 'passed');
  assert.ok(logs.some(l => l[2] === 'playwright_replay'));
});

test('an inconclusive observation preserves the failing case and does not submit an edit', async () => {
  const { session, input, writes } = adapter(wrong);
  input.chat = async () => ({ content: 'INCONCLUSIVE: missing prerequisite evidence', toolCalls: [] });
  await assert.rejects(verifyAndHeal(session, input, target, initial), { code: 'playwright_inconclusive' });
  assert.deepEqual(writes, [initial]);
  assert.deepEqual(input.applicationFailures, []);
});

test('a paused debugger can supply scoped network evidence but a 4xx alone cannot decide the verdict', async () => {
  const snapshots = {
    test_list: '[id=c] [project=desktop] tests/case-1.spec.mjs:3',
    test_run: '1) [id=c] [project=desktop] ' + mismatch,
    test_debug: 'Paused on error', browser_snapshot: 'Rejected',
    browser_network_requests: [
      '### Result', '1. [GET] <app>/api/pages?access_token=PRIVATE => [200] OK',
      '2. [POST] <app>/api/pages/42 => [409] Conflict',
      '3. [GET] https://elsewhere.invalid/SECRET => [401] Unsafe',
      '4. [GET] <app>/reset/sensitive => [FAILED] private-error',
    ].join('\n'),
  };
  const observed = await runCase(async name => snapshots[name], target.file, target.name, true);
  assert.deepEqual(observed.network, ['GET /api/pages 200', 'POST /api/pages/:id 409', 'GET /reset/:id FAILED']);
  assert.equal(observed.applicationError, undefined);
  assert.doesNotMatch(JSON.stringify(observed.network), /PRIVATE|SECRET|sensitive|private-error/u);
});

test('the authoring report keeps a failed assertion alongside the teardown diagnostic without another debug run', async () => {
  const responses = {
    test_list: '[id=c] [project=desktop] tests/case-1.spec.mjs:3',
    test_run: '1) [id=c] [project=desktop] ' + mismatch + '\nError: Unexpected browser errors\nHTTP 500',
  };
  const failure = await runCase(async name => {
    assert.ok(Object.hasOwn(responses, name));
    return responses[name];
  }, target.file, target.name);
  assert.match(failure.applicationError, /Expected.*42.*Received.*7[\s\S]*Unexpected browser errors[\s\S]*500/u);
});

test('a debug-only pass preserves the original failure without assigning blame or editing the script', async () => {
  const failure = await runCase(async name => ({
    test_list: '[id=c] [project=desktop] tests/case-1.spec.mjs:3',
    test_run: '1) [id=c] [project=desktop] ' + mismatch, test_debug: '1 passed (1s)',
  })[name], target.file, target.name);
  const { session, input, writes } = adapter(failure);
  await assert.rejects(verifyAndHeal(session, input, target, initial), { code: 'playwright_inconclusive', message: /Received: "7"/u });
  assert.deepEqual(writes, [initial]);
  assert.deepEqual(input.applicationFailures, []);
});

test('caseEvidence surfaces static dynamic data-testid hints from client JS without exposing logic', () => {
  const evidence = caseEvidence({
    candidateFiles: [
      { path: 'public/index.html', content: '<main data-testid="shell"></main>' },
      { path: 'public/app.js', content: [
        'const secretLogic = 12345;',
        'row.innerHTML = `<button data-testid="approve-btn">Approve</button>`;',
        'el.dataset.testid = "status-badge";',
        'box.setAttribute("data-testid", "modal-confirm");',
      ].join('\n') },
    ],
  }, { name: 'Approve row' });
  assert.match(evidence, /approve-btn/u);
  assert.match(evidence, /status-badge/u);
  assert.match(evidence, /modal-confirm/u);
  assert.doesNotMatch(evidence, /secretLogic|12345/u);
});

test('verifyAndHeal enforces a bounded repair round cap and strips stray intent on read-only browser tools', async () => {
  const calls = [];
  const session = {
    tools: () => [
      { function: { name: 'browser_snapshot', parameters: { properties: {} } } },
      { function: { name: 'generator_write_test', parameters: { properties: {} } } },
    ],
    async inspect(name, args) {
      calls.push([name, args]);
      return '### Snapshot\nbutton "Finish"';
    },
    async write() {},
    async runCase() { return wrong; },
  };
  let turn = 0;
  let currentId = 'bad';
  const input = {
    repairNotes: [], applicationFailures: [], requirements: 'After Finish the summary must be 42.',
    async chat() {
      turn += 1;
      if (turn === 1) return tool({ intent: 'Inspect current page' }, 'browser_snapshot');
      currentId = 'try-' + turn;
      return tool({ code: initial.replace('getByTestId("bad")', 'getByTestId("' + currentId + '")') });
    },
  };
  await assert.rejects(verifyAndHeal(session, input, target, initial), { code: 'playwright_inconclusive', message: /max repair rounds/iu });
  assert.deepEqual(calls, [['browser_snapshot', {}]]);
});
