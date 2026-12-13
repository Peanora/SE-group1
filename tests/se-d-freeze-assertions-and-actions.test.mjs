import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoBrowserRelaxation,
  assertNoHttpRelaxation,
  validateAcceptanceScript,
} from '../lib/agentic/acceptance/validation.mjs';
import { mergeScriptParts } from '../lib/agentic/acceptance/batches.mjs';
import { authorCases, resumeCases, verifyAndHeal } from '../lib/agentic/acceptance/playwright-agents.mjs';

const HTTP_HEADER = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'import { requestJson, restartApp } from "./harness.mjs";',
].join('\n');

const PW_HEADER = 'import { test, expect } from "./fixtures.mjs";\n';

const toolCall = (args, name = 'generator_write_test') => ({
  finishReason: 'tool_calls',
  toolCalls: [{ id: 'tc-' + name, name, arguments: args, argumentsText: JSON.stringify(args) }],
});

function mockPwSession(firstFailure) {
  const writes = [];
  return {
    writes,
    session: {
      tools: () => ['generator_write_test', 'planner_save_plan'].map(name => ({
        function: { name, parameters: { properties: {} } },
      })),
      async setup() { return {}; },
      async journal() { return '# Steps\n'; },
      async savePlan() { return '# plan'; },
      async write(file, code) { writes.push({ file, code }); },
      async runCase() { return writes.length === 1 ? firstFailure : null; },
    },
  };
}

const PW_FAILURE = {
  project: 'desktop',
  snapshot: 'button "创建"',
  completed: {
    test_run: 'Error: expect(locator).toBeVisible() failed\nExpected: visible\nReceived: hidden\n> 4 | await expect(page.getByText("已创建")).toBeVisible();',
    test_debug: 'Paused on error',
  },
};

test('HTTP freeze blocks same-count status relaxation (400 -> <500 accepting 201) and status widening', () => {
  const base = HTTP_HEADER + '\n' + [
    'test("[REQ-001] reject empty title", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: { title: "" } });',
    '  assert.equal(r.status, 400);',
    '});',
  ].join('\n');

  const weakenedRange = base.replace('assert.equal(r.status, 400);', 'assert.ok(r.status < 500);');
  assert.throws(() => assertNoHttpRelaxation(base, weakenedRange), /201.*relaxation|relaxation/iu);

  const widened4xx = base.replace('assert.equal(r.status, 400);', 'assert.ok(r.status >= 400 && r.status < 500);');
  assert.throws(() => assertNoHttpRelaxation(base, widened4xx), /relaxation/iu);

  const widenedList = base.replace('assert.equal(r.status, 400);', 'assert.ok([400, 422].includes(r.status));');
  assert.throws(() => assertNoHttpRelaxation(base, widenedList), /relaxation/iu);

  const flippedStatus = base.replace('assert.equal(r.status, 400);', 'assert.equal(r.status, 201);');
  assert.throws(() => assertNoHttpRelaxation(base, flippedStatus), /relaxation/iu);

  const weakenedOk = base.replace('assert.equal(r.status, 400);', 'assert.ok(r.ok);');
  assert.throws(() => assertNoHttpRelaxation(base, weakenedOk), /relaxation/iu);
});

test('HTTP freeze blocks method downgrade, trivial endpoint swap, result weakening, restart drop, and dead helper padding', () => {
  const base = HTTP_HEADER + '\n' + [
    'test("[REQ-002] create and persist item", async () => {',
    '  const created = await requestJson("/api/items", { method: "POST", body: { title: "Alpha" } });',
    '  assert.equal(created.status, 201);',
    '  assert.equal(created.json.title, "Alpha");',
    '  await restartApp();',
    '  const listed = await requestJson("/api/items");',
    '  assert.equal(listed.status, 200);',
    '  assert.ok(listed.json.items.length > 0);',
    '});',
  ].join('\n');

  // Downgrade POST to GET
  const methodSwap = base.replace('{ method: "POST", body: { title: "Alpha" } }', '{ method: "GET" }');
  assert.throws(() => assertNoHttpRelaxation(base, methodSwap), /POST.*relaxation|relaxation/iu);

  // Downgrade domain route to /health
  const trivialRoute = base.replace('"/api/items", { method: "POST"', '"/health", { method: "POST"');
  assert.throws(() => assertNoHttpRelaxation(base, trivialRoute), /trivial.*relaxation|relaxation/iu);

  // Weakening exact title equality to truthy container
  const weakResult = base.replace('assert.equal(created.json.title, "Alpha");', 'assert.ok(created.json);');
  assert.throws(() => assertNoHttpRelaxation(base, weakResult), /relaxation/iu);

  // Weakening strict > 0 to >= 0
  const weakBound = base.replace('assert.ok(listed.json.items.length > 0);', 'assert.ok(listed.json.items.length >= 0);');
  assert.throws(() => assertNoHttpRelaxation(base, weakBound), /relaxation/iu);

  // Dropping restartApp()
  const noRestart = base.replace('  await restartApp();\n', '');
  assert.throws(() => assertNoHttpRelaxation(base, noRestart), /restartApp.*relaxation/iu);

  // Dead uncalled helper cannot pad dropped assertion
  const deadHelper = HTTP_HEADER + '\n' + [
    'function neverCalled(r) { assert.equal(r.status, 201); assert.equal(r.json.title, "Alpha"); }',
    'test("[REQ-002] create and persist item", async () => {',
    '  const created = await requestJson("/api/items", { method: "POST", body: { title: "Alpha" } });',
    '  assert.ok(created.status < 500);',
    '  await restartApp();',
    '  const listed = await requestJson("/api/items");',
    '  assert.equal(listed.status, 200);',
    '});',
  ].join('\n');
  assert.throws(() => assertNoHttpRelaxation(base, deadHelper), /relaxation/iu);
});

test('HTTP freeze blocks cross-test assertion smuggling and helper-hidden status relaxation', () => {
  const twoTests = HTTP_HEADER + '\n' + [
    'test("[REQ-001] invalid returns 400", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: {} });',
    '  assert.equal(r.status, 400);',
    '});',
    'test("[REQ-002] valid returns 201", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: { title: "Ok" } });',
    '  assert.equal(r.status, 201);',
    '});',
  ].join('\n');

  const smuggled = HTTP_HEADER + '\n' + [
    'test("[REQ-001] invalid returns 400", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: {} });',
    '  assert.ok(r.status < 500);',
    '});',
    'test("[REQ-002] valid returns 201", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: { title: "Ok" } });',
    '  assert.equal(r.status, 201);',
    '  assert.ok(r.json.id);',
    '});',
  ].join('\n');
  assert.throws(() => assertNoHttpRelaxation(twoTests, smuggled), /relaxation/iu);

  const helperRelaxed = HTTP_HEADER + '\n' + [
    'function expectStatus(res) { assert.ok(res.status < 500); }',
    'test("[REQ-001] invalid returns 400", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: {} });',
    '  expectStatus(r);',
    '});',
    'test("[REQ-002] valid returns 201", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: { title: "Ok" } });',
    '  assert.equal(r.status, 201);',
    '});',
  ].join('\n');
  assert.throws(() => assertNoHttpRelaxation(twoTests, helperRelaxed), /relaxation/iu);
});

test('HTTP freeze allows variable renaming, destructuring, equivalent asserts, local helpers, strengthening, and fixing invalid scripts', () => {
  const base = HTTP_HEADER + '\n' + [
    'test("[REQ-001] invalid returns 400", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: { title: "" } });',
    '  assert.equal(r.status, 400);',
    '  assert.ok(r.body);',
    '});',
    'test("[REQ-002] reject duplicate", async () => {',
    '  const r = await requestJson("/api/items", { method: "POST", body: { title: "dup" } });',
    '  assert.ok([400, 409].includes(r.status));',
    '});',
  ].join('\n');

  // Variable rename + destructuring + named assert + local helpers + strengthening
  const refactored = [
    'import test from "node:test";',
    'import { strictEqual, ok, match } from "node:assert/strict";',
    'import { requestJson as send } from "./harness.mjs";',
    'async function postItem(payload) { return send("/api/items", { method: "POST", body: payload }); }',
    'function expectCode(res, expected) { strictEqual(expected, res.status); }',
    'test("[REQ-001] invalid returns 400", async () => {',
    '  const response = await postItem({ title: "" });',
    '  expectCode(response, 400);',
    '  match(response.json.error, /title/i);',
    '});',
    'test("[REQ-002] reject duplicate", async () => {',
    '  const { status } = await postItem({ title: "dup" });',
    '  ok(status === 409);',
    '});',
  ].join('\n');
  assert.doesNotThrow(() => assertNoHttpRelaxation(base, refactored));

  // Fixing originally invalid scripts (tautology / missing request / syntax error)
  const invalidTautology = HTTP_HEADER + '\ntest("[REQ-001] broken", async () => { assert.ok(true); assert.equal(1, 1); });';
  const invalidSyntax = 'import test from "node:test"; test("x", async () => {';
  const fixedValid = HTTP_HEADER + '\ntest("[REQ-001] fixed", async () => { const r = await requestJson("/api/items"); assert.equal(r.status, 200); });';
  assert.doesNotThrow(() => assertNoHttpRelaxation(invalidTautology, fixedValid));
  assert.doesNotThrow(() => assertNoHttpRelaxation(invalidSyntax, fixedValid));

  // Reflexive unary tautology and constant-true OR are rejected by static validation
  const reflexiveOk = HTTP_HEADER + '\ntest("[REQ-001] bad", async () => { const r = await requestJson("/api/items"); assert.ok(r.status === r.status); });';
  const constOrOk = HTTP_HEADER + '\ntest("[REQ-001] bad", async () => { const r = await requestJson("/api/items"); assert.ok(true || r.status === 400); });';
  assert.equal(validateAcceptanceScript(reflexiveOk, 'http').ok, false);
  assert.equal(validateAcceptanceScript(constOrOk, 'http').ok, false);
});

test('HTTP freeze works consistently across merged multi-part IIFE suites', () => {
  const part1 = HTTP_HEADER + '\ntest("[REQ-001] invalid", async () => { const r = await requestJson("/api/a", { method: "POST", body: {} }); assert.equal(r.status, 400); });';
  const part2 = HTTP_HEADER + '\ntest("[REQ-002] list", async () => { const r = await requestJson("/api/b"); assert.equal(r.status, 200); });';
  const mergedPrev = mergeScriptParts([part1, part2]);
  const mergedRelaxed = mergeScriptParts([part1.replace('assert.equal(r.status, 400);', 'assert.ok(r.status < 500);'), part2]);
  const mergedEquiv = mergeScriptParts([part1.replace('assert.equal(r.status, 400);', 'assert.ok(r.status === 400);'), part2]);

  assert.throws(() => assertNoHttpRelaxation(mergedPrev, mergedRelaxed), /relaxation/iu);
  assert.doesNotThrow(() => assertNoHttpRelaxation(mergedPrev, mergedEquiv));
});

test('Playwright verifyAndHeal blocks truncation to first visibility check without looping indefinitely', async () => {
  const initial = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
  ].join('\n');
  const truncated = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '});',
  ].join('\n');

  const { session, writes } = mockPwSession(PW_FAILURE);
  let chatCalls = 0;
  const input = {
    repairNotes: [],
    applicationFailures: [],
    requirements: '点击按钮后应显示已创建。',
    async chat() {
      chatCalls += 1;
      return toolCall({ code: truncated });
    },
  };

  await assert.rejects(
    verifyAndHeal(session, input, { name: '[REQ-001] create item', file: 'tests/case-1.spec.mjs' }, initial),
    err => err.code === 'playwright_relaxation' && /relaxation/iu.test(err.message),
  );
  assert.equal(writes.length, 1, 'must never write relaxed spec to disk or replay it');
  assert.ok(chatCalls <= 2, `must fail fast without retry loop (got ${chatCalls} calls)`);
});

test('Playwright freeze blocks same-count downgrades, action loss, phase shift, duplicate padding, reload drop, swallowed catch, and polarity flip', () => {
  const initial = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
  ].join('\n');

  // Same assertion count (2) + click kept, but post-action text outcome downgraded to generic button visibility
  const downgradedGeneric = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '});',
  ].join('\n');
  assert.throws(() => assertNoBrowserRelaxation(initial, downgradedGeneric), { code: 'playwright_relaxation' });

  // Downgraded to body visibility or wildcard regex
  const downgradedBody = initial.replace('page.getByText("已创建")', 'page.locator("body")');
  assert.throws(() => assertNoBrowserRelaxation(initial, downgradedBody), { code: 'playwright_relaxation' });

  const downgradedWildcard = initial.replace('expect(page.getByText("已创建")).toBeVisible()', 'expect(page.getByTestId("status")).toHaveText(/.+/)');
  assert.throws(() => assertNoBrowserRelaxation(initial, downgradedWildcard), { code: 'playwright_relaxation' });

  // Dropped click, padded with another visibility assertion
  const droppedClick = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
  ].join('\n');
  assert.throws(() => assertNoBrowserRelaxation(initial, droppedClick), { code: 'playwright_relaxation' });

  // Moved post-action assertion before click
  const movedBeforeAction = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '});',
  ].join('\n');
  assert.throws(() => assertNoBrowserRelaxation(initial, movedBeforeAction), { code: 'playwright_relaxation' });

  // Swallowed assertion in try/catch
  const swallowedCatch = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '  try { await expect(page.getByText("已创建")).toBeVisible(); } catch {}',
    '});',
  ].join('\n');
  assert.throws(() => assertNoBrowserRelaxation(initial, swallowedCatch), { code: 'playwright_relaxation' });

  // Duplicate pre-action text assertion repeated after click
  const withPreText = PW_HEADER + [
    'test("[REQ-002] submit", async ({ page }) => {',
    '  await expect(page.getByText("提交")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
  ].join('\n');
  const dupPreText = withPreText.replace('getByText("已创建")', 'getByText("提交")');
  assert.throws(() => assertNoBrowserRelaxation(withPreText, dupPreText), { code: 'playwright_relaxation' });

  // Reload persistence drop and disabled guard flip
  const persist = PW_HEADER + [
    'test("[REQ-003] persist", async ({ page }) => {',
    '  await page.getByLabel("标题").fill("A");',
    '  await page.getByRole("button").click();',
    '  await page.reload();',
    '  await expect(page.getByText("A")).toBeVisible();',
    '});',
  ].join('\n');
  assert.throws(() => assertNoBrowserRelaxation(persist, persist.replace('  await page.reload();\n', '')), { code: 'playwright_relaxation' });

  const guard = PW_HEADER + 'test("[REQ-004] guard", async ({ page }) => { await expect(page.getByTestId("submit")).toBeDisabled(); });';
  assert.throws(() => assertNoBrowserRelaxation(guard, guard.replace('toBeDisabled', 'toBeEnabled')), { code: 'playwright_relaxation' });
});

test('Playwright verifyAndHeal allows real locator repair, prerequisite additions, equivalent upgrade, and 1-step self-correction', async () => {
  const initial = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button", { name: "保存" })).toBeVisible();',
    '  await page.getByRole("button", { name: "保存" }).click();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
  ].join('\n');

  const truncated = PW_HEADER + 'test("[REQ-001] create item", async ({ page }) => { await expect(page.getByRole("button")).toBeVisible(); });';

  const legitimateRepair = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await page.getByLabel("标题").fill("新任务");',
    '  await expect(page.getByTestId("save-btn")).toBeVisible();',
    '  await page.getByTestId("save-btn").click();',
    '  await test.step("verify outcome", async () => {',
    '    await expect(page.getByTestId("toast")).toContainText("已创建");',
    '  });',
    '});',
  ].join('\n');

  const { session, writes } = mockPwSession(PW_FAILURE);
  let turn = 0;
  const input = {
    repairNotes: [],
    applicationFailures: [],
    requirements: '填写标题并点击保存后显示已创建。',
    async chat({ messages }) {
      turn += 1;
      if (turn === 1) return toolCall({ code: truncated });
      assert.match(messages.at(-1).content, /relaxation/iu);
      return toolCall({ code: legitimateRepair });
    },
  };

  const body = await verifyAndHeal(session, input, { name: '[REQ-001] create item', file: 'tests/case-1.spec.mjs' }, initial);
  assert.equal(turn, 2);
  assert.equal(writes.length, 2);
  assert.match(body, /toContainText\("已创建"\)/u);
});

test('Playwright resumeCases gapRepair enforces semantic freeze and allows strengthening', async () => {
  const resumeCode = PW_HEADER + [
    '{',
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByRole("button")).toBeVisible();',
    '  await page.getByRole("button").click();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
    '}',
  ].join('\n');
  const baseInput = {
    resumeCode,
    cases: [{ title: '[REQ-001] create item', caseId: 'case-1', passed: false, skipped: false, gapRepair: true, line: 3 }],
    titles: ['[REQ-001] create item'],
    feedback: { issues: [{ key: 'reload_gap', title: 'Add reload check', detail: 'Verify persistence after reload' }] },
    repairNotes: [],
    applicationFailures: [],
    requirements: '创建后刷新仍保留。',
  };

  // Negative: gap repair attempts to drop click and outcome check
  const { session: badSession } = mockPwSession(null);
  let badTurns = 0;
  await assert.rejects(
    resumeCases(badSession, {
      ...baseInput,
      async chat() {
        badTurns += 1;
        return toolCall({
          code: PW_HEADER + 'test("[REQ-001] create item", async ({ page }) => { await expect(page.getByRole("button")).toBeVisible(); });',
        });
      },
    }),
    { code: 'playwright_relaxation' },
  );
  assert.ok(badTurns <= 2);

  // Positive: gap repair keeps original action & assertion and adds reload persistence check
  const { session: goodSession } = mockPwSession(null);
  const strengthened = PW_HEADER + [
    'test("[REQ-001] create item", async ({ page }) => {',
    '  await expect(page.getByTestId("create-btn")).toBeVisible();',
    '  await page.getByTestId("create-btn").click();',
    '  await expect(page.getByTestId("toast")).toContainText("已创建");',
    '  await page.reload();',
    '  await expect(page.getByText("已创建")).toBeVisible();',
    '});',
  ].join('\n');
  const updated = await resumeCases(goodSession, {
    ...baseInput,
    async chat() { return toolCall({ code: strengthened }); },
  });
  assert.match(updated, /page\.reload\(\)/u);
  assert.match(updated, /toContainText\("已创建"\)/u);
});

test('Playwright authorCases generator rejects tautological or assertion-less drafts before accepting', async () => {
  const { session } = mockPwSession(null);
  let genTurns = 0;
  const setup = { name: '[REQ-001] Check list', steps: [{ perform: 'Open', expect: ['Visible'] }] };
  const validSpec = PW_HEADER + 'test("[REQ-001] Check list", async ({ page }) => { await expect(page.getByText("Visible")).toBeVisible(); });';

  const result = await authorCases(session, {
    repairNotes: [],
    applicationFailures: [],
    requirements: 'Show list',
    batch: { rows: [{ id: 'REQ-001' }] },
    async chat({ purpose, messages }) {
      if (purpose === 'playwright_planner') return toolCall({ suites: [{ tests: [setup] }] }, 'planner_save_plan');
      genTurns += 1;
      if (genTurns === 1) {
        return toolCall({ code: PW_HEADER + 'test("[REQ-001] Check list", async ({ page }) => { expect(true).toBe(true); });' });
      }
      assert.match(messages.at(-1).content, /Tautological|Constant|forbidden/iu);
      return toolCall({ code: validSpec });
    },
  });
  assert.equal(genTurns, 2);
  assert.match(result.code, /getByText\("Visible"\)/u);
});
