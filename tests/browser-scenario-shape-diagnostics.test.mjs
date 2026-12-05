import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnoseBrowserScenarioShape } from '../lib/browser-scenario-repair.mjs';
const scenario = step => ({ version: 1, sessions: ['visitor'], steps: [{ id: 'observe', session: 'visitor', requirementIds: ['R1'], ...step }] });
test('container cannot impersonate an item and diagnostics keep the original scenario unchanged', () => {
  const raw = scenario({ op: 'containsItem', testId: 'items', itemTestId: 'items', value: '苹果' });
  const before = structuredClone(raw);
  assert.match(diagnoseBrowserScenarioShape(raw).message, /先修订工程计划/u);
  assert.deepEqual(raw, before);
});
test('duplicate order titles need independently locatable data rather than a weaker assertion', () => {
  const raw = scenario({ op: 'itemOrder', testId: 'items', itemTestId: 'item', values: ['苹果', '苹果'] });
  assert.match(diagnoseBrowserScenarioShape(raw).message, /三个不同物品删除中间项/u);
  raw.steps[0].values = ['苹果', '面包'];
  assert.equal(diagnoseBrowserScenarioShape(raw), null);
});
