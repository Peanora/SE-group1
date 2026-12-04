import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedParentCardDeletion } from '../lib/planned-browser-delete-contract.mjs';
import { createProjectCodeModel } from '../lib/project-code-model.mjs';

function fixture() {
  const itemTestId = 'task-card';
  const step = (id, op, details) => ({ id, op, session: 'owner', requirementIds: ['R1'], ...details });
  const item = (id, value) => step(id, 'containsItem', { testId: 'column-todo', itemTestId, value });
  const count = (id, value) => step(id, 'count', { testId: itemTestId, value });
  const fill = (id, value) => step(id, 'fill', { testId: 'search-input', value });
  const select = (id, testId, value) => step(id, 'select', { testId, value });
  const order = (id, values) => step(id, 'itemOrder', { testId: 'column-todo', itemTestId, values });
  const parent = {
    steps: [{ requirementIds: ['R1'], request: { method: 'DELETE', path: '/api/tasks/${taskId}', assertions: [{ op: 'status', value: 200 }] } }],
    browser: { version: 1, sessions: ['owner'], steps: [
      step('home', 'goto', { path: '/' }), item('card-a', 'Alpha'), item('card-b', 'Beta'), item('card-c', 'Gamma'),
      count('unfiltered-total', 3), fill('search', 'Beta'), count('filtered-total', 1), fill('clear-search', ''),
      select('filter', 'priority-filter-select', 'low'), item('filter-card', 'Beta'), select('clear-filter', 'priority-filter-select', ''),
      select('asc', 'sort-select', 'deadline_asc'), order('asc-order', ['Beta', 'Alpha']),
      select('desc', 'sort-select', 'deadline_desc'), order('desc-order', ['Alpha', 'Beta']),
      step('layout', 'fitsViewport', { testId: 'app-main' }),
      step('delete-tail', 'click', { testId: 'task-delete-button', itemTestId, sourceText: 'Beta' }), count('count-tail', 2),
    ] },
  };
  const task = (id, writePaths, dependsOn, taskOutputs = []) => ({ id, requirementIds: ['R1'], writePaths, dependsOn, outputs: taskOutputs });
  const taskData = {
    tasks: [task('root', ['public/js/app.js'], []),
      task('crud', ['public/js/app.js', 'public/index.html'], ['root'], ['任务卡片提供 task-delete-button，删除后任务消失']),
      task('middle', ['public/js/other.js'], ['crud']), task('shared-writer', ['public/js/app.js'], ['middle']),
      task('style-only', ['public/style.css'], ['crud']), task('unrelated-writer', ['public/js/app.js'], ['root'])],
    requirements: [{ id: 'R1', text: '任务支持创建、编辑与删除' }],
    engineeringContract: {
      routes: [{ method: 'DELETE', path: '/api/tasks/:parameter', requirementIds: ['R1'] }],
      views: [{ path: '/', requirementIds: ['R1'], selectors: [
        { testId: itemTestId, role: 'listitem' }, { testId: 'task-delete-button', role: 'button' },
        { testId: 'column-todo', role: 'list' }, { testId: 'search-input', role: 'textbox' },
        { testId: 'priority-filter-select', role: 'combobox' }, { testId: 'sort-select', role: 'combobox' },
      ] }],
    },
  };
  return { parent, taskData };
}

test('approved tail count forwards the exact one-click result to the owner and shared downstream writer', () => {
  const { parent, taskData } = fixture();
  const before = structuredClone(parent);
  const owner = approvedParentCardDeletion(parent, taskData, 'crud');
  assert.deepEqual([owner.ownerTaskId, owner.responsibility, owner.deleteStepId, owner.resultStepId,
    owner.beforeStepId, owner.beforeCount, owner.afterCount], ['crud', 'implement', 'delete-tail', 'count-tail', 'unfiltered-total', 3, 2]);
  const shared = approvedParentCardDeletion(parent, taskData, 'shared-writer');
  assert.equal(shared.responsibility, 'preserve');
  assert.equal(shared.deleteStepId, owner.deleteStepId);
  for (const id of ['root', 'middle', 'style-only', 'unrelated-writer']) assert.equal(approvedParentCardDeletion(parent, taskData, id), null);
  assert.deepEqual(parent, before);
});

test('a missing reset, mismatched card, conflicting confirmation or ambiguous owner blocks the forwarded interaction', () => {
  const changes = [
    ({ parent }) => { parent.browser.steps.find(step => step.id === 'clear-filter').value = 'low'; },
    ({ parent }) => { parent.browser.steps.at(-2).sourceText = 'Unknown'; },
    ({ parent }) => { parent.browser.steps.at(-1).value = 3; },
    ({ parent }) => { parent.browser.steps.splice(-1, 0, structuredClone(parent.browser.steps.at(-2))); },
    ({ taskData }) => { taskData.requirements[0].text = '删除前必须先确认'; },
    ({ taskData }) => { taskData.tasks[1].outputs.push('允许取消确认删除'); },
    ({ taskData }) => { taskData.tasks[2].outputs.push('对 task-delete-button 实现删除'); },
  ];
  for (const change of changes) {
    const input = fixture(); change(input);
    assert.equal(approvedParentCardDeletion(input.parent, input.taskData, 'crud'), null);
  }
});

test('coding messages distinguish implementing the once-clicked DELETE from preserving it in a shared file', async () => {
  const { parent, taskData } = fixture();
  const files = [{ path: 'public/js/app.js', content: 'export const app = 1;\n' }];
  const prompts = [];
  const model = createProjectCodeModel({ config: { baseUrl: 'https://model.invalid/v1', model: 'fixture', apiKey: 'fixture-key' },
    fetchImpl: async (_url, options) => {
      prompts.push(JSON.parse(options.body).messages[0].content);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ files }) } }] });
    } });
  for (const id of ['crud', 'shared-writer']) {
    const activeTask = taskData.tasks.find(task => task.id === id);
    const remove = approvedParentCardDeletion(parent, taskData, id);
    await model({ task: JSON.stringify({ ...taskData, activeTask, writablePaths: activeTask.writePaths,
      executionScope: { kind: 'task' }, browserCardActions: { remove } }), files });
  }
  assert.match(prompts[0], /该次点击应立即发出一次实际 DELETE/u);
  assert.match(prompts[1], /共享页面文件已有上游任务负责的删除交互。保留 task-delete-button 点击一次即发出一次实际 DELETE/u);
});
