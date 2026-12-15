import test from 'node:test';
import assert from 'node:assert/strict';
import { codexConfig, parseOptions } from '../scripts/benchmark-webtest.mjs';
import { predictions, summary } from '../scripts/webtestbench/report.mjs';
import { planBlackBox } from '../lib/agentic/acceptance/playwright-direct.mjs';

test('explicit Codex reasoning level reaches the isolated account configuration', async () => {
  const args = ['--live', '--codex', '--model', 'gpt-6.3-astra', '--effort', 'high'];
  const options = parseOptions(args);
  const config = await codexConfig(options, { TASKFLOW_CODEX_EXE: 'cli' }, async () => true);
  assert.equal(config.reasoningEffort, 'high');
  assert.equal(config.apiKey, '');
  assert.throws(() => parseOptions(['--live', '--effort', 'high']));
  assert.throws(() => parseOptions([...args.slice(0, -1), 'invalid']));
});

const code = [
  'import {test,expect} from "./fixtures.mjs";', '{',
  'test("Change", async ({page}) => {',
  '  await expect(page.getByText("Before")).toBeVisible();',
  '  await page.getByText("Edit").click();',
  '  await expect(page.getByText("After")).toHaveCount(1);',
  '});', '}',
].join('\n');

function inspect(steps, passed = false, message = 'Error: expect(locator).toHaveCount(expected)') {
  const item = { caseId: 'case-1', name: 'Change (desktop)', title: 'Change',
    assertions: steps.length, assertionSteps: steps, pageChecked: true, passed };
  return predictions([{ name: 'Change' }], { cases: [item], failures: passed ? [] : [{ name: item.name, message }] }, code)[0];
}

test('a failed setup assertion or a skipped outcome does not count as a detected defect or pass', () => {
  const row = inspect([{ line: 4, column: 42, failed: true }]);
  assert.equal(row.status, 'unknown');
  assert.equal(row.outcome.reached, false);
  assert.equal(row.outcome.line, 6);
  assert.equal(inspect([{ line: 4, column: 42, failed: false }], true).status, 'unknown');
  assert.equal(inspect([{ line: 4, column: 42, failed: false }]).status, 'unknown');
});

test('an earlier failed assertion is traceable even when the target verdict stays unknown', () => {
  const row = inspect([{ line: 4, column: 42, failed: true }]);
  const skipped = inspect([{ line: 4, column: 42, failed: false }]);
  assert.deepEqual(row.outcome.interruptedAt, { line: 4, column: 42 });
  assert.equal(row.status, 'unknown');
  assert.equal(skipped.outcome.interruptedAt, undefined);
  assert.equal(inspect([{ line: 6, column: 41, failed: true }]).outcome.interruptedAt, undefined);
  const report = summary({ index: 'fixture', mode: 'live', rows: [row, skipped],
    status: 'incomplete', usage: { calls: 0, unknownUsageCalls: 0 } });
  assert.match(report, /第 4 行第 42 列/u);
  assert.match(report, /第 6 行业务断言未确认执行/u);
  assert.match(report, /单独验证/u);
});

test('recorded business assertions can fail or pass but ambiguous locators stay inconclusive', () => {
  const hit = [{ line: 6, column: 41, failed: true }];
  const row = inspect(hit);
  assert.equal(row.status, 'fail');
  assert.equal(row.outcome.reached, true);
  assert.equal(inspect(hit, false, 'Error: expect(received) strict mode violation').status, 'unknown');
  assert.equal(inspect([{ ...hit[0], failed: false }], true).status, 'pass');
  assert.equal(inspect([{ ...hit[0], failed: false }], false).status, 'unknown');
});

test('black-box authoring asks for boundary scenarios, actual controls and a final assertion, correcting invalid APIs', async () => {
  const prompts = [];
  const plan = await planBlackBox({ requirements: 'Edit a record', dom: 'Button: Edit\nDialog: Rename',
    chat: async ({ messages, purpose }) => {
      prompts.push(messages[0].content);
      if (purpose === 'playwright_planner') return { content: '{"tests":[{"name":"Change"}]}' };
      const source = code.replace('{\ntest(', 'test(').slice(0, -2);
      return { content: prompts.length === 2 ? source.replace('getByText', 'getByDisplayValue') : source };
    } });
  assert.match(prompts[0], /boundary/iu);
  assert.match(prompts[0], /immediate feedback/iu);
  assert.match(prompts[1], /final statement/iu);
  assert.match(prompts[1], /force: true/iu);
  assert.equal(prompts.length, 3);
  assert.doesNotMatch(plan.code, /getByDisplayValue/);
});
