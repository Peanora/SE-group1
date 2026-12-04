import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeBrowserScenario } from '../lib/browser-scenario-contract.mjs';
import { compileBrowserDeleteDefect } from '../lib/verification-browser-delete-repair.mjs';
import { missingApprovedBrowserDeletes } from '../lib/verification-task-scope-inference.mjs';

const CRUD = 'R-crud', THEME = 'R-theme', ORDER = 'R-order', KEEP = 'R-persist';
const ids = [CRUD, THEME, ORDER, KEEP];
const start = (id, requirementIds, path = '/') => ({ id, session: 'main', op: 'goto', path, requirementIds });
const op = (id, op, testId, requirementIds, args = {}) => ({ id, session: 'main', op, testId, requirementIds, ...args });
const membership = (id, testId, value) => op(id, 'containsItem', testId, [CRUD], { itemTestId: 'task-card', value });

function fixture() {
  const browser = { version: 1, sessions: ['main'], steps: [
    start('home', [CRUD, THEME]), op('initial-theme', 'text', 'theme-status', [THEME], { value: '浅色' }),
    membership('alpha', 'column-todo', 'Alpha'), membership('beta', 'column-todo', 'Beta'), membership('gamma', 'column-todo', 'Gamma'),
    start('reload-items', [CRUD, KEEP]), op('total-before', 'count', 'task-card', [CRUD, KEEP], { value: 3 }),
    membership('alpha-persisted', 'column-todo', 'Alpha'), op('switch-theme', 'click', 'theme-toggle-button', [THEME]),
    op('changed-theme', 'text', 'theme-status', [THEME], { value: '深色' }), start('reload-theme', [THEME, KEEP]),
    op('persisted-theme', 'text', 'theme-status', [THEME, KEEP], { value: '深色' }),
    op('edit', 'click', 'task-edit-button', [CRUD], { itemTestId: 'task-card', sourceText: 'Alpha' }),
    op('new-title', 'fill', 'task-title-input', [CRUD], { value: 'Renamed Alpha' }), op('save', 'click', 'task-save-button', [CRUD]),
    membership('rename', 'column-todo', 'Renamed Alpha'),
    op('move', 'drag', 'task-card', [CRUD], { targetTestId: 'column-done', sourceText: 'Renamed Alpha' }),
    membership('moved', 'column-done', 'Renamed Alpha'), start('reload-move', [CRUD, KEEP]), membership('persisted-move', 'column-done', 'Renamed Alpha'),
    op('search', 'fill', 'search-input', [ORDER], { value: 'a' }), op('reset-search', 'fill', 'search-input', [ORDER], { value: '' }),
    op('ascending', 'select', 'sort-select', [ORDER], { value: 'asc' }),
    op('ascending-result', 'itemOrder', 'column-todo', [ORDER], { itemTestId: 'task-card', values: ['Beta', 'Gamma'] }),
    op('descending', 'select', 'sort-select', [ORDER], { value: 'desc' }),
    op('last-order', 'itemOrder', 'column-todo', [ORDER], { itemTestId: 'task-card', values: ['Gamma', 'Beta'] }),
    op('viewport', 'fitsViewport', 'app-main', [KEEP]),
  ] };
  const selectors = Object.entries({ 'app-main': 'main', 'theme-status': 'status', 'column-todo': 'list', 'column-done': 'list',
    'task-card': 'listitem', 'theme-toggle-button': 'button', 'task-edit-button': 'button', 'task-delete-button': 'button',
    'task-title-input': 'textbox', 'task-save-button': 'button', 'search-input': 'textbox', 'sort-select': 'combobox' })
    .map(([testId, role]) => ({ testId, role }));
  const engineeringContract = { routes: [
    { method: 'PATCH', path: '/api/tasks/:parameter', requirementIds: [CRUD] },
    { method: 'DELETE', path: '/api/tasks/:parameter', requirementIds: [CRUD] },
    { method: 'PUT', path: '/api/settings', requirementIds: [THEME] },
  ], views: [{ path: '/', requirementIds: ids, selectors }] };
  const task = { dependencyExecution: true, tasks: [{ id: 'manage', writePaths: [], requirementIds: [CRUD], outputs: ['显示 task-delete-button 后删除该卡片'] }] };
  return { browser, task, engineeringContract, stepLimit: browser.steps.length + 1 };
}

test('replay keeps every original browser assertion and reserves a slot by sharing the task and theme reload', () => {
  const input = fixture();
  const original = structuredClone(input);
  const fixed = compileBrowserDeleteDefect(input);
  assert.ok(fixed);
  const result = normalizeBrowserScenario(fixed.browser, ids);
  assert.deepEqual(input, original);
  assert.equal(result.steps.length, input.stepLimit);
  const originalSteps = new Map(original.browser.steps.map(step => [step.id, step]));
  const existing = result.steps.filter(step => originalSteps.has(step.id));
  assert.equal(existing.length, originalSteps.size - 1);
  assert.ok(!existing.some(step => step.id === 'reload-theme'));
  for (const step of existing) {
    assert.deepEqual(step, step.id === 'reload-items' ? { ...originalSteps.get(step.id), requirementIds: [CRUD, KEEP, THEME] } : originalSteps.get(step.id));
  }
  const segment = result.steps.slice(5, 11).map(step => step.id);
  assert.deepEqual(segment, ['switch-theme', 'changed-theme', 'reload-items', 'total-before', 'alpha-persisted', 'persisted-theme']);
  assert.deepEqual(result.steps.slice(-2), [
    op('repair-delete-card', 'click', 'task-delete-button', [CRUD], { itemTestId: 'task-card', sourceText: 'Beta' }),
    op('repair-delete-count', 'count', 'task-card', [CRUD], { value: 2 }),
  ]);
  assert.deepEqual(fixed.corrections, [{ kind: 'browser_delete', taskId: 'manage', clickStepId: 'repair-delete-card',
    countStepId: 'repair-delete-count', priorCountStepId: 'total-before', sourceCheckStepId: 'last-order',
    keptReloadId: 'reload-items', mergedReloadId: 'reload-theme' }]);
  assert.deepEqual(missingApprovedBrowserDeletes(result, input.task, input.engineeringContract), []);
});

test('preserves all original action ordering when the two deletion steps already fit', () => {
  const input = fixture();
  input.stepLimit++;
  const fixed = compileBrowserDeleteDefect(input);
  assert.ok(fixed);
  assert.deepEqual(fixed.browser.steps.slice(0, -2), input.browser.steps);
  assert.equal(fixed.corrections[0].keptReloadId, undefined);
});

test('does not infer a deletion from ambiguous cards, altered cardinality, active filters or unsupported consent and reloads', () => {
  const variants = {
    'one confirmed DELETE owner': ({ task }) => { task.tasks[0].outputs = []; },
    'in-app confirmation has its own required checks': ({ task }) => { task.tasks[0].outputs.push('点击后需要确认删除'); },
    'both reloads land at the same approved page': ({ browser }) => { byId(browser, 'reload-theme').expectedPath = '/settings'; },
    'there is a persisted theme observation': ({ browser }) => { byId(browser, 'persisted-theme').value = '浅色'; },
    'count is backed by witnessed cards': ({ browser }) => { byId(browser, 'total-before').value = 4; },
    'actively filtered view is not treated as unfiltered': ({ browser }) => { byId(browser, 'reset-search').value = 'stale'; },
    'unknown changes invalidate cardinality': ({ browser }) => { byId(browser, 'reset-search').op = 'click'; },
    'an unwitnessed card is not selected': ({ browser }) => { byId(browser, 'last-order').values = ['Gamma', 'Unseen']; },
    'steps fit after one merged reload': input => { input.stepLimit--; },
    'one browser session owns all writes': ({ browser }) => { browser.sessions.push('other'); },
  };
  for (const [label, mutate] of Object.entries(variants)) {
    const input = fixture();
    mutate(input);
    assert.equal(compileBrowserDeleteDefect(input), null, label);
  }
});

function byId(browser, id) { return browser.steps.find(step => step.id === id); }
