import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeBrowserScenario } from '../lib/browser-scenario-contract.mjs';
import { applyBrowserVerificationPatch, decodeBrowserVerificationPatch } from '../lib/browser-verification-patch.mjs';
import { suggestBrowserSortFixturePatch } from '../lib/verification-model-repair-routing.mjs';

const step = (id, op, fields) => ({ id, op, session: 'visitor', requirementIds: ['R1'], ...fields });
const baseline = normalizeBrowserScenario({ version: 1, sessions: ['visitor'], steps: [
  step('open', 'goto', { path: '/' }),
  step('fill-title', 'fill', { testId: 'title', value: 'Old card' }),
  step('edit', 'click', { testId: 'edit', itemTestId: 'card', sourceText: 'Old card' }),
  step('sort-before', 'itemOrder', { testId: 'column', itemTestId: 'card', values: ['Old card', 'Another'] }),
  step('sort', 'select', { testId: 'order', value: 'asc' }),
  step('sort-after', 'itemOrder', { testId: 'column', itemTestId: 'card', values: ['Another', 'Old card'] }),
  step('drag', 'drag', { testId: 'card', targetTestId: 'column', sourceText: 'Old card', expect: 'stay' }),
  step('check', 'containsItem', { testId: 'column', itemTestId: 'card', value: 'Old card' }),
], limits: { timeoutMs: 46500, actionTimeoutMs: 7500 } }, ['R1']);
const originalOrder = baseline.steps.map(({ id }) => id);
const replacement = (id, changes) => ({ replacements: [{ id, changes }] });
const invalid = error => error.code === 'invalid_model_response' && typeof error.cause === 'undefined';

test('bounded browser edits preserve sessions, selectors, requirement tags and step budget', () => {
  const source = structuredClone(baseline);
  const patch = { replacements: [
    { id: 'fill-title', changes: { value: 'New card' } },
    { id: 'edit', changes: { sourceText: 'New card' } },
    { id: 'sort-before', changes: { values: ['New card', 'Another'] } },
    { id: 'sort-after', changes: { values: ['Another', 'New card'] } },
    { id: 'drag', changes: { sourceText: 'New card', expect: null } },
    { id: 'check', changes: { value: 'New card' } },
  ], order: ['open', 'fill-title', 'sort-before', 'sort', 'sort-after', 'edit', 'drag', 'check'] };
  const updated = decodeBrowserVerificationPatch(JSON.stringify(patch), baseline);
  assert.deepEqual(applyBrowserVerificationPatch(patch, source), updated);
  assert.deepEqual(source, baseline);
  assert.deepEqual(updated.steps.map(({ id }) => id), patch.order);
  assert.deepEqual(updated.sessions, baseline.sessions);
  assert.deepEqual(updated.limits, baseline.limits);
  assert.equal(updated.steps.length, baseline.steps.length);
  const protectedFields = ({ value, values, sourceText, expect, ...protectedStep }) => protectedStep;
  for (const step of updated.steps) assert.deepEqual(protectedFields(step), protectedFields(baseline.steps.find(item => item.id === step.id)));
  const drag = updated.steps.find(({ id }) => id === 'drag');
  assert.equal(drag.sourceText, 'New card');
  assert.equal(Object.hasOwn(drag, 'expect'), false);
  const stay = applyBrowserVerificationPatch(replacement('drag', { expect: 'stay' }), updated);
  assert.equal(stay.steps.find(({ id }) => id === 'drag').expect, 'stay');
});

test('exact step permutations cannot delete, duplicate, invent or run steps before navigation', () => {
  const order = ['open', 'fill-title', 'edit', 'sort-before', 'sort', 'sort-after', 'check', 'drag'];
  assert.deepEqual(applyBrowserVerificationPatch({ replacements: [], order }, baseline).steps.map(({ id }) => id), order);
  for (const malformed of [originalOrder.slice(1), [...originalOrder.slice(1), 'drag'], [...originalOrder.slice(1), 'new-step'],
    [...originalOrder.slice(1), 'open'], originalOrder]) {
    assert.throws(() => applyBrowserVerificationPatch({ replacements: [], order: malformed }, baseline), invalid);
  }
});

test('fixture edits preserve the exact cardinality and visibility checks', () => {
  const source = { ...baseline, steps: [...baseline.steps,
    step('visible', 'visible', { testId: 'column', value: true }), step('count', 'count', { testId: 'card', value: 2 }),
  ] };
  assert.throws(() => applyBrowserVerificationPatch(replacement('visible', { value: false }), source), invalid);
  assert.throws(() => applyBrowserVerificationPatch(replacement('count', { value: 1 }), source), invalid);
  const updated = applyBrowserVerificationPatch(replacement('fill-title', { value: 'New card' }), source);
  assert.deepEqual(updated.steps.slice(-2), source.steps.slice(-2));
});

test('the browser decoder rejects ambiguous JSON, hostile objects, illegal fields and no-ops', () => {
  for (const content of ['{"replacements":[],"replacements":[]}', '{"replacements":[],"replace\\u006dents":[]}',
    '{"replacements":[{"id":"drag","changes":{"expect":null,"expect":"stay"}}]}', '{"replacements":[],"__proto__":{}}',
    '```json\n{"replacements":[]}\n```', ' '.repeat(64 * 1024 + 1)]) {
    assert.throws(() => decodeBrowserVerificationPatch(content, baseline), invalid);
  }
  let accessed = false;
  const hostile = { get replacements() { accessed = true; return []; } };
  for (const patch of [hostile, Object.create({ replacements: [] }), replacement('foreign', { value: 'new' }),
    replacement('fill-title', { value: 'Old card' }), replacement('fill-title', {}), replacement('fill-title', { op: 'click' }),
    replacement('fill-title', { session: 'new' }), replacement('fill-title', { requirementIds: ['R2'] }),
    replacement('fill-title', { testId: 'unapproved' }), replacement('drag', { targetTestId: 'unapproved' }),
    replacement('sort-before', { values: ['same', 'same'] }), replacement('drag', { sourceText: null }),
    { replacements: [replacement('drag', { expect: null }).replacements[0], replacement('drag', { sourceText: 'new' }).replacements[0]] },
    { replacements: [], steps: [] }, { replacements: [], order: null }]) {
    assert.throws(() => applyBrowserVerificationPatch(patch, baseline), invalid);
  }
  assert.equal(accessed, false);
});

const target = { beforeStepId: 'drag', session: 'visitor', requirementIds: ['R1'] };
const observation = id => step(id, 'text', { testId: 'total', value: '2' });
const insert = (steps, beforeStepId = target.beforeStepId) => ({ insertions: [{ beforeStepId, steps }] });

test('targeted repair inserts observations at the exact authorized prefix without changing the original scenario', () => {
  const options = { targets: [target] };
  const anchors = baseline.steps.findIndex(({ id }) => id === target.beforeStepId);
  const original = structuredClone(baseline);
  const steps = [observation('early-total'), step('early-fit', 'fitsViewport', { testId: 'column' })];
  const patch = insert(steps);
  const result = decodeBrowserVerificationPatch(JSON.stringify(patch), baseline, options);
  assert.deepEqual(result, { ...baseline, steps: [
    ...baseline.steps.slice(0, anchors), ...steps, ...baseline.steps.slice(anchors),
  ] });
  assert.deepEqual(applyBrowserVerificationPatch(patch, baseline, options), result);
  assert.deepEqual(baseline, original);
});

test('targeted repair rejects other anchors, steps, sessions, requirements and changes to the original scenario', () => {
  const source = { ...baseline, sessions: ['visitor', 'other'], steps: [
    ...baseline.steps,
    step('other-open', 'goto', { session: 'other', requirementIds: ['R2'], path: '/' }),
  ] };
  const options = { targets: [target] };
  const check = observation('early-total');
  for (const patch of [
    insert([check], 'edit'),
    insert([check], 'foreign'),
    insert([{ ...check, session: 'other' }]),
    insert([{ ...check, requirementIds: ['R2'] }]),
    insert([{ ...check, requirementIds: ['R1', 'R2'] }]),
    insert([{ ...check, id: 'check' }]),
    insert([check, check]),
    insert([step('write', 'click', { testId: 'save' })]),
    insert([step('change-page', 'goto', { path: '/' })]),
    insert([{ ...check, path: '/' }]),
    { insertions: [insert([check]).insertions[0], insert([observation('another')]).insertions[0]] },
    { ...insert([check]), replacements: [] },
    { ...insert([check]), order: originalOrder },
    { insertions: [] },
    insert([]),
    replacement('fill-title', { value: 'Replacement' }),
  ]) assert.throws(() => applyBrowserVerificationPatch(patch, source, options), invalid);
  assert.throws(() => applyBrowserVerificationPatch(insert([check]), source), invalid);
  assert.throws(() => applyBrowserVerificationPatch(insert([check]), source, { targets: [{ ...target, session: 'other' }] }), invalid);
  assert.throws(() => applyBrowserVerificationPatch(insert([check], 'open'), source, { targets: [{ ...target, beforeStepId: 'open' }] }), invalid);
  const duplicateField = '{"insertions":[{"beforeStepId":"drag","beforeStepId":"edit","steps":[]}]}';
  assert.throws(() => decodeBrowserVerificationPatch(duplicateField, source, options), invalid);
});

test('targeted repair keeps the observation budget and the native full scenario step limit', () => {
  const options = { targets: [target] };
  const eight = Array.from({ length: 8 }, (_, index) => observation(`extra-${index}`));
  assert.equal(applyBrowserVerificationPatch(insert(eight), baseline, options).steps.length, baseline.steps.length + 8);
  assert.throws(() => applyBrowserVerificationPatch(insert([...eight, observation('ninth')]), baseline, options), invalid);
  const full = { ...baseline, steps: [
    ...baseline.steps,
    ...Array.from({ length: 60 - baseline.steps.length }, (_, index) => observation(`original-${index}`)),
  ] };
  assert.throws(() => applyBrowserVerificationPatch(insert([observation('native-limit')]), full, options), invalid);
});

test('sort fixture guidance preserves three synthetic cards and moves the sole past due date', () => {
  const seed = { steps: [
    step('open', 'goto', { path: '/' }),
    step('third-title', 'fill', { testId: 'title', value: 'Third' }), step('third-date', 'fill', { testId: 'due-date', value: '2031-02-20' }), step('third-save', 'click', { testId: 'save' }),
    step('early-title', 'fill', { testId: 'title', value: 'Older' }), step('early-date', 'fill', { testId: 'due-date', value: '2021-01-01' }), step('early-save', 'click', { testId: 'save' }),
    step('move-third', 'drag', { testId: 'card', targetTestId: 'doing', sourceText: 'Third' }),
    step('late-title', 'fill', { testId: 'title', value: 'Newer' }), step('late-date', 'fill', { testId: 'due-date', value: '2031-03-01' }), step('late-save', 'click', { testId: 'save' }),
    step('before', 'itemOrder', { testId: 'todo', itemTestId: 'card', values: ['Newer', 'Older'] }),
    step('sort', 'click', { testId: 'sort' }),
    step('after', 'itemOrder', { testId: 'todo', itemTestId: 'card', values: ['Older', 'Newer'] }),
  ] };
  const patch = suggestBrowserSortFixturePatch(seed, '2026-12-01');
  assert.deepEqual(patch.replacements, [
    { id: 'third-date', changes: { value: '2021-01-01' } },
    { id: 'early-date', changes: { value: '2031-03-02' } },
    { id: 'before', changes: { values: ['Older', 'Newer'] } },
    { id: 'after', changes: { values: ['Newer', 'Older'] } },
  ]);
  assert.equal(suggestBrowserSortFixturePatch(seed, '2032-01-01'), null);
});
