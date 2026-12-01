import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedParentCardDeletion } from '../lib/planned-web-executor.mjs';

const steps = [
  { id: 'page', op: 'goto', path: '/' },
  { id: 'ready', op: 'containsItem', testId: 'task-list-todo', itemTestId: 'task-item', value: 'First' },
  { id: 'baseline', op: 'count', testId: 'task-item', value: 3 },
  { id: 'move', op: 'drag', testId: 'task-item', targetTestId: 'task-list-doing', sourceText: 'Second' },
  { id: 'refresh', op: 'goto', path: '/' },
  { id: 'delete', op: 'click', testId: 'task-delete-button', itemTestId: 'task-item', sourceText: 'First' },
  { id: 'outcome', op: 'text', testId: 'total-count', value: '2' },
].map(step => ({ ...step, session: 'owner', requirementIds: ['R1'] }));

function fixture() {
  const owner = { id: 'crud', requirementIds: ['R1'], writePaths: ['public/scripts/board.js'], acceptance: ['可删除任务，删除后看板不再显示该任务'] };
  const taskData = { tasks: [owner, { id: 'final', requirementIds: ['R1'], writePaths: ['tests/app.test.mjs'] }],
    requirements: [{ id: 'R1', text: '任务可以创建、更新和删除' }], engineeringContract: {
      routes: [{ method: 'DELETE', path: '/api/tasks/:id', requirementIds: ['R1'] }],
      views: [{ path: '/', selectors: [{ testId: 'task-item', role: 'listitem' }, { testId: 'task-delete-button', role: 'button' }, { testId: 'total-count', role: 'status' }] }],
    } };
  const parent = { steps: [{ requirementIds: ['R1'], request: { method: 'DELETE', path: '/api/tasks/${id}', assertions: [{ op: 'status', value: 200 }] } }],
    browser: { steps: structuredClone(steps) } };
  return { parent, taskData };
}

test('parent count exposes a single card delete to its unique implementation owner even when another task exercises it', () => {
  const { parent, taskData } = fixture();
  const direct = approvedParentCardDeletion(parent, taskData, 'crud');
  assert.deepEqual([direct.deleteStepId, direct.resultStepId, direct.beforeCount, direct.afterCount], ['delete', 'outcome', 3, 2]);
  assert.equal(approvedParentCardDeletion(parent, taskData, 'final'), null);
});

test('evidence for confirmation, a different data set or ambiguous ownership cannot establish direct deletion', () => {
  for (const change of [
    ({ parent }) => parent.browser.steps.splice(-1, 0, structuredClone(parent.browser.steps.at(-2))),
    ({ parent }) => { parent.browser.steps.at(-1).value = '3'; },
    ({ parent }) => { parent.browser.steps.at(-1).session = 'other'; },
    ({ parent }) => { parent.browser.steps[4].path = '/other'; },
    ({ parent }) => { parent.browser.steps[0].path = '/other'; },
    ({ parent }) => { parent.browser.steps[1].value = 'Other'; },
    ({ parent }) => { parent.browser.steps.splice(2, 0, { op: 'select', testId: 'priority-filter', session: 'owner' }); },
    ({ parent }) => { parent.steps[0].request.assertions[0].value = 404; },
    ({ taskData }) => { taskData.tasks.push({ ...taskData.tasks[0], id: 'another' }); },
    ({ taskData }) => { taskData.requirements[0].text = '删除前须确认'; },
    ({ taskData }) => { taskData.tasks[0].outputs = ['完成确认删除交互']; },
  ]) {
    const data = fixture(); change(data);
    assert.equal(approvedParentCardDeletion(data.parent, data.taskData, 'crud'), null);
  }
});
