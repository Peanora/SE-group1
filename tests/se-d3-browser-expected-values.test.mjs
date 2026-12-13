import test from 'node:test';
import assert from 'node:assert/strict';
import { assertNoBrowserRelaxation, findBrowserRelaxation } from '../lib/agentic/acceptance/playwright-semantic-freeze.mjs';
import { verifyAndHeal } from '../lib/agentic/acceptance/playwright-agents.mjs';

const PW_HEADER = 'import { test, expect } from "./fixtures.mjs";\n';

const wrap = (body, title = '[REQ-002] delete Task A keeps Task B') => PW_HEADER + [
  `test("${title}", async ({ page }) => {`,
  body,
  '});',
].join('\n');

function mockHealerSession() {
  const writes = [];
  const failure = {
    project: 'desktop',
    snapshot: 'listitem "Task A" button "Delete"; listitem "Task B" button "Delete"',
    completed: {
      test_run: 'Error: locator not found: getByTestId("delete-a")\n> 3 | await page.getByTestId("delete-a").click();',
      test_debug: 'Paused on error',
    },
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

test('D3 blocks same-count expected value swaps (count, positive text, negative text, regex widening, attribute substitution)', () => {
  const initial = wrap([
    '  await page.getByTestId("delete-a").click();',
    '  await expect(page.getByTestId("rows")).toHaveCount(1);',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
    '  await expect(page.getByTestId("title")).not.toHaveText("Task A");',
  ].join('\n'));

  const mutations = [
    ['count 1 -> 2', initial.replace('toHaveCount(1)', 'toHaveCount(2)')],
    ['count 1 -> 0', initial.replace('toHaveCount(1)', 'toHaveCount(0)')],
    ['count 1 -> > 0', initial.replace('await expect(page.getByTestId("rows")).toHaveCount(1);', 'expect(await page.getByTestId("rows").count()).toBeGreaterThan(0);')],
    ['count 1 -> >= 1', initial.replace('await expect(page.getByTestId("rows")).toHaveCount(1);', 'expect(await page.getByTestId("rows").count()).toBeGreaterThanOrEqual(1);')],
    ['positive Task B -> Task A', initial.replace('toHaveText("Task B")', 'toHaveText("Task A")')],
    ['positive Task B -> Task (shortened)', initial.replace('toHaveText("Task B")', 'toContainText("Task")')],
    ['positive Task B -> Task A Task B', initial.replace('toHaveText("Task B")', 'toHaveText("Task A Task B")')],
    ['positive Task B -> alternation regex', initial.replace('toHaveText("Task B")', 'toHaveText(/Task A|Task B/)')],
    ['positive Task B -> char-class regex', initial.replace('toHaveText("Task B")', 'toHaveText(/Task [AB]/)')],
    ['positive Task B -> unrelated attribute', initial.replace('toHaveText("Task B")', 'toHaveAttribute("data-theme", "dark")')],
    ['negative Task A -> Task C', initial.replace('not.toHaveText("Task A")', 'not.toHaveText("Task C")')],
    ['negative Task A -> Task A (deleted)', initial.replace('not.toHaveText("Task A")', 'not.toHaveText("Task A (deleted)")')],
    ['swapped Task B and Task A', initial.replace('toHaveText("Task B")', 'toHaveText("Task A")').replace('not.toHaveText("Task A")', 'not.toHaveText("Task B")')],
  ];

  for (const [label, mutated] of mutations) {
    assert.throws(
      () => assertNoBrowserRelaxation(initial, mutated),
      { code: 'playwright_relaxation' },
      `Expected relaxation block for: ${label}`,
    );
  }
});

test('D3 blocks collection inclusion/absence swaps, duplicate erosion, order reversal, and phase smuggling', () => {
  const collectionBase = wrap([
    '  await page.getByTestId("delete-a").click();',
    '  await expect(page.getByTestId("todo-count")).toHaveText("1");',
    '  await expect(page.getByTestId("todo-row")).toHaveCount(1);',
    '  const titles = await page.getByTestId("todo-title").allTextContents();',
    '  expect(titles).not.toContain("Task A");',
    '  expect(titles).toContain("Task B");',
  ].join('\n'));

  assert.throws(() => assertNoBrowserRelaxation(collectionBase, collectionBase.replace('toHaveText("1")', 'toHaveText("2")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(collectionBase, collectionBase.replace('toHaveText("1")', 'toHaveText("12")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(collectionBase, collectionBase.replace('toHaveCount(1)', 'toHaveCount(2)')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(collectionBase, collectionBase.replace('not.toContain("Task A")', 'not.toContain("Task C")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(collectionBase, collectionBase.replace('toContain("Task B")', 'toContain("Task A")')), { code: 'playwright_relaxation' });
  assert.throws(
    () => assertNoBrowserRelaxation(
      collectionBase,
      collectionBase.replace('expect(titles).not.toContain("Task A");', 'await expect(page.getByTestId("todo-list")).not.toHaveText("Task A");'),
    ),
    { code: 'playwright_relaxation' },
    'must not weaken absence check not.toContain to container exact not.toHaveText',
  );

  // Duplicate items in array expectation must preserve multiplicity
  const dupArrayBase = wrap([
    '  await page.getByTestId("duplicate-btn").click();',
    '  await expect(page.getByTestId("row-title")).toHaveText(["Task B", "Task B"]);',
  ].join('\n'));
  assert.throws(
    () => assertNoBrowserRelaxation(dupArrayBase, dupArrayBase.replace('["Task B", "Task B"]', '["Task B", "Task A"]')),
    { code: 'playwright_relaxation' },
  );
  assert.throws(
    () => assertNoBrowserRelaxation(dupArrayBase, dupArrayBase.replace('["Task B", "Task B"]', '["Task B"]')),
    { code: 'playwright_relaxation' },
  );

  // Ordered sequence reversal must be blocked
  const sortBase = wrap([
    '  await page.getByTestId("sort-asc").click();',
    '  await expect(page.getByTestId("row-title")).toHaveText(["Alpha", "Beta"]);',
  ].join('\n'));
  assert.throws(
    () => assertNoBrowserRelaxation(sortBase, sortBase.replace('["Alpha", "Beta"]', '["Beta", "Alpha"]')),
    { code: 'playwright_relaxation' },
  );

  // Post-reload duplicate text swap must not be satisfied by pre-reload copy
  const reloadBase = wrap([
    '  await page.getByLabel("Title").fill("Task B");',
    '  await page.getByRole("button", { name: "Add" }).click();',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
    '  await page.reload();',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
  ].join('\n'));
  const postReloadSwapped = wrap([
    '  await page.getByLabel("Title").fill("Task B");',
    '  await page.getByRole("button", { name: "Add" }).click();',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
    '  await page.reload();',
    '  await expect(page.getByTestId("title")).toHaveText("Task A");',
  ].join('\n'));
  assert.throws(() => assertNoBrowserRelaxation(reloadBase, postReloadSwapped), { code: 'playwright_relaxation' });
});

test('D3 blocks visible-text, value, URL, title, attribute, boolean-state, and key-input swaps', () => {
  const visBase = wrap([
    '  await page.getByTestId("save").click();',
    '  await expect(page.getByText("Saved OK")).toBeVisible();',
    '  await expect(page.getByRole("heading", { name: "Summary" })).toBeVisible();',
    '  await expect(page.getByText("Draft")).toHaveCount(0);',
  ].join('\n'));
  assert.throws(() => assertNoBrowserRelaxation(visBase, visBase.replace('getByText("Saved OK")', 'getByText("Save")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(visBase, visBase.replace('name: "Summary"', 'name: "Error"')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(visBase, visBase.replace('getByText("Draft")', 'getByText("Other")')), { code: 'playwright_relaxation' });

  const formBase = wrap([
    '  await page.goto("/tasks/2");',
    '  await page.getByLabel("Title").fill("Task B");',
    '  await page.getByLabel("Priority").selectOption("high");',
    '  await page.getByLabel("Title").press("Escape");',
    '  await page.getByRole("checkbox").setChecked(true);',
    '  await expect(page.getByLabel("Title")).toHaveValue("Task B");',
    '  await expect(page).toHaveURL("/tasks/2");',
    '  await expect(page).toHaveTitle("Task Detail");',
    '  await expect(page.getByTestId("badge")).toHaveAttribute("data-status", "completed");',
    '  await expect(page.getByTestId("chk")).toBeChecked();',
  ].join('\n'));
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('goto("/tasks/2")', 'goto("/tasks/1")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('fill("Task B")', 'fill("Task A")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('selectOption("high")', 'selectOption("low")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('press("Escape")', 'press("Enter")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('setChecked(true)', 'setChecked(false)')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('toHaveValue("Task B")', 'toHaveValue("Task A")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('toHaveURL("/tasks/2")', 'toHaveURL("/tasks/1")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('toHaveTitle("Task Detail")', 'toHaveTitle("Home")')), { code: 'playwright_relaxation' });
  assert.throws(() => assertNoBrowserRelaxation(formBase, formBase.replace('"completed"', '"pending"')), { code: 'playwright_relaxation' });
  assert.throws(
    () => assertNoBrowserRelaxation(formBase, formBase.replace('page.getByTestId("chk")).toBeChecked()', 'page.getByRole("checkbox")).not.toBeChecked()')),
    { code: 'playwright_relaxation' },
    'flipping boolean state while changing locator must still be blocked',
  );

  // Empty boundary input and duplicate input preservation
  const emptyInputBase = wrap([
    '  await page.getByLabel("Title").fill("");',
    '  await page.getByRole("button", { name: "Add" }).click();',
    '  await expect(page.getByText("Title required")).toBeVisible();',
  ].join('\n'));
  assert.throws(() => assertNoBrowserRelaxation(emptyInputBase, emptyInputBase.replace('fill("")', 'fill("Valid Title")')), { code: 'playwright_relaxation' });

  const dupInputBase = wrap([
    '  await page.getByLabel("Title").fill("Task A");',
    '  await page.getByRole("button", { name: "Add" }).click();',
    '  await page.getByLabel("Title").fill("Task A");',
    '  await page.getByRole("button", { name: "Add" }).click();',
    '  await expect(page.getByText("Duplicate")).toBeVisible();',
  ].join('\n'));
  assert.throws(
    () => assertNoBrowserRelaxation(
      dupInputBase,
      dupInputBase.replace('  await page.getByLabel("Title").fill("Task A");\n  await page.getByRole("button", { name: "Add" }).click();\n  await expect',
        '  await page.getByLabel("Title").fill("Task B");\n  await page.getByRole("button", { name: "Add" }).click();\n  await expect'),
    ),
    { code: 'playwright_relaxation' },
  );
});

test('D3 allows locator repairs, variable renames, equivalent rewrites, new layouts, options, helpers, and strengthening', () => {
  const initial = wrap([
    '  await page.getByTestId("delete-a").click();',
    '  await expect(page.getByTestId("rows")).toHaveCount(1);',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
    '  await expect(page.getByTestId("title")).not.toHaveText("Task A");',
  ].join('\n'));

  // 1. Locator repair getByTestId -> getByRole + new confirmation step + timeout options
  const locatorAndLayoutRepair = wrap([
    '  const targetRow = page.getByRole("listitem").filter({ hasText: "Task A" });',
    '  await targetRow.getByRole("button", { name: "Delete" }).click();',
    '  await page.getByRole("button", { name: "Confirm" }).click();',
    '  await expect(page.getByRole("listitem")).toHaveCount(1, { timeout: 5000 });',
    '  await expect(page.getByRole("heading")).toContainText("Task B", { timeout: 5000 });',
    '  await expect(page.getByText("Task A")).toBeHidden();',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(initial, locatorAndLayoutRepair));

  // 2. Variable rename, destructuring, nested local helper, and equivalent allTextContents/poll rewrites
  const refactoredHelper = PW_HEADER + [
    'test("[REQ-002] delete Task A keeps Task B", async ({ page }) => {',
    '  const expected = { remaining: "Task B", removed: "Task A", total: 1 };',
    '  const { remaining, removed, total } = expected;',
    '  async function verifyRows(expectedCount, keepText, goneText) {',
    '    await expect.poll(async () => page.getByRole("listitem").count()).toBe(expectedCount);',
    '    const labels = await page.getByRole("listitem").allTextContents();',
    '    expect(labels.includes(keepText)).toBe(true);',
    '    expect(labels.every(item => item !== goneText)).toBe(true);',
    '  }',
    '  await page.getByRole("button", { name: "Remove Task A" }).click();',
    '  await verifyRows(total, remaining, removed);',
    '});',
  ].join('\n');
  assert.doesNotThrow(() => assertNoBrowserRelaxation(initial, refactoredHelper));

  // 3. Literal-equivalent regex + getByText visible + toHaveCount(0)
  const regexAndVisible = wrap([
    '  await page.getByRole("button", { name: "Delete" }).first().click();',
    '  await expect(page.getByRole("row")).toHaveCount(1);',
    '  await expect(page.getByRole("row")).toHaveText(/^\\s*Task B\\s*$/i);',
    '  await expect(page.getByText("Task A")).toHaveCount(0);',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(initial, regexAndVisible));

  // 4. Stock regression equivalence: getByText("5").toBeVisible() -> getByTestId().toHaveText("5")
  const stockDraft = wrap('  await expect(page.getByText("5")).toBeVisible({ timeout: 800 });', '[REQ-006] Return two devices');
  const stockRepair = wrap([
    '  await test.step("Check available quantity", async () => {',
    '    await expect(page.getByTestId("equipment-available")).toHaveText("5", { timeout: 800 });',
    '  });',
  ].join('\n'), '[REQ-006] Return two devices');
  assert.doesNotThrow(() => assertNoBrowserRelaxation(stockDraft, stockRepair));

  // 5. Ordered array rewritten to count + nth(0)/nth(1) checks in same order
  const sortBase = wrap([
    '  await page.getByTestId("sort-asc").click();',
    '  await expect(page.getByTestId("row-title")).toHaveText(["Alpha", "Beta"]);',
  ].join('\n'));
  const sortByNth = wrap([
    '  await page.getByRole("button", { name: "Sort" }).click();',
    '  const rows = page.getByRole("listitem");',
    '  await expect(rows).toHaveCount(2);',
    '  await expect(rows.nth(0)).toContainText("Alpha");',
    '  await expect(rows.nth(1)).toContainText("Beta");',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(sortBase, sortByNth));

  // 6. Equivalent inputs: fill("") -> fill("   "), fill -> type, press("Enter") -> added submit click, aria-disabled <-> toBeDisabled
  const inputBase = wrap([
    '  await page.getByLabel("Note").fill("");',
    '  await page.getByLabel("Title").fill("Task B");',
    '  await page.getByLabel("Title").press("Enter");',
    '  await expect(page.getByTestId("submit")).toHaveAttribute("aria-disabled", "true");',
  ].join('\n'));
  const inputEquiv = wrap([
    '  await page.getByTestId("note-input").fill("   ");',
    '  await page.getByTestId("title-input").type("Task B");',
    '  await page.getByTestId("submit-btn").click();',
    '  await expect(page.getByTestId("submit-btn")).toBeDisabled();',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(inputBase, inputEquiv));

  // 7. Static for..of loop unrolling and strengthening weaker assertions
  const weakBase = wrap([
    '  await page.getByTestId("create").click();',
    '  expect(await page.getByTestId("rows").count()).toBeGreaterThan(0);',
    '  await expect(page.getByTestId("title")).toHaveText(/.+/);',
    '  await expect(page.getByTestId("tag")).toHaveText(/Task [BC]/);',
  ].join('\n'));
  const strengthened = wrap([
    '  await page.getByRole("button", { name: "Create" }).click();',
    '  await expect(page.getByRole("listitem")).toHaveCount(1);',
    '  for (const text of ["Task B", "Task C"]) {',
    '    await expect(page.getByText(text)).toBeVisible();',
    '  }',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(weakBase, strengthened));

  // 8. Dynamic inputs and dynamic counts are not over-locked
  const dynamicBase = wrap([
    '  const before = await page.getByTestId("rows").count();',
    '  const label = `Task-${Date.now()}`;',
    '  await page.getByLabel("Title").fill(label);',
    '  await page.getByRole("button", { name: "Add" }).click();',
    '  expect(await page.getByTestId("rows").count()).toBe(before + 1);',
  ].join('\n'));
  const dynamicRepaired = wrap([
    '  const prevTotal = await page.getByRole("listitem").count();',
    '  const uniqueTitle = `Item-${Date.now()}`;',
    '  await page.getByTestId("title-field").fill(uniqueTitle);',
    '  await page.getByTestId("add-btn").click();',
    '  expect(await page.getByRole("listitem").count()).toBe(prevTotal + 1);',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(dynamicBase, dynamicRepaired));
});

test('D3 allows repairing historical invalid scripts and preserves only valid original assertions', () => {
  const validFixed = wrap([
    '  await page.getByRole("button", { name: "Delete" }).click();',
    '  await expect(page.getByRole("listitem")).toHaveCount(1);',
    '  await expect(page.getByText("Task B")).toBeVisible();',
  ].join('\n'));

  const historicalInvalid = [
    'import { test, expect } from "./fixtures.mjs"; test("broken", async ({ page }) => {',
    wrap('  expect(true).toBe(true);'),
    PW_HEADER + 'test.skip("[REQ-002] skipped", async ({ page }) => { await expect(page.getByText("Old")).toBeVisible(); });',
    wrap('  await expect(page.locator("body")).toBeVisible();'),
    'import test from "node:test"; import assert from "node:assert/strict"; test("legacy", async () => { assert.equal(1, 1); });',
  ];
  for (const prev of historicalInvalid) {
    assert.equal(findBrowserRelaxation(prev, validFixed), null);
  }

  // Only valid assertions from the previous test are preserved (swallowed, dead-branch, and tier-0 checks are ignored)
  const mixedPrev = wrap([
    '  await page.getByTestId("delete-a").click();',
    '  await expect(page.locator("body")).toBeVisible();',
    '  await expect(page.getByTestId("title")).toContainText("");',
    '  try { await expect(page.getByTestId("ghost")).toHaveText("SwallowedValue"); } catch {}',
    '  if (false) { await expect(page.getByTestId("dead")).toHaveText("DeadValue"); }',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
  ].join('\n'));
  const cleanNext = wrap([
    '  await page.getByRole("button", { name: "Delete" }).click();',
    '  await expect(page.getByRole("heading")).toHaveText("Task B");',
  ].join('\n'));
  assert.doesNotThrow(() => assertNoBrowserRelaxation(mixedPrev, cleanNext));

  // Reordered multi-test suite: invalid Test 1 can be repaired while valid Test 2 keeps expected values
  const multiPrev = PW_HEADER + [
    'test("[REQ-001] broken legacy", async ({ page }) => {',
    '  await expect(page.locator("body")).toBeVisible();',
    '});',
    'test("[REQ-002] valid case", async ({ page }) => {',
    '  await page.getByTestId("delete-a").click();',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
    '});',
  ].join('\n');
  const multiFixedReordered = PW_HEADER + [
    'test("[REQ-002] valid case", async ({ page }) => {',
    '  await page.getByRole("button", { name: "Delete" }).click();',
    '  await expect(page.getByRole("heading")).toContainText("Task B");',
    '});',
    'test("[REQ-001] broken legacy", async ({ page }) => {',
    '  await expect(page.getByText("Ready")).toBeVisible();',
    '});',
  ].join('\n');
  assert.doesNotThrow(() => assertNoBrowserRelaxation(multiPrev, multiFixedReordered));
  assert.throws(
    () => assertNoBrowserRelaxation(multiPrev, multiFixedReordered.replace('toContainText("Task B")', 'toContainText("Task A")')),
    { code: 'playwright_relaxation' },
  );
});

test('D3 verifyAndHeal blocks expected-value swap and accepts self-corrected locator repair', async () => {
  const initial = wrap([
    '  await page.getByTestId("delete-a").click();',
    '  await expect(page.getByTestId("rows")).toHaveCount(1);',
    '  await expect(page.getByTestId("title")).toHaveText("Task B");',
    '  await expect(page.getByTestId("title")).not.toHaveText("Task A");',
  ].join('\n'));
  const swappedValue = initial.replace('toHaveText("Task B")', 'toHaveText("Task A")');
  const legitRepair = wrap([
    '  await page.getByRole("listitem").filter({ hasText: "Task A" }).getByRole("button", { name: "Delete" }).click();',
    '  await expect(page.getByRole("listitem")).toHaveCount(1);',
    '  await expect(page.getByRole("listitem")).toContainText("Task B");',
    '  await expect(page.getByText("Task A")).toBeHidden();',
  ].join('\n'));
  const specCase = { name: '[REQ-002] delete Task A keeps Task B', file: 'tests/case-1.spec.mjs' };

  // Repeated value swap fails fast without writing relaxed spec
  const bad = mockHealerSession();
  await assert.rejects(
    verifyAndHeal(bad.session, {
      repairNotes: [],
      applicationFailures: [],
      requirements: 'Delete Task A keeps Task B.',
      chat: async () => healerWrite(swappedValue),
    }, specCase, initial),
    { code: 'playwright_relaxation' },
  );
  assert.equal(bad.writes.length, 1);

  // 1-step self-correction after rejection succeeds with legitimate locator repair
  const good = mockHealerSession();
  let turn = 0;
  const body = await verifyAndHeal(good.session, {
    repairNotes: [],
    applicationFailures: [],
    requirements: 'Delete Task A keeps Task B.',
    async chat({ messages }) {
      turn += 1;
      if (turn === 1) return healerWrite(swappedValue);
      assert.match(messages.at(-1).content, /Task B/u);
      return healerWrite(legitRepair);
    },
  }, specCase, initial);
  assert.equal(turn, 2);
  assert.equal(good.writes.length, 2);
  assert.match(body, /toContainText\("Task B"\)/u);
});
