import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAndHeal, authorCases } from '../lib/agentic/acceptance/playwright-agents.mjs';
import { caseEvidence, failedCheck } from '../lib/agentic/acceptance/playwright-evidence.mjs';
import { runCase } from '../lib/agentic/acceptance/playwright-session.mjs';
import { applyPlaywrightEdits } from '../lib/agentic/acceptance/playwright-edits.mjs';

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

test('repair checks apply to a full module too, preserving titles, assertions and exact expected outcomes', async () => {
  for (const modified of [
    initial.replace('"42"', '"7"'),
    initial.replace('"summary"', '"different"'),
    initial.replace(/  await expect.*\n/u, ''),
  ]) {
    const { session, input, writes } = adapter(wrong);
    const task = verifyAndHeal(session, { ...input, chat: async () => tool({ cause: 'locator', evidence: 'Received: "7"', code: modified }) }, target, initial);
    await assert.rejects(task, /assertion|expectation|outcome|title|original|evidence/iu);
    assert.deepEqual(writes, [initial]);
  }
});

test('a repair cannot manufacture progress with waits, forced interactions, a comment or weakened expectations', () => {
  for (const change of [
    { find: '"42"', replace: '"7"' },
    { find: '.toHaveText("42")', replace: '.toContainText("")' },
    { find: '.click()', replace: '.click({ force: true })' },
    { find: 'await expect(', replace: 'await page.waitForTimeout(800);\n  await expect(' },
    { find: 'await expect(', replace: '/* try again */ await expect(' },
  ]) assert.throws(() => applyPlaywrightEdits(initial, [change]), /unchanged|expected|expectation|outcome|force|sleep|waitForTimeout|assertion|evidence/iu);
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

test('a diagnosed local edit records the failing line, previous operation and subsequent replay without transferring form data', async () => {
  const { session, input, writes, logs } = adapter({
    ...wrong,
    snapshot: 'heading "Result"',
    completed: { test_run: "Error: element(s) not found\n - waiting for getByTestId('bad')\n> 4 | await expect(value).toHaveText('42');" },
  });
  let calls = 0;
  input.chat = async ({ tools, messages }) => {
    assert.equal(tools.find(t => t.function.name === 'generator_write_test').function.parameters.required.includes('evidence'), true);
    if (calls) assert.match(messages.at(-1).content, /evidence/iu);
    return tool({ cause: 'locator', evidence: calls++ ? 'element(s) not found' : 'fabricated telemetry',
      edits: [{ find: 'getByTestId("bad")', replace: 'getByRole("heading")' }] });
  };
  const body = await verifyAndHeal(session, input, target, initial);
  assert.match(body, /getByRole\("heading"\)/u);
  assert.equal(calls, 2);
  assert.equal(writes.length, 2);
  const [note] = input.repairNotes;
  assert.equal(note.cause, 'locator');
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

test('a corrected expectation needs an actual matching contract, not the observed screen number', async () => {
  const { session, input, writes } = adapter(wrong);
  input.requirements = 'The calculated summary must show 7 items';
  let n = 0;
  input.chat = async () => tool({
    cause: 'assertion', evidence: 'Received: "7"', edits: [{ find: '"42"', replace: '"7"' }],
    contract: n++ ? 'summary must show 7 items' : 'invented requirement for 7 items',
  });
  await verifyAndHeal(session, input, target, initial);
  assert.equal(n, 2);
  assert.equal(writes.length, 2);
  assert.match(writes.at(-1), /toHaveText\("7"\)/u);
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

test('repair evidence may cite the filtered debug traffic but never the test discovery listing', async () => {
  const { session, input } = adapter({ ...wrong, network: ['GET /data pending'],
    completed: { ...wrong.completed, test_list: 'test name only' } });
  let n = 0;
  input.chat = async () => tool({
    cause: 'readiness', evidence: n++ ? 'GET /data pending' : 'test name only',
    edits: [{ find: 'await expect(page', replace: 'await expect(page.getByRole("progressbar")).toBeHidden();\n  await expect(page' }],
  });
  await verifyAndHeal(session, input, target, initial);
  assert.equal(n, 2);
  assert.equal(input.repairNotes[0].evidenceSource, 'debugRequests');
});
