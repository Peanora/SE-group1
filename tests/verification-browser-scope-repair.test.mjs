import test from 'node:test';
import assert from 'node:assert/strict';
import { compileBrowserScopeDefect } from '../lib/verification-browser-scope-repair.mjs';
import { inspectVerificationProposal } from '../lib/verification-contract.mjs';
import { missingApprovedBrowserDeletes, planVerificationTaskScopes } from '../lib/verification-task-scope-inference.mjs';

const binding = { projectId: 'board', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
const stats = 'R-004', move = 'R-002';
const earlier = (id, title, dependsOn, path) => ({ id, title, dependsOn, requirementIds: [stats], writePaths: [path] });
const observe = (id, requirementIds, op, details) => ({ id, session: 'owner', requirementIds, op, ...details });
const request = (id, path, requirementId) => ({ id, type: 'request', dependsOn: [], requirementIds: [requirementId],
  request: { id: `${id}-request`, method: 'GET', path, assertions: [
    { id: `${id}-status`, op: 'status', value: 200 },
    { id: `${id}-value`, op: 'jsonEquals', path: '$.total', value: 0 },
  ] } });

function fixture() {
  const tasks = [
    earlier('TASK-01', '任务创建及基本统计', [], 'public/index.html'),
    earlier('TASK-02', '编辑操作与统计', ['TASK-01'], 'public/editor.js'),
    { id: 'TASK-03', title: '拖拽与状态切换', dependsOn: ['TASK-02'], requirementIds: [move, stats], writePaths: ['public/board.js'] },
  ];
  const engineeringContract = {
    routes: [{ method: 'GET', path: '/api/tasks/stats', requirementIds: [stats] },
      { method: 'GET', path: '/api/tasks/state', requirementIds: [move] }],
    views: [{ path: '/', requirementIds: [move, stats], selectors: [
      { testId: 'stats-total', role: 'status' }, { testId: 'stats-completion-rate', role: 'status' },
      { testId: 'task-card', role: 'listitem' }, { testId: 'column-in-progress', role: 'list' },
      { testId: 'column-done', role: 'list' },
    ] }],
  };
  const proposal = { version: 1, id: 'board', name: 'Task board', sessions: [],
    steps: [request('stats', '/api/tasks/stats', stats), request('state', '/api/tasks/state', move)],
    browser: { version: 1, sessions: ['owner'], steps: [
      observe('s1', [stats], 'goto', { path: '/' }),
      observe('s2', [stats], 'text', { testId: 'stats-total', value: '总数：3' }),
      observe('s42', [move], 'drag', { testId: 'task-card', targetTestId: 'column-in-progress', sourceText: 'Alpha' }),
      observe('s43', [move], 'containsItem', { testId: 'column-in-progress', itemTestId: 'task-card', value: 'Alpha' }),
      observe('s46', [move, stats], 'drag', { testId: 'task-card', targetTestId: 'column-done', sourceText: 'Alpha' }),
      observe('s47', [move, stats], 'containsItem', { testId: 'column-done', itemTestId: 'task-card', value: 'Alpha' }),
      observe('s48', [stats], 'text', { testId: 'stats-completion-rate', value: '完成率：33%' }),
    ] } };
  return { proposal, options: { requirements: [move, stats], tasks, dragRequirements: [move], engineeringContract } };
}

test('repair removes only the misplaced statistics labels on the actual drag and membership steps', () => {
  const { proposal, options } = fixture();
  const original = structuredClone(proposal);
  const scoped = planVerificationTaskScopes({ ...options, proposal });
  assert.deepEqual(scoped.missing, ['TASK-01', 'TASK-02'].map(taskId => ({ taskId, requirementId: stats, modality: 'browser' })));
  assert.deepEqual(scoped.blockedPrefixes.map(({ checkId, stepId, ownerTaskId }) => ({ checkId, stepId, ownerTaskId })),
    Array.from({ length: 2 }, () => ({ checkId: 's47', stepId: 's42', ownerTaskId: 'TASK-03' })));
  const result = compileBrowserScopeDefect({ proposal, options, scoped });
  assert.ok(result, 'the concrete incorrect scope promotion has a deterministic repair');
  assert.deepEqual(result.corrections, [{ kind: 'browser_drag_coverage', requirementId: stats, primaryRequirementId: move,
    ownerTaskId: 'TASK-03', dragStepId: 's46', membershipStepId: 's47', observationStepId: 's48' }]);
  assert.deepEqual(proposal, original);
  assert.deepEqual(result.proposal, { ...original, browser: { ...original.browser, steps: original.browser.steps.map(step =>
    ['s46', 's47'].includes(step.id) ? { ...step, requirementIds: [move] } : step) } });
  assert.deepEqual(result.scoped.missing, []);
  for (const scope of result.scoped.taskScopes.slice(0, 2)) assert.deepEqual(scope.browserStepIds, ['s2']);
  const approvedShape = inspectVerificationProposal({
    ...options, binding, proposal: { ...result.proposal, taskScopes: result.scoped.taskScopes },
  });
  assert.deepEqual(approvedShape.taskScopes, result.scoped.taskScopes);
  assert.deepEqual(approvedShape.browser.steps.map(({ requirementIds: _ids, ...step }) => step),
    proposal.browser.steps.map(({ requirementIds: _ids, ...step }) => step));
});

test('unproved cross-requirement edits are left to the ordinary repair path', () => {
  const cases = [
    ['no independent result after the movement', ({ proposal }) => proposal.browser.steps.pop()],
    ['the after result follows another state-changing action', ({ proposal }) => proposal.browser.steps.splice(-1, 0,
      observe('next-change', [stats], 'click', { testId: 'stats-total' }))],
    ['the separate result is not an engineering-approved result selector', ({ options }) => {
      options.engineeringContract.views[0].selectors[1].role = 'textbox';
    }],
    ['the secondary tag itself is an approved drag obligation', ({ options }) => options.dragRequirements.push(stats)],
    ['there is no early independent observation to preserve', ({ proposal }) => proposal.browser.steps.splice(1, 1)],
    ['a valid approved scope is never rewritten', ({ proposal }) => { proposal.taskScopes = []; }],
  ];
  for (const [label, change] of cases) {
    const input = fixture();
    change(input);
    const scoped = planVerificationTaskScopes({ ...input.options, proposal: input.proposal });
    assert.equal(compileBrowserScopeDefect({ ...input, scoped }), null, label);
  }
});

test('a retained statistics result cannot stand in for deletion specified by an approved task', () => {
  const { proposal: { browser }, options: { tasks, engineeringContract } } = fixture();
  tasks[1].outputs = ['点击 task-delete-button 删除卡片，删除后任务消失'];
  engineeringContract.routes.push({ method: 'DELETE', path: '/api/tasks/:parameter', requirementIds: [stats], response: '删除后返回 deleted' });
  engineeringContract.views[0].selectors.push({ testId: 'task-delete-button', role: 'button' });
  const task = { dependencyExecution: true, tasks };
  const missing = () => missingApprovedBrowserDeletes(browser, task, engineeringContract);
  assert.deepEqual(missing(), [{ page: '/', testId: 'task-delete-button', itemTestId: 'task-card', method: 'DELETE',
    path: '/api/tasks/:parameter', ownerTaskId: 'TASK-02', requirementIds: [stats] }]);
  const deletion = { testId: 'task-delete-button', itemTestId: 'task-card', sourceText: 'Alpha' };
  browser.steps.push(observe('wrong-tag', [move], 'click', deletion));
  browser.steps.push({ ...observe('wrong-session', [stats], 'click', deletion), session: 'other' });
  assert.equal(missing().length, 1);
  browser.steps.push(observe('delete-alpha', [stats], 'click', deletion));
  assert.deepEqual(missing(), []);
});
