import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJSON, createVerificationControl, inspectVerificationProposal, compileManifest, compileTaskManifest, assertCompiledManifest, assertTaskCompiledManifest, isTaskCompiledManifest, compiledManifestDefinition } from '../lib/verification-contract.mjs';
import { browserScenarioChecks } from '../lib/browser-scenario-contract.mjs';
import { browserEngineeringIssues, browserOrderRepairEvidence, browserTaskScopePrefixIssues, browserTaskTargets, httpTaskScopeClosureIssues, missingHttpTaskChecks, planVerificationTaskScopes } from '../lib/verification-task-scope-inference.mjs';
import { createVerificationModel, verificationModelPolicy } from '../lib/verification-model.mjs';
import { createVerificationPlanningService } from '../lib/verification-planning-service.mjs';
import { contentRevision, planningRevision } from '../lib/planning-review.mjs';
import { validateEngineeringPlan } from '../lib/engineering-plan.mjs';
import { engineeringTasks } from '../lib/engineering-planner.mjs';

// All fixtures describe observations only. No software or real model is executed.
const binding = { projectId: 'project', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
const digest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');
const tasks = () => ['A', 'B', 'C'].map((id, index) => ({ id, title: `Task ${id}`, description: `Observable ${id}`, requirementIds: [`R${index + 1}`], dependsOn: id === 'B' ? ['A'] : [], writePaths: [`src/${id.toLowerCase()}.mjs`], inputs: ['Approved interfaces'], outputs: ['Observable behavior'], acceptance: [`Verify R${index + 1}`] }));
const http = (id, requirementId, dependsOn = [], extra = {}) => ({ id, type: 'request', dependsOn, requirementIds: [requirementId], request: { id: `${id}_request`, method: 'GET', path: `/${id}`, assertions: [{ id: `${id}_ok`, op: 'status', value: 200 }], ...extra } });
test('full HTTP examples require the GET route, successful result, matching requirement and a unique implementing task', async () => {
  const { approvedHttpReadbacks } = await import('../lib/planned-web-executor.mjs');
  const [other, owner, docs] = tasks();
  docs.requirementIds = [...owner.requirementIds];
  docs.writePaths = ['README.md'];
  const route = { method: 'GET', path: '/api/stats', requirementIds: ['R2'] };
  const graph = { dependencyExecution: true, tasks: [other, owner, docs], engineeringContract: { routes: [route] } };
  const fields = [{ path: '$.rate', value: 1 / 3 }, { path: '$.label', value: '1' }, { path: '$.ready', value: false }, { path: '$.error', value: null }];
  const step = http('read', 'R2', [], { path: route.path, assertions: [{ op: 'status', value: 200 },
    ...fields.map(field => ({ op: 'jsonEquals', ...field })), { op: 'jsonEquals', path: '$.key', value: '${createdId}' }] });
  const examples = (tasksGraph, active, read = step, scoped = []) => approvedHttpReadbacks(tasksGraph, active, { steps: scoped }, { steps: [read] });
  assert.deepEqual(examples(graph, owner)[0].fields, fields.map(field => ({ ...field, type: field.value === null ? 'null' : typeof field.value })));
  for (const active of [other, docs]) assert.deepEqual(examples(graph, active), []);
  assert.deepEqual(examples(graph, owner, step, [step]), []);
  for (const changed of [{ ...step, requirementIds: ['R1'] }, { ...step, request: { ...step.request, method: 'PATCH' } },
    { ...step, request: { ...step.request, path: '/api/other' } },
    { ...step, request: { ...step.request, assertions: [{ op: 'status', value: 403 }, ...step.request.assertions.slice(1)] } }]) {
    assert.deepEqual(examples(graph, owner, changed), []);
  }
  const second = { ...other, requirementIds: owner.requirementIds };
  assert.deepEqual(examples({ ...graph, tasks: [second, owner] }, owner), []);
  second.outputs = ['GET /api/stats'];
  assert.deepEqual(examples({ ...graph, tasks: [second, owner] }, owner), []);
  assert.equal(examples({ ...graph, tasks: [second, owner] }, second).length, 1);
  const dynamic = { ...graph, engineeringContract: { routes: [{ ...route, path: '/api/stats/:id' }] } };
  const byId = { ...step, request: { ...step.request, path: '/api/stats/${itemId}?detail=1' } };
  assert.equal(examples(dynamic, owner, byId)[0].path, byId.request.path);
  dynamic.engineeringContract.routes.push({ ...route, path: '/api/stats/:other' });
  assert.deepEqual(examples(dynamic, owner, byId), []);
});

function proposal() {
  return { version: 1, id: 'task-scopes', name: 'Approved task observations', sessions: [], steps: [
    http('a', 'R1', [], { captures: [{ name: 'itemId', path: '$.id' }] }), http('c', 'R3'),
    { id: 'restart', type: 'restart', dependsOn: ['a'], requirementIds: ['R1'] },
    http('b', 'R2', ['restart'], { path: '/items/${itemId}', assertions: [{ id: 'b_ok', op: 'status', value: 200 }, { id: 'b_id', op: 'jsonEquals', path: '$.id', value: { $var: 'itemId' } }] }),
  ], browser: { version: 1, sessions: ['u', 'v'], steps: [
    { id: 'u_goto', session: 'u', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'v_goto', session: 'v', requirementIds: ['R3'], op: 'goto', path: '/other' },
    { id: 'u_fill', session: 'u', requirementIds: ['R1'], op: 'fill', testId: 'title', value: 'original input' },
    { id: 'u_a', session: 'u', requirementIds: ['R1'], op: 'visible', testId: 'a', value: true },
    { id: 'v_c', session: 'v', requirementIds: ['R3'], op: 'text', testId: 'c', value: 'C exact' },
    { id: 'u_click', session: 'u', requirementIds: ['R2'], op: 'click', testId: 'save' },
    { id: 'u_b', session: 'u', requirementIds: ['R2'], op: 'text', testId: 'b', value: 'B exact' },
  ] }, taskScopes: [
    { taskId: 'A', httpStepIds: ['a'], browserStepIds: ['u_a'] },
    { taskId: 'B', httpStepIds: ['b'], browserStepIds: ['u_b'] },
    { taskId: 'C', httpStepIds: ['c'], browserStepIds: ['v_c'] },
  ] };
}
const input = (raw = proposal(), currentTasks = tasks()) => ({ proposal: raw, requirements: ['R1', 'R2', 'R3'], binding, tasks: currentTasks });
function approved({ begin = true, raw = proposal() } = {}) {
  const control = createVerificationControl(), value = input(raw), approval = control.approve(value), manifest = compileManifest({ ...value, approval });
  if (begin) control.beginCoding(approval);
  return { control, approval, manifest, tasks: value.tasks };
}
const compile = (f, taskId = 'B', currentTasks = f.tasks) => compileTaskManifest({ manifest: f.manifest, taskId, tasks: currentTasks });
const invalid = error => error?.code === 'invalid_contract';

test('legacy definitions stay whole-project definitions and require no task context', () => {
  const raw = proposal(); delete raw.taskScopes;
  const base = { proposal: raw, requirements: ['R1', 'R2', 'R3'], binding };
  const before = inspectVerificationProposal(base), supplied = inspectVerificationProposal({ ...base, tasks: [] });
  assert.deepEqual(before, supplied); assert.equal(Object.hasOwn(before, 'taskSetHash'), false);
  const f = approved({ raw }); assert.equal(isTaskCompiledManifest(f.manifest), false); assert.equal(Object.hasOwn(f.manifest, 'executionScope'), false);
  assert.throws(() => compile(f), invalid);
});

test('staged scope inference selects direct assertions and preserves parent steps and dependency closure', () => {
  const raw = proposal(), expected = raw.taskScopes;
  delete raw.taskScopes;
  raw.steps.push(http('a_again', 'R1', ['a']));
  raw.browser.steps.push({ ...raw.browser.steps.find(step => step.id === 'u_a'), id: 'u_a_again', value: false });
  const original = structuredClone(raw);
  const inferred = planVerificationTaskScopes(input(raw));
  assert.deepEqual(inferred, { taskScopes: expected, missing: [] });
  assert.deepEqual(raw, original);

  const f = approved({ raw: { ...raw, taskScopes: inferred.taskScopes } }), child = compile(f);
  assert.deepEqual(child.steps.map(step => step.id), ['a', 'restart', 'b']);
  assert.deepEqual(child.browser.steps.map(step => step.id), ['u_goto', 'u_fill', 'u_a', 'u_click', 'u_b']);
  assert.ok(f.manifest.steps.some(step => step.id === 'a_again'));
  assert.ok(f.manifest.browser.steps.some(step => step.id === 'u_a_again' && step.value === false));
});

function calculatorScopeFixture() {
  const shared = { requirementIds: ['R-001'], session: 'visitor' };
  const app = { id: 'calculator-core', writePaths: ['src/app.mjs', 'public/app.js', 'public/index.html', 'public/style.css'],
    dependsOn: [], requirementIds: ['R-001'], outputs: ['POST /api/calc'] };
  const integration = { id: 'integration', writePaths: ['README.md', 'tests/calc.test.mjs'], dependsOn: ['calculator-core'], requirementIds: ['R-001'] };
  const engineeringContract = {
    routes: [{ method: 'POST', path: '/api/calc', requirementIds: ['R-001'], response: '200' }],
    views: [{ path: '/', requirementIds: ['R-001'], selectors: [
      { testId: 'calc-form', role: 'form' }, { testId: 'left-input', role: 'textbox' }, { testId: 'right-input', role: 'textbox' },
      { testId: 'operator-select', role: 'combobox' }, { testId: 'compute-button', role: 'button' }, { testId: 'result-display', role: 'status' },
    ] }],
  };
  const calcHttp = (id, op, right, responseStatus) => http(id, 'R-001', [], { method: 'POST', path: '/api/calc', body: { left: 2.5, right, op },
    assertions: [{ id: `${id}_status`, op: 'status', value: responseStatus },
      ...(responseStatus === 200 ? [{ id: `${id}_value`, op: 'jsonEquals', path: '$.result', value: 10 }] : [])] });
  const raw = { version: 1, id: 'calculator', name: 'Approved calculator checks', sessions: [],
    steps: [calcHttp('calc-multiply', '*', 4, 200), calcHttp('calc-divide-by-zero', '/', 0, 400)],
    browser: { version: 1, sessions: ['visitor'], steps: [
      { ...shared, id: 'visit', op: 'goto', path: '/' },
      { ...shared, id: 'ui-form-visible', op: 'visible', testId: 'calc-form', value: true },
      { ...shared, id: 'enter-left', op: 'fill', testId: 'left-input', value: '2.5' },
      { ...shared, id: 'enter-right', op: 'fill', testId: 'right-input', value: '4' },
      { ...shared, id: 'select-multiply', op: 'select', testId: 'operator-select', value: '*' },
      { ...shared, id: 'calculate', op: 'click', testId: 'compute-button' },
      { ...shared, id: 'ui-multiply-result', op: 'text', testId: 'result-display', value: '10' },
      { ...shared, id: 'enter-zero', op: 'fill', testId: 'right-input', value: '0' },
      { ...shared, id: 'select-divide', op: 'select', testId: 'operator-select', value: '/' },
      { ...shared, id: 'calculate-zero', op: 'click', testId: 'compute-button' },
      { ...shared, id: 'ui-division-error', op: 'text', testId: 'result-display', value: '除数不能为零' },
    ] } };
  return { app, integration, engineeringContract, raw };
}

test('a declared form can prove its layout without accepting an individual input as a layout container', () => {
  const { app, integration, engineeringContract, raw } = calculatorScopeFixture();
  const layout = { id: 'form-fits', session: 'visitor', requirementIds: ['R-001'], op: 'fitsViewport', testId: 'calc-form' };
  raw.browser.steps.push(layout);
  const requirements = [{ id: 'R-001', title: '计算器界面' }];
  assert.deepEqual(browserEngineeringIssues(raw.browser, engineeringContract, requirements, [app, integration]), []);
  const scope = planVerificationTaskScopes({ proposal: raw, requirements: ['R-001'], tasks: [app, integration], engineeringContract, viewportRequirements: [] });
  assert.ok(scope.taskScopes[0].browserStepIds.includes('form-fits'));
  assert.ok(scope.taskScopes[1].browserStepIds.includes('form-fits'));
  layout.testId = 'left-input';
  assert.equal(browserEngineeringIssues(raw.browser, engineeringContract, requirements, [app, integration])[0].stepId, 'form-fits');
});

test('the sole calculator producer verifies approved results before releasing a readme/test integration task', () => {
  const { app, integration, engineeringContract, raw } = calculatorScopeFixture();
  const shared = { session: 'visitor' };
  const before = structuredClone(raw);
  const input = { requirements: ['R-001'], tasks: [app, integration], engineeringContract, binding };
  const inferred = planVerificationTaskScopes({ ...input, proposal: raw });
  assert.deepEqual(inferred, { taskScopes: [
    { taskId: 'calculator-core', httpStepIds: ['calc-multiply', 'calc-divide-by-zero'], browserStepIds: ['ui-form-visible', 'ui-multiply-result', 'ui-division-error'] },
    { taskId: 'integration', httpStepIds: ['calc-multiply'], browserStepIds: ['ui-form-visible'] },
  ], missing: [] });
  assert.deepEqual(raw, before);
  const control = createVerificationControl(), approvedInput = { ...input, proposal: { ...raw, taskScopes: inferred.taskScopes } };
  const approval = control.approve(approvedInput), manifest = compileManifest({ ...approvedInput, approval });
  control.beginCoding(approval);
  const child = compileTaskManifest({ manifest, taskId: app.id, tasks: input.tasks });
  assert.deepEqual(child.browser.steps.map(step => step.id), raw.browser.steps.map(step => step.id));
  assert.deepEqual(child.steps.map(step => step.id), raw.steps.map(step => step.id));

  const statistics = { id: 'statistics', writePaths: ['src/statistics.mjs'], dependsOn: [app.id], requirementIds: ['R-002'], outputs: ['GET /api/summary'] };
  const multiModule = structuredClone(raw), approvedEngineering = structuredClone(engineeringContract);
  multiModule.steps.push(http('summary', 'R-002', [], { path: '/api/summary' }));
  multiModule.browser.steps.push({ ...shared, requirementIds: ['R-002'], id: 'ui-summary', op: 'visible', testId: 'summary', value: true });
  approvedEngineering.routes.push({ method: 'GET', path: '/api/summary', requirementIds: ['R-002'], response: '200' });
  approvedEngineering.views[0].requirementIds.push('R-002');
  approvedEngineering.views[0].selectors.push({ testId: 'summary', role: 'status' });
  const graphScopes = planVerificationTaskScopes({ proposal: multiModule, tasks: [app, statistics, { ...integration, dependsOn: [statistics.id] }],
    requirements: ['R-001', 'R-002'], engineeringContract: approvedEngineering }).taskScopes;
  assert.deepEqual(graphScopes[0].httpStepIds, ['calc-multiply']);
  assert.ok(!graphScopes[0].browserStepIds.includes('ui-summary'));
  assert.deepEqual(graphScopes[1].httpStepIds, ['summary']);
  assert.deepEqual(graphScopes[1].browserStepIds, ['ui-summary']);
});

test('the last serial writer of a shared frontend proves browser results before docs-only integration', () => {
  const { app, integration, engineeringContract, raw } = calculatorScopeFixture();
  const validation = { id: 'input-validation', writePaths: ['public/app.js', 'tests/calc.test.mjs'], dependsOn: [app.id],
    requirementIds: ['R-001'], outputs: ['Displays the approved calculation error in result-display'] };
  const docs = { ...integration, writePaths: ['docs/acceptance.md'], dependsOn: [app.id, validation.id] };
  const tasks = [app, validation, docs];
  const minimum = tasks.map(({ id }) => ({ taskId: id, httpStepIds: ['calc-multiply'], browserStepIds: ['ui-form-visible'] }));
  const proposal = { ...raw, taskScopes: minimum };
  const savedProposal = structuredClone(proposal);
  const settings = { proposal, requirements: ['R-001'], tasks, engineeringContract, binding };
  const control = createVerificationControl();
  const approval = control.approve(settings);
  const frozen = compileManifest({ ...settings, approval });

  const inferred = planVerificationTaskScopes(settings);
  assert.deepEqual(inferred, { taskScopes: [minimum[0], { ...minimum[1],
    browserStepIds: ['ui-form-visible', 'ui-multiply-result', 'ui-division-error'] }, minimum[2]], missing: [] });
  assert.deepEqual(proposal, savedProposal);
  assert.deepEqual(compileManifest({ ...settings, approval }), frozen);

  const next = { ...settings, proposal: { ...proposal, taskScopes: inferred.taskScopes } };
  const nextApproval = control.approve(next), nextManifest = compileManifest({ ...next, approval: nextApproval });
  control.beginCoding(nextApproval);
  const child = compileTaskManifest({ manifest: nextManifest, taskId: validation.id, tasks });
  assert.deepEqual(child.browser.steps, raw.browser.steps);
  assert.deepEqual(child.steps.map(step => step.id), minimum[1].httpStepIds);

  const styleOnly = { ...validation, writePaths: ['public/style.css'], outputs: ['Adjusts label spacing'] };
  assert.deepEqual(planVerificationTaskScopes({ ...settings, tasks: [app, styleOnly, docs] }), { taskScopes: minimum, missing: [] });
});

test('staged scope inference reports missing modalities per task without synthesizing fallback steps', () => {
  const raw = proposal();
  delete raw.taskScopes;
  raw.steps.find(step => step.id === 'a').request.assertions = [];
  raw.browser.steps = raw.browser.steps.filter(step => !['u_a', 'u_b'].includes(step.id));
  const original = structuredClone(raw);
  assert.deepEqual(planVerificationTaskScopes(input(raw)), {
    taskScopes: null,
    missing: [
      { taskId: 'A', requirementId: 'R1', modality: 'http' },
      { taskId: 'A', requirementId: 'R1', modality: 'browser' },
      { taskId: 'B', requirementId: 'R2', modality: 'browser' },
    ],
  });
  assert.deepEqual(raw, original);
});

test('mixed board requirement uses initial columns for foundation and real cross-column proof for its owner', () => {
  const requirements = ['R1', 'R2'];
  const currentTasks = [
    { id: 'base', title: '看板基础', acceptance: ['浏览器访问 / 可见三状态列与创建表单'], requirementIds: ['R1'],
      dependsOn: [], writePaths: ['public/index.html'] },
    { id: 'move', title: '拖拽切换', acceptance: ['拖拽任务到其他状态列', '同列拖放保持任务归属'], requirementIds: ['R1', 'R2'],
      dependsOn: ['base'], writePaths: ['public/drag.js'] },
  ];
  const action = (id, op, requirementIds, options) => ({ id, session: 'board', op, requirementIds, ...options });
  const raw = { version: 1, id: 'split-board', name: 'Approved board actions', sessions: [], steps: [
    http('board', 'R1'), http('boundary', 'R2'),
  ], browser: { version: 1, sessions: ['board'], steps: [
    action('open', 'goto', ['R1'], { path: '/' }),
    action('columns', 'visible', ['R1'], { testId: 'column-todo', value: true }),
    action('drop', 'drag', ['R1'], { testId: 'task-item', targetTestId: 'column-doing', sourceText: 'Alpha' }),
    action('moved', 'containsItem', ['R1'], { testId: 'column-doing', itemTestId: 'task-item', value: 'Alpha' }),
    action('same_column', 'drag', ['R2'], { testId: 'task-item', targetTestId: 'column-doing', sourceText: 'Alpha', expect: 'stay' }),
    action('stayed', 'containsItem', ['R2'], { testId: 'column-doing', itemTestId: 'task-item', value: 'Alpha' }),
  ] } };
  const options = { proposal: raw, tasks: currentTasks, requirements, binding };
  const { taskScopes, missing } = planVerificationTaskScopes({ ...options, dragRequirements: ['R1'] });
  assert.deepEqual(missing, []);
  assert.deepEqual(taskScopes.map(scope => scope.browserStepIds), [['columns'], ['moved', 'stayed']]);
  assert.deepEqual(inspectVerificationProposal({ ...options, proposal: { ...raw, taskScopes } }).taskScopes, taskScopes);

  const claimsLaterOperation = [{ ...taskScopes[0], browserStepIds: ['moved'] }, taskScopes[1]];
  assert.ok(browserTaskScopePrefixIssues({ ...options, browser: raw.browser, taskScopes: claimsLaterOperation })
    .some(issue => issue.taskId === 'base' && issue.ownerTaskId === 'move' && issue.stepId === 'drop'));
  const actionUsesOnlyInitialColumn = [taskScopes[0], { ...taskScopes[1], browserStepIds: ['columns', 'stayed'] }];
  assert.throws(() => inspectVerificationProposal({ ...options, proposal: { ...raw, taskScopes: actionUsesOnlyInitialColumn } }),
    /拖拽后状态的结果断言/u);
});

test('a direct statistics result and its shared drag evidence both reach the frozen task scope', () => {
  const currentTasks = [
    { id: 'board', title: '看板布局', acceptance: ['展示三个状态列'], requirementIds: ['R1'], dependsOn: [], writePaths: ['public/index.html'] },
    { id: 'move', title: '拖拽切换', requirementIds: ['R1'], dependsOn: ['board'], writePaths: ['public/drag.js'] },
    { id: 'stats', title: '指标面板', requirementIds: ['R2'], dependsOn: ['move'], writePaths: ['public/stats.js'] },
  ];
  const action = (id, op, requirementIds, options) => ({ id, session: 'board', op, requirementIds, ...options });
  const raw = { version: 1, id: 'shared-proof', name: 'Board and stats', sessions: [], steps: [
    http('board', 'R1'), http('summary', 'R2'),
  ], browser: { version: 1, sessions: ['board'], steps: [
    action('open', 'goto', ['R1'], { path: '/' }),
    action('columns', 'visible', ['R1'], { testId: 'column-todo', value: true }),
    action('drop-one', 'drag', ['R1'], { testId: 'task-item', targetTestId: 'column-doing', sourceText: 'Alpha' }),
    action('moved-one', 'containsItem', ['R1'], { testId: 'column-doing', itemTestId: 'task-item', value: 'Alpha' }),
    action('total', 'text', ['R2'], { testId: 'total', value: '2' }),
    action('drop-two', 'drag', ['R1', 'R2'], { testId: 'task-item', targetTestId: 'column-done', sourceText: 'Beta' }),
    action('moved-two', 'containsItem', ['R1', 'R2'], { testId: 'column-done', itemTestId: 'task-item', value: 'Beta' }),
  ] } };
  const requirements = ['R1', 'R2'], options = { proposal: raw, tasks: currentTasks, requirements, binding };
  const { taskScopes } = planVerificationTaskScopes({ ...options, dragRequirements: ['R1'] });
  assert.deepEqual(taskScopes.map(scope => scope.browserStepIds), [['columns'], ['moved-one'], ['total', 'moved-two']]);
  assert.deepEqual(inspectVerificationProposal({ ...options, proposal: { ...raw, taskScopes } }).taskScopes, taskScopes);
});

test('a three-status board ordering check uses a single declared column', () => {
  const { browser } = proposal();
  browser.sessions = ['u'];
  browser.steps = [browser.steps[0], { id: 'whole-board-order', op: 'itemOrder', session: 'u', requirementIds: ['R1'],
    testId: 'task-board', itemTestId: 'task-item', values: ['Alpha', 'Beta'] }];
  const contract = { views: [{ path: '/', requirementIds: ['R1'], selectors: [
    { testId: 'task-board', role: 'main' }, { testId: 'board-region', role: 'region' },
    { testId: 'search-results', role: 'region' }, { testId: 'task-item', role: 'listitem' },
    ...['todo', 'in_progress', 'done'].map(status => ({ testId: `column-${status}`, role: 'region' })),
  ] }] };
  for (const testId of ['task-board', 'board-region']) {
    browser.steps[1].testId = testId;
    assert.match(browserEngineeringIssues(browser, contract, [])[0].message, /同一已声明状态列/u);
  }
  for (const testId of ['column-todo', 'search-results']) {
    browser.steps[1].testId = testId;
    assert.deepEqual(browserEngineeringIssues(browser, contract, []), []);
  }
});

test('ordering repair feedback preserves the known good pair and distinguishes missing sides', () => {
  const context = { requirements: [{ id: 'R1', text: '按截止日期排序' }],
    engineeringContract: { views: [{ path: '/', requirementIds: ['R1'] }] } };
  const list = { op: 'itemOrder', session: 'u', requirementIds: ['R1'], testId: 'column-todo', itemTestId: 'task-item' };
  const before = { ...list, id: 'before', values: ['Beta', 'Alpha'] };
  const after = { ...list, id: 'after', values: ['Alpha', 'Beta'] };
  const sort = { id: 'toggle', op: 'click', session: 'u', requirementIds: ['R1'], testId: 'sort' };
  assert.match(browserOrderRepairEvidence({ steps: [] }, context)[0], /没有任何 itemOrder/u);
  assert.match(browserOrderRepairEvidence({ steps: [after] }, context)[0], /只有 after 的一次 itemOrder/u);
  assert.match(browserOrderRepairEvidence({ steps: [before, sort, after] }, context)[0], /保留这组结果/);
});

test('staged browser scopes exclude same-page prefixes that use a later task', () => {
  const raw = proposal(), taskScopes = structuredClone(raw.taskScopes);
  delete raw.taskScopes;
  const check = raw.browser.steps.findIndex(step => step.id === 'u_a');
  const later = { id: 'u_later_search', session: 'u', requirementIds: ['R2'], op: 'fill', testId: 'search', value: 'sample' };
  raw.browser.steps.splice(check, 0, later);
  const diagnose = () => browserTaskScopePrefixIssues({ browser: raw.browser, taskScopes, tasks: tasks(), requirements: ['R1', 'R2', 'R3'] });
  assert.deepEqual(diagnose(), [{ taskId: 'A', checkId: 'u_a', stepId: later.id, requirementIds: ['R2'] }]);
  assert.deepEqual(planVerificationTaskScopes(input(raw)), {
    taskScopes: null,
    missing: [{ taskId: 'A', requirementId: 'R1', modality: 'browser' }],
    blockedPrefixes: [{ taskId: 'A', requirementId: 'R1', checkId: 'u_a', stepId: later.id, requirementIds: ['R2'] }],
  });
  later.requirementIds.unshift('R1');
  assert.deepEqual(diagnose(), []);
  assert.deepEqual(planVerificationTaskScopes(input(raw)).taskScopes, taskScopes);
  later.requirementIds.shift();
  raw.browser.sessions.push('foundation');
  raw.browser.steps.push(
    { id: 'foundation_home', session: 'foundation', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'foundation_result', session: 'foundation', requirementIds: ['R1'], op: 'visible', testId: 'a', value: true },
  );
  assert.deepEqual(planVerificationTaskScopes(input(raw)).taskScopes[0].browserStepIds, ['foundation_result']);
});

test('same-page scoped edit and delete require the uniquely declared member route owner despite shared requirements', () => {
  const raw = proposal(), current = tasks();
  current[1].requirementIds.unshift('R1');
  current[1].outputs = ['src/b.mjs implements PUT /api/tasks/:recordId and DELETE /api/tasks/:recordId'];
  const member = '/api/tasks/:parameter';
  const engineeringContract = structuredClone(stagedEngineering);
  engineeringContract.routes.push(...['PUT', 'DELETE'].map(method => ({ method, path: member, requirementIds: ['R1'] })));
  engineeringContract.views[0].selectors.push({ testId: 'task-card', role: 'listitem' },
    { testId: 'task-edit-button', role: 'button' }, { testId: 'task-delete-button', role: 'button' });
  raw.steps.push(...['PUT', 'DELETE'].map(method => http(`member_${method.toLowerCase()}`, 'R1', [], { method, path: '/api/tasks/12' })));
  const command = verb => ({ id: `u_${verb}`, session: 'u', requirementIds: ['R1'], op: 'click',
    testId: `task-${verb}-button`, itemTestId: 'task-card', sourceText: 'Alpha' });
  const edit = command('edit'), remove = command('delete'), at = raw.browser.steps.findIndex(step => step.id === 'u_a');
  raw.browser.steps.splice(at, 0, edit, remove);
  raw.taskScopes[1].browserStepIds.unshift('u_a');
  const setup = { ...input(raw, current), engineeringContract };
  const diagnose = () => browserTaskScopePrefixIssues({ ...setup, browser: raw.browser, taskScopes: raw.taskScopes });
  const blocked = { taskId: 'A', checkId: 'u_a', stepId: 'u_edit', method: 'PUT', path: member, ownerTaskId: 'B', requirementIds: ['R1'] };
  assert.deepEqual(diagnose(), [blocked]);
  assert.deepEqual(planVerificationTaskScopes(setup).blockedPrefixes, [{ ...blocked, requirementId: 'R1' }]);
  const targets = browserTaskTargets({ dependencyExecution: true, tasks: current }, engineeringContract);
  assert.deepEqual(targets[0].unavailableScopedActions.map(action => [action.testId, action.ownerTaskId]), [['task-edit-button', 'B'], ['task-delete-button', 'B']]);
  assert.equal(targets[1].unavailableScopedActions, undefined);

  current[1].outputs = ['PUT /api/tasks/:recordId、DELETE /api/tasks/:recordId接口'];
  current[0].outputs = ['PUT /api/tasks/:recordId只核对成功状态'];
  assert.deepEqual(diagnose(), [blocked]);
  current[0].outputs = ['src/a.mjs implements PUT /api/tasks/:recordId'];
  assert.deepEqual(diagnose(), [{ ...blocked, stepId: 'u_delete', method: 'DELETE' }]);
  current[0].outputs = ['Observable behavior'];
  edit.itemTestId = 'custom-item';
  assert.deepEqual(diagnose(), [{ ...blocked, stepId: 'u_delete', method: 'DELETE' }]);
  edit.itemTestId = 'task-card';

  raw.browser.steps.splice(at, 0, { ...raw.browser.steps[0], id: 'u_reload' },
    { id: 'u_persisted', session: 'u', requirementIds: ['R1'], op: 'visible', testId: 'a', value: true });
  raw.taskScopes[0].browserStepIds = ['u_persisted'];
  assert.deepEqual(diagnose(), []);
  const inferred = planVerificationTaskScopes(setup);
  assert.deepEqual(inferred.missing, []);
  assert.deepEqual(inferred.taskScopes[0].browserStepIds, ['u_persisted']);
  assert.ok(raw.browser.steps.some(step => step.id === 'u_edit') && raw.browser.steps.some(step => step.id === 'u_delete'));
});

test('same-page result selectors cannot enter an earlier task through a shared requirement tag', () => {
  const raw = proposal(), current = tasks();
  current[1].requirementIds.unshift('R1');
  current[1].writePaths.push('public/js/metrics.js');
  const engineeringContract = structuredClone(stagedEngineering);
  const view = engineeringContract.views[0];
  const route = { method: 'GET', path: '/api/metrics', requirementIds: ['R1', 'R2'] };
  engineeringContract.routes.push(route);
  view.selectors.push({ testId: 'metrics-panel', role: 'region' }, { testId: 'metrics-total', role: 'status' },
    { testId: 'metrics-list', role: 'list' }, { testId: 'metrics-help', role: 'button' });
  const result = { id: 'u_metrics', session: 'u', requirementIds: ['R1', 'R2'], op: 'text', testId: 'metrics-total', value: '0' };
  const at = raw.browser.steps.findIndex(step => step.id === 'u_a');
  raw.browser.steps.splice(at, 0, result);
  const setup = { ...input(raw, current), engineeringContract };
  const diagnose = () => browserTaskScopePrefixIssues({ ...setup, browser: raw.browser, taskScopes: raw.taskScopes });
  const blocked = { taskId: 'A', checkId: 'u_a', stepId: result.id, requirementIds: ['R1', 'R2'], ownerTaskId: 'B', resultTestId: 'metrics-total' };
  assert.deepEqual(diagnose(), [blocked]);
  assert.deepEqual(planVerificationTaskScopes(setup).blockedPrefixes, [{ ...blocked, checkId: result.id, requirementId: 'R1' }]);
  const targets = () => browserTaskTargets({ dependencyExecution: true, tasks: current }, engineeringContract);
  assert.deepEqual(targets()[0].unavailableResultSelectors?.map(item => [item.testId, item.ownerTaskId]),
    [['metrics-panel', 'B'], ['metrics-total', 'B'], ['metrics-list', 'B']]);
  assert.equal(targets()[1].unavailableResultSelectors, undefined);
  for (const testId of ['metrics-panel', 'metrics-list']) {
    result.testId = testId;
    assert.deepEqual(diagnose(), [{ ...blocked, resultTestId: testId }]);
  }
  result.testId = 'metrics-help';
  assert.deepEqual(diagnose(), []);
  result.testId = 'metrics-total';

  current[0].requirementIds.push('R2');
  assert.deepEqual(diagnose(), []);
  current[0].requirementIds.pop();
  current[2].writePaths.push('public/vendor/metrics.js');
  assert.deepEqual(diagnose(), []);
  current[2].writePaths.pop();
  route.path = '/api/misc';
  assert.deepEqual(diagnose(), []);
  route.path = '/api/metrics';

  raw.browser.steps.splice(at, 2, raw.browser.steps[at + 1], result);
  assert.deepEqual(diagnose(), []);
  assert.deepEqual(planVerificationTaskScopes(setup).missing, []);
  assert.ok(raw.browser.steps.includes(result));
});

test('an ancestor proves its exact browser results before a successor consumes them in a prefix', () => {
  const raw = proposal();
  const result = { id: 'u_a_completion', session: 'u', requirementIds: ['R1'], op: 'text', testId: 'a', value: '25' };
  const next = raw.browser.steps.findIndex(step => step.id === 'u_click');
  raw.browser.steps.splice(next, 0, result);
  const snapshot = structuredClone(raw);
  const old = approved({ raw });
  const infer = () => planVerificationTaskScopes({ ...input(raw), engineeringContract: stagedEngineering });
  const inferred = infer();
  assert.deepEqual(inferred.missing, []);
  assert.deepEqual(inferred.taskScopes[0].browserStepIds, ['u_a', result.id]);
  assert.deepEqual(inferred.taskScopes[1].browserStepIds, ['u_b']);
  assert.deepEqual(raw, snapshot);
  assert.equal(compile(old, 'A').browser.steps.some(step => step.id === result.id), false, 'an existing approval keeps its recorded scope');
  const fresh = approved({ raw: { ...raw, taskScopes: inferred.taskScopes } });
  assert.equal(compile(fresh, 'A').browser.steps.find(step => step.id === result.id).value, '25');
  assert.equal(compile(fresh, 'B').browser.steps.find(step => step.id === result.id).value, '25');

  raw.browser.steps.splice(next, 2, raw.browser.steps[next + 1], result);
  const blocked = infer();
  assert.equal(blocked.taskScopes, null);
  assert.deepEqual(blocked.blockedPrefixes, [{ taskId: 'A', requirementId: 'R1', checkId: result.id, stepId: 'u_click', requirementIds: ['R2'] }]);
});

test('staged single-user browser checks preserve shared data across fresh browser contexts', () => {
  const roles = [{ id: 'OWNER', text: '个人用户（单一使用者），无多用户或登录体系。' }];
  const engineeringContract = { roleDefinitions: roles, views: [{
    path: '/', requirementIds: ['R1'], selectors: [{ testId: 'task-item', role: 'listitem' }, { testId: 'remove', role: 'button' }],
  }] };
  const browser = { version: 1, sessions: ['owner', 'operator'], steps: [
    { id: 'owner_home', session: 'owner', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'after_save', session: 'owner', requirementIds: ['R1'], op: 'count', testId: 'task-item', value: 1 },
    { id: 'operation_home', session: 'operator', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'expect_empty', session: 'operator', requirementIds: ['R1'], op: 'count', testId: 'task-item', value: 0 },
  ] };
  const [issue] = browserEngineeringIssues(browser, engineeringContract);
  assert.equal(issue.stepId, 'expect_empty');
  assert.match(issue.message, /共享应用数据.*after_save.*不能直接断言为零/u);
  assert.deepEqual(browserEngineeringIssues(browser, { ...engineeringContract, roleDefinitions: [{ id: 'OWNER', text: '单用户必须登录，用户数据根据会话隔离。' }] }), []);
  browser.steps.splice(2, 0, { id: 'clean', session: 'owner', requirementIds: ['R1'], op: 'click', testId: 'remove' });
  assert.deepEqual(browserEngineeringIssues(browser, engineeringContract), []);
});

test('task browser scopes carry actual shared creation witnesses into dependent session prefixes', () => {
  const raw = proposal(), current = tasks();
  current[2].dependsOn = ['A'];
  const engineeringContract = structuredClone(stagedEngineering);
  engineeringContract.roleDefinitions = [{ id: 'OWNER', text: '单一使用者；材料未定义多用户、登录与权限隔离。' }];
  engineeringContract.views[0].requirementIds.push('R3');
  engineeringContract.views[0].selectors.push({ testId: 'task-title-input', role: 'textbox' }, { testId: 'task-save-button', role: 'button' },
    { testId: 'task-card', role: 'listitem' }, { testId: 'column-todo', role: 'list' });
  raw.browser.steps.find(step => step.id === 'v_goto').path = '/';
  const ownerAction = (id, op, fields) => ({ id, op, session: 'u', requirementIds: ['R1'], ...fields });
  const index = raw.browser.steps.findIndex(step => step.id === 'v_c');
  const seed = (id, label) => [ownerAction(`${id}_title`, 'fill', { testId: 'task-title-input', value: label }),
    ownerAction(`${id}_save`, 'click', { testId: 'task-save-button' }),
    ownerAction(`${id}_seen`, 'containsItem', { testId: 'column-todo', itemTestId: 'task-card', value: label })];
  raw.browser.steps.splice(index, 1, ...seed('one', 'Alpha'), ...seed('two', 'Beta'),
    { id: 'v_c', session: 'v', requirementIds: ['R3'], op: 'itemOrder', testId: 'column-todo', itemTestId: 'task-card', values: ['Alpha', 'Beta'] });
  const setup = { ...input(raw, current), engineeringContract };
  const diagnose = taskScopes => browserTaskScopePrefixIssues({ ...setup, browser: raw.browser, taskScopes });
  assert.deepEqual(diagnose(raw.taskScopes).map(issue => issue.sourceStepId), ['one_seen', 'two_seen']);
  const inferred = planVerificationTaskScopes(setup);
  assert.deepEqual(inferred.taskScopes[2].browserStepIds, ['one_seen', 'two_seen', 'v_c']);
  assert.deepEqual(diagnose(inferred.taskScopes), []);
  const control = createVerificationControl(), options = input({ ...raw, taskScopes: inferred.taskScopes }, current);
  const approval = control.approve(options), manifest = compileManifest({ ...options, approval }); control.beginCoding(approval);
  const child = compileTaskManifest({ manifest, taskId: 'C', tasks: current });
  assert.deepEqual(child.browser.steps.filter(step => ['one_seen', 'two_seen', 'v_c'].includes(step.id)).map(step => step.id),
    ['one_seen', 'two_seen', 'v_c']);

  const multiUser = { ...engineeringContract, roleDefinitions: [{ id: 'OWNER', text: '单用户必须登录，用户数据按会话隔离。' }] };
  assert.deepEqual(planVerificationTaskScopes({ ...setup, engineeringContract: multiUser }).taskScopes[2].browserStepIds, ['v_c']);
});

test('staged column results can prove membership of precise card labels without freezing whole text', () => {
  const engineeringContract = { views: [{
    path: '/', requirementIds: ['R1'], selectors: [
      { testId: 'task-title-input', role: 'textbox' }, { testId: 'task-submit', role: 'button' },
      { testId: 'status-column-todo', role: 'region' }, { testId: 'task-item', role: 'listitem' },
    ],
  }] };
  const shared = { session: 'u', requirementIds: ['R1'] };
  const browser = { version: 1, sessions: ['u'], steps: [
    { ...shared, id: 'open', op: 'goto', path: '/' },
    { ...shared, id: 'title', op: 'fill', testId: 'task-title-input', value: '编写说明' },
    { ...shared, id: 'submit', op: 'click', testId: 'task-submit' },
    { ...shared, id: 'result', op: 'text', testId: 'status-column-todo', value: '编写说明' },
  ] };
  assert.match(browserEngineeringIssues(browser, engineeringContract)[0].message, /整列.*containsItem/u);
  browser.steps[3].op = 'containsItem';
  browser.steps[3].itemTestId = 'task-item';
  assert.deepEqual(browserEngineeringIssues(browser, engineeringContract), []);
  browser.steps[3].itemTestId = 'undeclared-card';
  assert.match(browserEngineeringIssues(browser, engineeringContract)[0].message, /undeclared-card/u);
});

test('staged scoped click requires one approved nested control and same-page item roles', () => {
  const engineeringContract = { views: [{ path: '/', requirementIds: ['R1'], selectors: [
    { testId: 'task-card', role: 'listitem' }, { testId: 'edit', role: 'button' }, { testId: 'bad-scope', role: 'list' },
    { testId: 'bad-control', role: 'region' },
  ] }] };
  const step = { id: 'edit-item', session: 'u', requirementIds: ['R1'], op: 'click', testId: 'edit', itemTestId: 'task-card', sourceText: 'Alpha' };
  const issues = fields => browserEngineeringIssues({ steps: [{ ...step, id: 'open', op: 'goto', path: '/' }, { ...step, ...fields }] }, engineeringContract);
  assert.deepEqual(issues({}), []);
  assert.match(issues({ itemTestId: 'absent' })[0].message, /当前页面.*absent/u);
  assert.match(issues({ itemTestId: 'bad-scope' })[0].message, /listitem\/row\/article/u);
  assert.match(issues({ testId: 'bad-control' })[0].message, /button\/link/u);
});

test('staged board detects sort and filter expectations that restore an already confirmed drag without action', () => {
  const engineeringContract = { views: [{ path: '/', requirementIds: ['R1'], selectors: [
    { testId: 'column-todo', role: 'list' }, { testId: 'column-doing', role: 'list' }, { testId: 'task-card', role: 'listitem' },
    { testId: 'sort-direction', role: 'combobox' }, { testId: 'priority-filter', role: 'combobox' }, { testId: 'reset', role: 'button' },
  ] }] };
  const action = (id, op, fields) => ({ id, op, session: 'owner', requirementIds: ['R1'], ...fields });
  const membership = (id, testId, value) => action(id, 'containsItem', { testId, itemTestId: 'task-card', value });
  const themeIndependent = [action('open', 'goto', { path: '/' }), membership('before', 'column-todo', 'Alpha'),
    action('move', 'drag', { testId: 'task-card', targetTestId: 'column-doing', sourceText: 'Alpha' }),
    membership('just_moved', 'column-doing', 'Alpha'), action('reload', 'goto', { path: '/' }),
    membership('persisted', 'column-doing', 'Alpha'), membership('stayed', 'column-todo', 'Beta')];
  const sort = action('sort', 'select', { testId: 'sort-direction', value: 'asc' });
  const order = action('wrong_order', 'itemOrder', { testId: 'column-todo', itemTestId: 'task-card', values: ['Alpha', 'Beta'] });
  const filter = action('filter', 'select', { testId: 'priority-filter', value: 'high' });
  const count = action('wrong_count', 'count', { testId: 'column-todo', value: 0 });
  const issues = steps => browserEngineeringIssues({ steps }, engineeringContract);
  const conflicts = issues([...themeIndependent, sort, order, filter, membership('wrong_column', 'column-todo', 'Alpha'), count]);
  assert.deepEqual(conflicts.map(issue => issue.stepId), ['wrong_order', 'wrong_column', 'wrong_count']);
  assert.match(conflicts[0].message, /move.*persisted.*wrong_order.*column-todo/u);
  assert.match(conflicts[2].message, /wrong_column.*选择器匹配数量/u);

  const moveBack = action('move_back', 'drag', { testId: 'task-card', targetTestId: 'column-todo', sourceText: 'Alpha' });
  assert.deepEqual(issues([...themeIndependent, moveBack, sort, order]), []);
  assert.deepEqual(issues([...themeIndependent, action('reset', 'click', { testId: 'reset' }), sort, order]), []);
  assert.deepEqual(issues([...themeIndependent.slice(0, -2), sort, order]), []);
  assert.deepEqual(issues([...themeIndependent, filter, count]), []);
});

test('confirmed same-board creation and reload detect definite overdue undercounts only', () => {
  const requirements = [{ id: 'R4', text: '统计面板显示逾期任务数量，即已过截止日期且尚未完成的任务数。' }];
  const engineeringContract = { views: [{ path: '/', requirementIds: ['R4'], selectors: [
    { testId: 'column-todo', role: 'list' }, { testId: 'column-done', role: 'list' }, { testId: 'task-card', role: 'listitem' },
    { testId: 'task-title-input', role: 'textbox' }, { testId: 'task-description-input', role: 'textbox' },
    { testId: 'task-due-input', role: 'textbox' }, { testId: 'task-priority-select', role: 'combobox' },
    { testId: 'task-save-button', role: 'button' }, { testId: 'task-edit-button', role: 'button' },
    { testId: 'stats-total', role: 'status' }, { testId: 'stats-overdue', role: 'status' },
    { testId: 'priority-filter', role: 'combobox' },
  ] }] };
  const step = (id, op, fields) => ({ id, op, session: 'owner', requirementIds: ['R4'], ...fields });
  const go = id => step(id, 'goto', { path: '/' });
  const total = (id, value) => step(id, 'text', { testId: 'stats-total', value });
  const member = (id, label, status = 'todo') => step(id, 'containsItem', { testId: `column-${status}`, itemTestId: 'task-card', value: label });
  const save = (label, date, count, status) => [
    step(`${label}_title`, 'fill', { testId: 'task-title-input', value: label }),
    step(`${label}_description`, 'fill', { testId: 'task-description-input', value: 'description' }),
    step(`${label}_priority`, 'select', { testId: 'task-priority-select', value: 'high' }),
    step(`${label}_date`, 'fill', { testId: 'task-due-input', value: date }),
    step(`${label}_save`, 'click', { testId: 'task-save-button' }),
    member(`${label}_found`, label, status), total(`${label}_total`, count),
  ];
  const issue = (steps, contract = engineeringContract, clauses = requirements) => browserEngineeringIssues({ steps }, contract, clauses);
  const prefix = [go('open'), total('empty', '0'), ...save('old_one', '2001-01-01', '1'), ...save('future', '2099-01-01', '2')];
  const form = [...prefix, ...save('old_two', '2002-01-01', '3')];
  const assertion = step('under_count', 'text', { testId: 'stats-overdue', value: '1' });
  const confirmed = [...form, go('reload'), member('persisted', 'old_one'), total('persisted_total', '3')];
  const found = issue([...confirmed, assertion]);
  assert.deepEqual(found.map(item => item.stepId), ['under_count']);
  assert.match(found[0].message, /old_one_found.*old_two_found.*至少有 2 项/u);
  assert.deepEqual(issue([...confirmed, { ...assertion, value: '2' }]), []);
  assert.deepEqual(issue([...form, go('reload'), total('unconfirmed_total', '3'), assertion]), []);
  assert.deepEqual(issue([...prefix, ...save('completed', '2002-01-01', '3', 'done'), assertion]), []);
  assert.deepEqual(issue([...prefix, ...save('bad_date', '2002-02-30', '3'), assertion]), []);
  assert.deepEqual(issue([...prefix, ...save('near_today', new Date().toISOString().slice(0, 10), '3'), assertion]), []);
  for (const interruption of [step('edit', 'click', { testId: 'task-edit-button' }), step('filter', 'select', { testId: 'priority-filter', value: 'low' }),
    { ...go('other_session'), session: 'other' }]) {
    assert.deepEqual(issue([...confirmed, interruption, assertion]), []);
  }
  const wrongRole = structuredClone(engineeringContract);
  wrongRole.views[0].selectors.find(item => item.testId === 'stats-overdue').role = 'button';
  assert.deepEqual(issue([...confirmed, assertion], wrongRole), []);
  assert.deepEqual(issue([...confirmed, assertion], engineeringContract, [{ id: 'R4', text: '统计任务总数。' }]), []);
  assert.deepEqual(issue([...confirmed, assertion], engineeringContract, [...requirements, { id: 'R5', text: '测试采用固定时钟。' }]), []);
});

test('due-date order uses confirmed edited dates and skips unresolved board mutations', () => {
  const requirements = [{ id: 'sort', text: '可按照截止日期对任务进行排序，展示顺序符合所选方向。' },
    { id: 'board', text: '保存后的任务信息在刷新后保持。标题为空时保存被阻止。允许切换主题。' }];
  const engineeringContract = { views: [{ path: '/', requirementIds: ['board', 'sort'], selectors: [
    { testId: 'column-todo', role: 'list' }, { testId: 'task-card', role: 'listitem' },
    { testId: 'task-title-input', role: 'textbox' }, { testId: 'task-due-input', role: 'textbox' },
    { testId: 'task-save-button', role: 'button' }, { testId: 'task-edit-button', role: 'button' },
    { testId: 'stats-total', role: 'status' }, { testId: 'sort-direction', role: 'combobox' },
    { testId: 'theme-toggle', role: 'button' }, { testId: 'priority-filter', role: 'combobox' }, { testId: 'reset', role: 'button' },
  ] }] };
  const step = (id, op, fields, req = 'board') => ({ id, op, session: 'owner', requirementIds: [req], ...fields });
  const begin = id => step(id, 'goto', { path: '/' });
  const field = (id, testId, value) => step(id, 'fill', { testId, value });
  const member = (id, value) => step(id, 'containsItem', { testId: 'column-todo', itemTestId: 'task-card', value });
  const save = id => step(id, 'click', { testId: 'task-save-button' });
  const put = (id, title, date) => [field(`${id}-title`, 'task-title-input', title), field(`${id}-date`, 'task-due-input', date), save(`${id}-save`), member(`${id}-proof`, title)];
  const total = id => step(id, 'text', { testId: 'stats-total', value: '2' });
  const sort = value => step(`choose-${value}`, 'select', { testId: 'sort-direction', value }, 'sort');
  const order = (id, values) => step(id, 'itemOrder', { testId: 'column-todo', itemTestId: 'task-card', values }, 'sort');
  const prefix = [begin('open'), ...put('a', 'A', '2021-01-01'), ...put('c', 'C', '2031-01-03'), total('total'), begin('reload'),
    step('edit-a', 'click', { testId: 'task-edit-button', itemTestId: 'task-card', sourceText: 'A' }), ...put('rename', 'A revised', '2031-02-01')];
  const retained = [...prefix, field('empty', 'task-title-input', '   '), save('blocked'), total('unchanged'),
    step('theme', 'click', { testId: 'theme-toggle' }), begin('reopen')];
  const wrong = [sort('desc'), order('wrong-desc', ['C', 'A revised']), sort('asc'), order('wrong-asc', ['A revised', 'C'])];
  const issues = (steps, clauses = requirements) => browserEngineeringIssues({ steps }, engineeringContract, clauses);
  const detected = issues([...retained, ...wrong]);
  assert.deepEqual(detected.map(issue => issue.stepId), ['wrong-desc', 'wrong-asc']);
  assert.match(detected[0].message, /2031-01-03（c-date）.*2031-02-01（rename-date）/u);
  const ordered = [sort('desc'), order('right-desc', ['A revised', 'C']), sort('asc'), order('right-asc', ['C', 'A revised'])];
  assert.deepEqual(issues([...retained, ...ordered]), []);
  assert.deepEqual(issues([...prefix.slice(0, -1), ...wrong]), []);
  assert.deepEqual(issues([...retained, ...wrong], [requirements[1]]), []);
  const filter = step('filter', 'select', { testId: 'priority-filter', value: 'high' });
  assert.deepEqual(issues([...retained, filter, ...wrong]), []);
  assert.deepEqual(issues([...retained, step('unknown', 'click', { testId: 'reset' }), ...wrong]), []);
  assert.deepEqual(issues([...retained, { ...begin('other'), session: 'different' }, ...wrong]), []);
});

test('named board needs an observable keyword result and both steps of approved deletion', () => {
  const requirements = [{ id: 'R1', text: '任务删除' }, { id: 'R2', text: '关键词搜索\n仅显示匹配关键词的任务。' }];
  const current = tasks();
  current[0].outputs = ['src/a.mjs implements DELETE /api/tasks/:id', '实现带确认删除交互'];
  const engineeringContract = { routes: [{ path: '/api/tasks/:parameter', method: 'DELETE', requirementIds: ['R1'] }],
    views: [{ path: '/', requirementIds: ['R1', 'R2'], selectors: [
      { testId: 'board-root', role: 'main' }, { testId: 'task-card', role: 'listitem' },
      ...['todo', 'doing', 'done'].map(status => ({ testId: `column-${status}`, role: 'list' })),
      { testId: 'task-delete-button', role: 'button' }, { testId: 'search-input', role: 'textbox' }, { testId: 'priority-filter', role: 'combobox' },
    ] }] };
  const step = (id, op, fields, req = 'R1') => ({ id, op, session: 'owner', requirementIds: [req], ...fields });
  const count = (id, value, req) => step(id, 'count', { testId: 'task-card', value }, req);
  const member = (id, value, req) => step(id, 'containsItem', { testId: 'column-todo', itemTestId: 'task-card', value }, req);
  const prefix = [step('open', 'goto', { path: '/' }), count('before-search', 3, 'R2')];
  const query = [step('search', 'fill', { testId: 'search-input', value: 'Alpha' }, 'R2'), member('match', 'Alpha', 'R2'), count('only-match', 1, 'R2')];
  const clear = [step('clear', 'fill', { testId: 'search-input', value: '' }, 'R2'), count('before-delete', 3)];
  const click = id => step(id, 'click', { testId: 'task-delete-button', itemTestId: 'task-card', sourceText: 'Beta' });
  const removal = [click('request-delete'), member('retained', 'Beta'), click('confirm-delete'), count('deleted', 2)];
  const issues = steps => browserEngineeringIssues({ steps }, engineeringContract, requirements, current);
  assert.deepEqual(issues([...prefix, ...query, ...clear, ...removal]), []);
  assert.match(issues([...prefix, step('priority', 'select', { testId: 'priority-filter', value: 'high' }, 'R2'),
    ...query.slice(1), ...clear, ...removal])[0].message, /实际关键词搜索/u);
  assert.match(issues([...prefix, ...query.slice(0, 2), ...clear, ...removal])[0].message, /实际关键词搜索/u);
  assert.match(issues([...prefix, ...query, ...clear, removal[0]])[0].message, /实际删除确认/u);
  assert.match(issues([...prefix, ...query, ...clear, removal[0], ...removal.slice(2)])[0].message, /卡片仍在/u);
  assert.match(issues([...prefix, ...query, ...clear, ...removal.slice(0, -1), count('not-deleted', 3)])[0].message, /实际删除确认/u);
});

test('staged scope inference can select a confirmed concurrent HTTP assertion group', () => {
  const raw = proposal();
  delete raw.taskScopes;
  raw.sessions = ['owner', 'operator'];
  const index = raw.steps.findIndex(step => step.id === 'c'), request = raw.steps[index].request;
  raw.steps[index] = { id: 'parallel-c', type: 'concurrent', dependsOn: [], requirementIds: ['R3'], expectedStatuses: [200, 200],
    requests: [{ ...request, session: 'owner' }, { ...request, id: 'other_request', session: 'operator', assertions: [{ id: 'other_status', op: 'status', value: 200 }] }] };
  const staged = inspectVerificationProposal(input(raw));
  const inferred = planVerificationTaskScopes(input(staged));
  assert.deepEqual(inferred.missing, []);
  assert.deepEqual(inferred.taskScopes[2], { taskId: 'C', httpStepIds: ['parallel-c'], browserStepIds: ['v_c'] });
});

test('staged HTTP task proof excludes assertions reaching a later page through dependencies', () => {
  const raw = proposal(), current = tasks();
  delete raw.taskScopes;
  current[0].writePaths.push('public/index.html');
  current[1].writePaths.push('public/editor.html');
  raw.steps.unshift(http('editor', 'R2', [], { path: '/editor' }));
  raw.steps.find(step => step.id === 'a').dependsOn.push('editor');
  const setup = { steps: raw.steps, tasks: current, requirements: ['R1', 'R2', 'R3'] };
  assert.deepEqual(missingHttpTaskChecks(setup), [{ taskId: 'A', requirementId: 'R1', checkId: 'a', stepId: 'editor',
    requirementIds: ['R2'], unavailableFiles: ['public/editor.html'] }]);
  assert.deepEqual(planVerificationTaskScopes(input(raw, current)).missing, [
    { taskId: 'A', requirementId: 'R1', modality: 'http' },
  ]);
  raw.steps.push(http('early', 'R1', [], { path: '/' }));
  assert.deepEqual(missingHttpTaskChecks(setup), []);
  assert.deepEqual(planVerificationTaskScopes(input(raw, current)).taskScopes[0].httpStepIds, ['early']);
});

test('staged HTTP checks cannot depend on requests with requirements only in unrelated tasks', () => {
  const raw = proposal();
  raw.steps.unshift(raw.steps.splice(1, 1)[0]);
  raw.steps.find(step => step.id === 'a').dependsOn.push('c');
  const setup = { steps: raw.steps, tasks: tasks(), requirements: ['R1', 'R2', 'R3'] };
  const first = { taskId: 'A', checkId: 'a', stepId: 'c', requirementIds: ['R3'] };
  assert.deepEqual(httpTaskScopeClosureIssues({ ...setup, taskScopes: raw.taskScopes }), [first, { ...first, taskId: 'B', checkId: 'b' }]);
  assert.deepEqual(missingHttpTaskChecks(setup), [{ ...first, requirementId: 'R1' },
    { ...first, taskId: 'B', requirementId: 'R2', checkId: 'b' }]);
});

test('staged HTTP closure rejects a later exact route even with an overlapping requirement and source module', () => {
  const raw = proposal(), current = tasks();
  current[0].outputs = ['src/a.mjs provides the task collection'];
  current[1].writePaths.push('src/a.mjs');
  current[1].outputs = ['src/a.mjs adds PATCH /api/tasks/:recordId/status', 'src/a.mjs adds filtering to GET /api/tasks'];
  const engineeringContract = { ...stagedEngineering, routes: [
    ...stagedEngineering.routes,
    { method: 'GET', path: '/api/tasks', requirementIds: ['R1', 'R2'] },
    { method: 'PATCH', path: '/api/tasks/:parameter/status', requirementIds: ['R2'] },
  ] };
  const target = raw.steps.find(step => step.id === 'a');
  target.request.path = '/api/tasks';
  target.dependsOn = ['future_restart'];
  raw.steps.unshift(http('future_status', 'R1', [], { method: 'PATCH', path: '/api/tasks/12/status' }),
    { id: 'future_restart', type: 'restart', dependsOn: ['future_status'], requirementIds: ['R1'] });
  raw.steps.push(http('own_status', 'R2', [], { method: 'PATCH', path: '/api/tasks/13/status' }));
  raw.taskScopes[1].httpStepIds.push('own_status');
  const setup = { ...input(raw, current), steps: raw.steps, engineeringContract };
  const blocked = { taskId: 'A', checkId: 'a', stepId: 'future_status', requirementIds: ['R1'],
    method: 'PATCH', path: '/api/tasks/:parameter/status', ownerTaskIds: ['B'] };
  assert.deepEqual(httpTaskScopeClosureIssues({ ...setup, taskScopes: raw.taskScopes }), [blocked]);
  assert.deepEqual(missingHttpTaskChecks(setup), [{ ...blocked, requirementId: 'R1' }]);
  assert.deepEqual(planVerificationTaskScopes(setup).blockedHttpClosures, [{ ...blocked, requirementId: 'R1' }]);
  raw.steps.push(http('independent', 'R1', [], { path: '/api/tasks' }));
  assert.deepEqual(missingHttpTaskChecks(setup), []);
  const inferred = planVerificationTaskScopes(setup);
  assert.deepEqual(inferred.taskScopes.map(scope => scope.httpStepIds), [['independent'], ['b', 'own_status'], ['c']]);
  assert.ok(target.dependsOn.includes('future_restart'));
});

test('owned member routes require direct successful checks without later settings in their dependency chain', () => {
  const raw = proposal(), current = tasks();
  current[1].writePaths.push('src/a.mjs');
  current[1].outputs = ['src/a.mjs adds PUT /api/tasks/:recordId and DELETE /api/tasks/:recordId'];
  current[2].outputs = ['src/c.mjs provides GET /api/settings/theme'];
  const member = '/api/tasks/:parameter';
  const engineeringContract = { ...stagedEngineering, routes: [...stagedEngineering.routes,
    { method: 'PUT', path: member, requirementIds: ['R2'], response: 'Returns the updated task.' },
    { method: 'DELETE', path: member, requirementIds: ['R2'], response: 'Returns confirmation of removal.' },
    { method: 'GET', path: '/api/settings/theme', requirementIds: ['R3'], response: 'Returns the current theme.' },
  ] };
  raw.steps.find(step => step.id === 'c').request.path = '/api/settings/theme';
  const request = (id, method, status, dependsOn = []) => http(id, 'R2', dependsOn, { method, path: '/api/tasks/12',
    assertions: [{ id: `${id}_status`, op: Array.isArray(status) ? 'statusIn' : 'status', value: status }] });
  raw.steps.push(request('put_missing', 'PUT', 404), request('put_updated', 'PUT', 200),
    request('delete_ambiguous', 'DELETE', [204, 404]), request('delete_later', 'DELETE', 204, ['c']));
  raw.taskScopes[1].httpStepIds.push('put_missing', 'delete_ambiguous');
  const setup = { ...input(raw, current), steps: raw.steps, engineeringContract };
  const put = { kind: 'owned_route_status_missing', taskId: 'B', requirementId: 'R2', method: 'PUT', path: member, expectedStatus: '2xx' };
  const remove = { ...put, method: 'DELETE', dependency: { checkId: 'delete_later', stepId: 'c', requirementIds: ['R3'],
    method: 'GET', path: '/api/settings/theme', ownerTaskIds: ['C'] } };
  assert.deepEqual(httpTaskScopeClosureIssues({ ...setup, taskScopes: raw.taskScopes }), [put, remove]);
  assert.deepEqual(missingHttpTaskChecks(setup), [remove]);
  assert.deepEqual(planVerificationTaskScopes(setup).blockedHttpClosures, [remove]);
  raw.steps.push(request('delete_removed', 'DELETE', [200, 204]));
  assert.deepEqual(missingHttpTaskChecks(setup), []);
  const inferred = planVerificationTaskScopes(setup);
  assert.deepEqual(inferred.taskScopes[1].httpStepIds, ['b', 'put_updated', 'delete_removed']);
  assert.deepEqual(httpTaskScopeClosureIssues({ ...setup, taskScopes: inferred.taskScopes }), []);
  assert.deepEqual(raw.steps.find(step => step.id === 'delete_later').dependsOn, ['c']);
});

test('an owned route whose approved response is exclusively a failure requires that actual failure status', () => {
  const raw = proposal(), current = tasks();
  current[1].outputs = ['src/b.mjs provides GET /items/:id'];
  const route = { method: 'GET', path: '/items/:parameter', requirementIds: ['R2'], response: '仅返回 HTTP 403。' };
  const engineeringContract = { ...stagedEngineering, routes: [stagedEngineering.routes[0], route, stagedEngineering.routes[2]] };
  const setup = { ...input(raw, current), steps: raw.steps, engineeringContract };
  const status = raw.steps.find(step => step.id === 'b').request.assertions[0];
  assert.equal(missingHttpTaskChecks(setup)[0].expectedStatus, 403);
  status.value = 403;
  assert.deepEqual(missingHttpTaskChecks(setup), []);
  assert.deepEqual(planVerificationTaskScopes(setup).taskScopes[1].httpStepIds, ['b']);
  route.response = '仅返回 HTTP 403 给无权用户，有权用户可查看记录。';
  assert.equal(missingHttpTaskChecks(setup)[0].expectedStatus, '2xx');
});

const stagedEngineering = {
  routes: ['/a', '/items/:parameter', '/c'].map((path, index) => ({ method: 'GET', path, requirementIds: [`R${index + 1}`] })),
  views: [
    { path: '/', requirementIds: ['R1', 'R2'], selectors: ['a', 'b', 'name', 'create', 'items', 'total'].map(testId => ({
      testId, role: testId === 'a' ? 'region' : 'status',
    })) },
    { path: '/:parameter', requirementIds: ['R1'], selectors: [{ testId: 'a' }] },
    { path: '/other', requirementIds: ['R3'], selectors: [{ testId: 'a' }, { testId: 'c' }] },
  ],
};

test('staged browser inference binds assertion selectors to the current approved page of their own session', () => {
  const raw = proposal();
  delete raw.taskScopes;
  const home = raw.browser.steps[0];
  home.path = '/landing';
  home.expectedPath = '/?main=1';
  raw.browser.steps.splice(2, 0, { id: 'wrong_page', session: 'v', requirementIds: ['R1', 'R3'], op: 'visible', testId: 'a', value: true });
  const infer = () => planVerificationTaskScopes({ ...input(raw), engineeringContract: stagedEngineering });
  assert.equal(infer().taskScopes[0].browserStepIds[0], 'u_a');
  raw.browser.steps = raw.browser.steps.filter(step => step.id !== 'u_a');
  assert.deepEqual(infer(), { taskScopes: null, missing: [{ taskId: 'A', requirementId: 'R1', modality: 'browser' }] });
});

test('staged browser inference skips a prefix visiting HTML owned by a later or unrelated task', () => {
  const raw = proposal(), current = tasks();
  delete raw.taskScopes;
  current[0].writePaths.push('public/index.html');
  current[1].writePaths.push('public/editor/index.html');
  current[2].writePaths.push('public/other.html');
  const earlier = { session: 'u', requirementIds: ['R1'], op: 'goto' };
  raw.browser.steps.splice(3, 0, { ...earlier, id: 'future', path: '/editor?mode=new' }, { ...earlier, id: 'return', path: '/' });
  const infer = () => planVerificationTaskScopes({ ...input(raw, current), engineeringContract: stagedEngineering });
  assert.deepEqual(infer(), { taskScopes: null, missing: [{ taskId: 'A', requirementId: 'R1', modality: 'browser' }] });
  raw.browser.sessions.push('clean');
  raw.browser.steps.push({ ...earlier, id: 'clean_home', session: 'clean', path: '/' },
    { id: 'clean_a', session: 'clean', requirementIds: ['R1'], op: 'fitsViewport', testId: 'a' });
  assert.deepEqual(infer().taskScopes.map(scope => scope.browserStepIds), [['clean_a'], ['u_b'], ['v_c']]);
  raw.browser.steps.find(step => step.id === 'future').path = '/other';
  assert.deepEqual(infer(), { taskScopes: null, missing: [{ taskId: 'B', requirementId: 'R2', modality: 'browser' }] });
});

test('staged browser inference treats a delayed-load assertion as an isolated page visit', () => {
  const raw = proposal(), current = tasks();
  delete raw.taskScopes;
  current[0].writePaths.push('public/index.html');
  current[1].writePaths.push('public/editor.html');
  const race = { id: 'u_race', session: 'u', requirementIds: ['R1'], op: 'createWithDelayedLoad', path: '/', loadPath: '/api/items',
    inputTestId: 'name', submitTestId: 'create', listTestId: 'items', countTestId: 'total', value: 'item', expectedCount: 1 };
  raw.browser.steps.splice(3, 0, { id: 'future', session: 'u', requirementIds: ['R1'], op: 'goto', path: '/editor' }, race,
    { id: 'return', session: 'u', requirementIds: ['R1'], op: 'goto', path: '/' });
  const infer = () => planVerificationTaskScopes({ ...input(raw, current), engineeringContract: stagedEngineering });
  assert.deepEqual(infer().taskScopes.map(scope => scope.browserStepIds), [['u_race'], ['u_b'], ['v_c']]);
  race.countTestId = 'c';
  assert.deepEqual(infer(), { taskScopes: null, missing: [{ taskId: 'A', requirementId: 'R1', modality: 'browser' }] });
  race.countTestId = 'total';
  race.path = '/editor';
  assert.deepEqual(infer(), { taskScopes: null, missing: [{ taskId: 'A', requirementId: 'R1', modality: 'browser' }] });
});

test('scopes bind every complete task object and selected checks into the parent approval', () => {
  const first = inspectVerificationProposal(input()); assert.equal(first.taskSetHash, digest(tasks()));
  for (const mutate of [value => value[0].acceptance.push('Additional acceptance'), value => value[2].writePaths.push('src/extra.mjs'), value => value.reverse()]) {
    const changed = tasks(); mutate(changed);
    assert.notEqual(inspectVerificationProposal(input(proposal(), changed)).manifestHash, first.manifestHash);
  }
  const changed = proposal(); changed.taskScopes[1].httpStepIds.push('a');
  assert.notEqual(inspectVerificationProposal(input(changed)).manifestHash, first.manifestHash);
  const { control, approval } = approved({ begin: false });
  assert.throws(() => compileManifest({ ...input(changed), approval }), invalid);
  control.revoke(approval);
});

test('HTTP closure keeps all transitive captures/restarts and exact original expectations, excluding unrelated tasks', () => {
  const f = approved(), child = compile(f);
  assert.deepEqual(child.steps.map(step => step.id), ['a', 'restart', 'b']);
  assert.deepEqual(child.steps, f.manifest.steps.filter(step => step.id !== 'c'));
  assert.deepEqual(child.checks, f.manifest.checks.filter(check => check.stepId !== 'c'));
  assert.deepEqual(child.requirements, ['R1', 'R2']);
  assert.equal(child.steps[2].request.path, '/items/${itemId}');
  assert.deepEqual(child.steps[2].request.assertions[1].value, { $var: 'itemId' });
  assert.deepEqual(child.executionScope, { kind: 'task', parentHash: f.manifest.manifestHash, taskId: 'B', taskDefinitionHash: digest(f.tasks[1]) });
  assert.equal(child.taskSetHash, f.manifest.taskSetHash); assert.equal(Object.hasOwn(child, 'taskScopes'), false);
  assert.equal(isTaskCompiledManifest(child), true); assert.equal(assertTaskCompiledManifest(child, binding, 'B'), child);
  assert.equal(assertCompiledManifest(child, binding), child); assert.equal(compiledManifestDefinition(child), child);
  assert.notEqual(child.manifestHash, f.manifest.manifestHash); assert.equal(Object.isFrozen(child.steps[0].request.assertions), true);
});

test('browser closure is only the selected sessions original prefixes, preserving interaction and assertion values', () => {
  const f = approved(), b = compile(f), c = compile(f, 'C');
  assert.deepEqual(b.browser.sessions, ['u']); assert.deepEqual(b.browser.steps.map(step => step.id), ['u_goto', 'u_fill', 'u_a', 'u_click', 'u_b']);
  assert.deepEqual(c.browser.sessions, ['v']); assert.deepEqual(c.browser.steps.map(step => step.id), ['v_goto', 'v_c']);
  assert.deepEqual(c.requirements, ['R3']); assert.deepEqual(c.steps.map(step => step.id), ['c']);
  assert.equal(b.browser.steps[1].value, 'original input'); assert.equal(b.browser.steps.at(-1).value, 'B exact');
  const checks = browserScenarioChecks(b.browser);
  assert.ok(checks.some(check => check.id === 'BROWSER-MOBILE-u_b' && check.expected === 'B exact'));
  assert.equal(checks.some(check => check.id.includes('v_c')), false);
});
test('self-contained delayed-load assertions count direct REQ coverage without inheriting session setup or contaminating ordinary prefixes', () => {
  const raw = proposal(); raw.browser.steps.splice(5, 0, { id: 'u_race', session: 'u', requirementIds: ['R2'], op: 'createWithDelayedLoad', path: '/items.html', loadPath: '/api/items', inputTestId: 'name', submitTestId: 'create', listTestId: 'items', countTestId: 'total', value: 'item', expectedCount: 1 });
  raw.taskScopes[1].browserStepIds = ['u_race']; const f = approved({ raw }), child = compile(f, 'B');
  assert.deepEqual(child.browser.steps.map(step => step.id), ['u_race']); assert.deepEqual(child.browser.sessions, ['u']); assert.equal(child.browser.steps[0].expectedCount, 1);
  const other = proposal(); other.browser.steps.splice(5, 0, raw.browser.steps.find(step => step.id === 'u_race'));
  const normal = compile(approved({ raw: other }), 'B'); assert.deepEqual(normal.browser.steps.map(step => step.id), ['u_goto', 'u_fill', 'u_a', 'u_click', 'u_b']);
  const changed = structuredClone(raw); changed.browser.steps.find(step => step.id === 'u_race').expectedCount = 2;
  assert.notEqual(inspectVerificationProposal(input(changed)).manifestHash, f.manifest.manifestHash);
  assert.throws(() => compileManifest({ ...input(changed), approval: f.approval }));
});

test('early task does not require future task steps or whole-project structural coverage', () => {
  const f = approved(), a = compile(f, 'A');
  assert.deepEqual(a.requirements, ['R1']); assert.deepEqual(a.steps.map(step => step.id), ['a']);
  assert.deepEqual(a.browser.steps.map(step => step.id), ['u_goto', 'u_fill', 'u_a']);
  assert.equal(a.checks.some(check => check.id === 'b_id'), false);
});

test('approval must have begun before any task capability is minted', () => {
  const f = approved({ begin: false }); assert.throws(() => compile(f), invalid);
  f.control.beginCoding(f.approval); assert.equal(isTaskCompiledManifest(compile(f)), true);
});

test('fake inspection, cloned manifests, nested scopes and wrong-task bindings cannot authorize execution', () => {
  const f = approved(), child = compile(f);
  for (const fake of [inspectVerificationProposal(input()), structuredClone(f.manifest), JSON.parse(JSON.stringify(child)), { ...child }, null, true]) {
    assert.equal(isTaskCompiledManifest(fake), false);
    assert.throws(() => assertTaskCompiledManifest(fake, binding, 'B'), invalid);
    assert.throws(() => compileTaskManifest({ manifest: fake, taskId: 'B', tasks: f.tasks }), invalid);
  }
  assert.throws(() => compileTaskManifest({ manifest: child, taskId: 'B', tasks: f.tasks }), invalid);
  assert.throws(() => assertTaskCompiledManifest(child, binding, 'A'), invalid);
  assert.throws(() => assertTaskCompiledManifest(child, { ...binding, runId: 'foreign' }, 'B'), invalid);
  assert.throws(() => { child.executionScope.taskId = 'A'; }, TypeError);
});

test('revoking or superseding the parent withdraws every already derived capability', () => {
  const f = approved(), children = ['A', 'B', 'C'].map(id => compile(f, id)); f.control.revoke(f.approval);
  for (const child of children) { assert.equal(isTaskCompiledManifest(child), false); assert.throws(() => assertCompiledManifest(child, binding), invalid); }
  assert.throws(() => compile(f), invalid);
  const other = approved({ begin: false }), raw = proposal(); raw.name += ' revised'; other.control.approve(input(raw));
  assert.throws(() => other.control.beginCoding(other.approval), invalid);
});

test('all tasks, not just the chosen task, must match the approved pure-data plan', () => {
  const f = approved();
  for (const mutate of [value => value[2].acceptance.push('changed'), value => value[0].writePaths.push('src/new.mjs'), value => value.pop(), value => value.reverse()]) {
    const changed = tasks(); mutate(changed); assert.throws(() => compile(f, 'B', changed), invalid);
  }
  assert.throws(() => compile(f, 'missing'), invalid);
  assert.equal(compile(f, 'B', structuredClone(tasks())).executionScope.taskId, 'B');
});

test('accessors and toJSON are never executed while checking task compilation or task definitions', () => {
  const f = approved(); let invoked = 0;
  const getter = {}; Object.defineProperty(getter, 'manifest', { enumerable: true, get() { invoked++; return f.manifest; } }); getter.taskId = 'B'; getter.tasks = f.tasks;
  assert.throws(() => compileTaskManifest(getter), invalid);
  const fake = {}; Object.defineProperty(fake, 'binding', { get() { invoked++; return binding; } }); assert.equal(isTaskCompiledManifest(fake), false);
  const accessorTasks = tasks(); Object.defineProperty(accessorTasks[2], 'title', { enumerable: true, get() { invoked++; return 'modified'; } });
  assert.throws(() => compile(f, 'B', accessorTasks), invalid);
  const jsonTasks = tasks(); jsonTasks[2].toJSON = () => { invoked++; return {}; }; assert.throws(() => inspectVerificationProposal(input(proposal(), jsonTasks)), invalid);
  assert.equal(invoked, 0);
});

const invalidScopes = [
  ['missing task', p => p.taskScopes.pop()],
  ['unknown task', p => { p.taskScopes[2].taskId = 'other'; }],
  ['duplicate task', p => { p.taskScopes[2].taskId = 'A'; }],
  ['unknown HTTP step', p => { p.taskScopes[0].httpStepIds = ['missing']; }],
  ['unknown browser step', p => { p.taskScopes[0].browserStepIds = ['missing']; }],
  ['duplicate step', p => { p.taskScopes[0].httpStepIds = ['a', 'a']; }],
  ['HTTP-only group', p => { p.taskScopes[0].browserStepIds = []; }],
  ['browser-only group', p => { p.taskScopes[0].httpStepIds = []; }],
  ['restart-only HTTP coverage', p => { p.taskScopes[0].httpStepIds = ['restart']; }],
  ['setup-only browser coverage', p => { p.taskScopes[0].browserStepIds = ['u_goto', 'u_fill']; }],
  ['HTTP closure cannot substitute direct task REQ coverage', p => { p.taskScopes[0].httpStepIds = ['b']; }],
  ['browser prefix cannot substitute direct task REQ coverage', p => { p.taskScopes[0].browserStepIds = ['u_b']; }],
  ['unknown fields', p => { p.taskScopes[0].approved = true; }],
  ['no joint definition', p => { delete p.browser; }],
];
for (const [name, mutate] of invalidScopes) test(`reject invalid task grouping: ${name}`, () => { const raw = proposal(); mutate(raw); assert.throws(() => inspectVerificationProposal(input(raw)), invalid); });

const invalidTasks = [
  ['no complete plan', value => value.splice(0)],
  ['duplicate task IDs', value => { value[2].id = 'A'; }],
  ['missing exact writePaths', value => { delete value[0].writePaths; }],
  ['empty writePaths', value => { value[0].writePaths = []; }],
  ['unsafe path', value => { value[0].writePaths = ['../outside.mjs']; }],
  ['unordered shared writers', value => { value[2].writePaths = ['src/a.mjs']; }],
  ['case-colliding paths', value => { value[1].writePaths = ['src/A.mjs']; }],
  ['missing dependency', value => { value[1].dependsOn = ['missing']; }],
  ['dependency cycle', value => { value[0].dependsOn = ['B']; }],
  ['unknown requirement', value => { value[0].requirementIds = ['other']; }],
  ['omitted requirement', value => { value[2].requirementIds = ['R1']; }],
];
for (const [name, mutate] of invalidTasks) test(`reject invalid current task plan: ${name}`, () => { const current = tasks(); mutate(current); assert.throws(() => inspectVerificationProposal(input(proposal(), current)), invalid); });

test('ordered shared writers and a later integration task can use already approved full joint checks', () => {
  const current = tasks(), raw = proposal(); current[1].writePaths.push('src/a.mjs'); current[2].dependsOn = ['B']; current[2].writePaths.push('src/a.mjs');
  current[2].requirementIds = ['R1', 'R2', 'R3']; raw.taskScopes[2] = { taskId: 'C', httpStepIds: ['a', 'b', 'c'], browserStepIds: ['u_a', 'u_b', 'v_c'] };
  const control = createVerificationControl(), value = input(raw, current), approval = control.approve(value), manifest = compileManifest({ ...value, approval }); control.beginCoding(approval);
  const child = compileTaskManifest({ manifest, taskId: 'C', tasks: current }); assert.deepEqual(child.requirements, ['R1', 'R2', 'R3']);
  assert.equal(isTaskCompiledManifest(child), true); assert.notEqual(child.manifestHash, manifest.manifestHash);
});

const config = { baseUrl: 'https://fixture.invalid/v1', model: 'task-scope-fixture', apiKey: 'not-a-real-credential' };
const modelInput = currentTasks => ({ task: { title: 'Approved fixture', tasks: currentTasks }, requirements: ['R1', 'R2', 'R3'].map(id => ({ id, text: `Approved ${id}` })), engineeringContract: { routes: ['confirmed fixture paths'] }, binding });
test('native verification model validates taskScopes against the complete approved task projection', async () => {
  let calls = 0;
  const model = createVerificationModel({ config, fetchImpl: async (_url, request) => {
    calls++; const body = JSON.parse(request.body), data = JSON.parse(body.messages[1].content);
    assert.deepEqual(data.task.tasks, tasks()); assert.match(body.messages[0].content, /taskScopes/); assert.match(body.messages[0].content, /省略taskScopes/);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal()) } }], usage: { prompt_tokens: 3, completion_tokens: 5 } }));
  } });
  const result = await model(modelInput(tasks())); assert.deepEqual(result.proposal.taskScopes, proposal().taskScopes); assert.equal(calls, 1); assert.equal(result.coverage, 'structural_only');
});
test('native model rejects invented scopes when current task writePaths or task mapping is missing', async () => {
  for (const current of [undefined, [], tasks().map(({ writePaths: _paths, ...task }) => task)]) {
    const model = createVerificationModel({ config, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(proposal()) } }] })) });
    const value = modelInput(current); if (current === undefined) delete value.task.tasks;
    await assert.rejects(model(value), error => error.code === 'invalid_model_response');
  }
});

function planning() {
  const source = { filename: 'fixture.md', content: '读取资源' };
  const spec = { title: '资源', summary: '读取资源', goals: ['读取资源'], roles: [], constraints: [], acceptanceScenarios: ['资源可读'], assumptions: [], questions: [], stack: { frontend: '原生HTML', backend: 'Node.js', storage: 'SQLite' }, requirements: [{ id: 'R1', title: '资源', description: '读取资源', acceptance: ['返回资源集合'], sourceQuote: '读取资源' }] };
  const specRevision = contentRevision(spec), engineeringPlan = validateEngineeringPlan({ spec, binding: { projectId: binding.projectId, runId: binding.runId, specRevision }, proposal: { version: 1, title: '资源工程', summary: '资源读取', entities: [], routes: [{ id: 'READ', method: 'GET', path: '/resources', roles: [], request: '无正文', response: '200资源集合', errors: [], requirementIds: ['R1'] }], views: [{ id: 'HOME', path: '/', title: '资源', requirementIds: ['R1'], selectors: [{ testId: 'resources', role: 'list' }] }], tasks: [{ id: 'DEV', title: '读取资源', description: '实现接口与页面', requirementIds: ['R1'], dependsOn: [], writePaths: ['src/app.mjs'], inputs: ['确认规格'], outputs: ['可读资源'], acceptance: ['返回资源集合'] }] } });
  const run = { id: binding.runId, projectId: binding.projectId, workflowVersion: 2, sourceSnapshot: source, sourceRevision: contentRevision(source), sourceGeneration: 0, sourceSuperseded: false, spec, specRevision, specQuestions: [], engineeringPlan, tasks: engineeringTasks(engineeringPlan), artifacts: [{ name: 'architecture.md', content: '资源架构' }], review: { passed: true, issues: [] }, status: 'succeeded', stages: [], approvals: { spec: { revision: specRevision } } };
  run.planRevision = planningRevision(run); run.approvals.plan = { revision: run.planRevision, specRevision };
  return { project: { id: binding.projectId, source, currentSourceRevision: run.sourceRevision, sourceGeneration: 0 }, run };
}
function serviceProposal() {
  return { version: 1, id: 'resource', name: '资源联合观察', sessions: [], steps: [http('read', 'R1', [], { path: '/resources' }), http('again', 'R1', ['read'], { path: '/resources' })], browser: { version: 1, sessions: ['user'], steps: [{ id: 'home', session: 'user', requirementIds: ['R1'], op: 'goto', path: '/' }, { id: 'items', session: 'user', requirementIds: ['R1'], op: 'visible', testId: 'resources', value: true }] }, taskScopes: [{ taskId: 'DEV', httpStepIds: ['read'], browserStepIds: ['items'] }] };
}
async function serviceFixture(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'verification-task-scopes-')), data = planning(), opened = [];
  const options = { rootDir, config, timeoutMs: 2000, cleanupMs: 30, getPlanning: () => data, getPlanningSync: () => data, dependencies: { createModel: () => async value => {
    const body = serviceProposal(), usage = { inputTokens: 2, outputTokens: 3 }; await value.onReceipt({ model: config.model, finishReason: 'stop', usage, content: JSON.stringify(body) });
    return { proposal: body, model: config.model, usage, policyHash: verificationModelPolicy.hash, coverage: 'structural_only' };
  } } };
  const open = async () => { const service = await createVerificationPlanningService(options); opened.push(service); return service; }, service = await open();
  t.after(async () => { for (const item of opened.reverse()) await item.shutdown(); assert.equal(path.dirname(rootDir), path.resolve(os.tmpdir())); assert.ok(path.basename(rootDir).startsWith('verification-task-scopes-')); await rm(rootDir, { recursive: true, force: true }); });
  const ids = { projectId: binding.projectId, runId: binding.runId }, reserved = (await service.propose({ ...ids, contractRevision: (await service.list(ids)).capabilities.contractRevision })).proposal;
  const deadline = Date.now() + 4000; let row;
  for (;;) { row = (await service.list(ids)).proposals.find(item => item.id === reserved.id); if (row.status === 'draft') break; assert.ok(Date.now() < deadline, JSON.stringify(row)); await new Promise(resolve => setTimeout(resolve, 5)); }
  const edit = (r = row, extra = {}) => ({ ...ids, proposalId: r.id, revision: r.revision, feedback: '核对当前分组', ...extra });
  return { service, data, ids, row, edit, open };
}

test('service persists task mappings through generation, revision, approval and restart; handoff derives from exact grant tasks', async t => {
  const f = await serviceFixture(t); assert.deepEqual(f.row.proposal.taskScopes, serviceProposal().taskScopes); assert.equal(Object.hasOwn(f.row.proposal, 'taskSetHash'), false);
  const changed = serviceProposal(); changed.taskScopes[0].httpStepIds = ['again'];
  const revised = (await f.service.revise(f.edit(f.row, { proposal: changed }))).proposal; assert.notEqual(revised.manifestHash, f.row.manifestHash); assert.notEqual(revised.revision, f.row.revision);
  const approvedRow = (await f.service.approve(f.edit(revised))).proposal; assert.equal(approvedRow.approved, true);
  await f.service.shutdown(); const next = await f.open(), stored = (await next.list(f.ids)).proposals.find(row => row.id === revised.id); assert.deepEqual(stored.proposal.taskScopes, changed.taskScopes); assert.equal(stored.approved, true);
  let calls = 0, child, assertCurrent;
  await next.withApprovedExecution({ ...f.ids, proposalId: stored.id, revision: stored.revision }, async grant => {
    calls++; assertCurrent = grant.assertCurrent; assert.equal(isTaskCompiledManifest(grant.manifest), false); assert.equal(grant.manifest.taskSetHash, digest(grant.task.tasks));
    child = compileTaskManifest({ manifest: grant.manifest, taskId: 'DEV', tasks: grant.task.tasks });
    assert.equal(isTaskCompiledManifest(child), true); assert.deepEqual(child.steps.map(step => step.id), ['read', 'again']);
    assert.equal(grant.assertCurrent(), true); return { status: 'failed', terminationConfirmed: true };
  });
  assert.equal(calls, 1); assert.equal(isTaskCompiledManifest(child), true); assert.throws(() => assertCurrent());
  const state = await next.list(f.ids); assert.equal(state.proposals[0].frozenForCoding, true);
});

test('service refuses incomplete grouping revision and changed current task plan before invoking any execution callback', async t => {
  const f = await serviceFixture(t), bad = serviceProposal(); bad.taskScopes = [];
  await assert.rejects(f.service.revise(f.edit(f.row, { proposal: bad })), error => error.code === 'invalid_proposal');
  const row = (await f.service.approve(f.edit())).proposal;
  f.data.run.tasks[0].acceptance.push('unapproved extra behavior'); let calls = 0;
  await assert.rejects(f.service.withApprovedExecution({ ...f.ids, proposalId: row.id, revision: row.revision }, () => { calls++; assert.fail('stale current tasks must not execute'); }));
  assert.equal(calls, 0);
});

test('manual definition import and approval enforce the same exact browser business witnesses', async t => {
  const data = planning(), run = data.run, rootDir = await mkdtemp(path.join(os.tmpdir(), 'verification-task-scopes-'));
  run.spec.requirements[0].acceptance = ['通过关键词搜索仅显示匹配任务。', '删除前确认；取消时保留任务。'];
  run.specRevision = contentRevision(run.spec);
  const plan = structuredClone(run.engineeringPlan.proposal);
  plan.routes.push({ id: 'REMOVE', method: 'DELETE', path: '/api/tasks/:id', roles: [], request: '任务编号', response: '删除后的结果', errors: [], requirementIds: ['R1'] });
  plan.tasks[0].outputs = ['src/app.mjs implements DELETE /api/tasks/:id', '页面带确认删除交互'];
  plan.views[0].selectors = [
    { testId: 'board-root', role: 'main' }, { testId: 'task-card', role: 'listitem' },
    ...['todo', 'doing', 'done'].map(status => ({ testId: `column-${status}`, role: 'list' })),
    { testId: 'task-delete-button', role: 'button' }, { testId: 'search-input', role: 'textbox' },
  ];
  run.engineeringPlan = validateEngineeringPlan({ spec: run.spec, binding: { projectId: run.projectId, runId: run.id, specRevision: run.specRevision }, proposal: plan });
  run.tasks = engineeringTasks(run.engineeringPlan);
  run.approvals.spec = { revision: run.specRevision };
  run.planRevision = planningRevision(run);
  run.approvals.plan = { revision: run.planRevision, specRevision: run.specRevision };
  const service = await createVerificationPlanningService({ rootDir, config, getPlanning: () => data, getPlanningSync: () => data });
  t.after(async () => {
    await service.shutdown();
    assert.equal(path.dirname(rootDir), path.resolve(os.tmpdir()));
    assert.ok(path.basename(rootDir).startsWith('verification-task-scopes-'));
    await rm(rootDir, { recursive: true, force: true });
  });
  const ids = { projectId: run.projectId, runId: run.id }, raw = serviceProposal();
  delete raw.taskScopes;
  const step = (id, op, fields) => ({ id, op, session: 'user', requirementIds: ['R1'], ...fields });
  const count = (id, value) => step(id, 'count', { testId: 'task-card', value });
  const member = (id, value) => step(id, 'containsItem', { testId: 'column-todo', itemTestId: 'task-card', value });
  raw.browser.steps = [step('open', 'goto', { path: '/' }), count('before-search', 3)];
  const imported = async () => service.importDefinition({ ...ids, contractRevision: (await service.list(ids)).capabilities.contractRevision,
    proposal: raw, feedback: '核对浏览器真实行为' });
  await assert.rejects(imported, error => error.code === 'invalid_proposal' && /关键词搜索/u.test(error.message));
  raw.browser.steps.push(step('keyword', 'fill', { testId: 'search-input', value: 'Alpha' }), member('matches', 'Alpha'), count('one', 1),
    step('clear', 'fill', { testId: 'search-input', value: '' }), count('before-delete', 3));
  await assert.rejects(imported, error => error.code === 'invalid_proposal' && /实际删除确认/u.test(error.message));
  const click = id => step(id, 'click', { testId: 'task-delete-button', itemTestId: 'task-card', sourceText: 'Beta' });
  raw.browser.steps.push(click('delete'), member('retained', 'Beta'), click('confirm'), count('deleted', 2));
  const row = (await imported()).proposal;
  const approvedRow = (await service.approve({ ...ids, proposalId: row.id, revision: row.revision, feedback: '核对完整验收定义' })).proposal;
  assert.equal(approvedRow.approved, true);
});

test('delayed REST creation cannot use a page URL or repeated item as a counter', () => {
  const step = { id: 'delayed', session: 'visitor', requirementIds: ['R1'], op: 'createWithDelayedLoad', path: '/', loadPath: '/', inputTestId: 'input', submitTestId: 'add', listTestId: 'list', countTestId: 'row', value: '苹果', expectedCount: 1 };
  const browser = { version: 1, sessions: ['visitor'], steps: [step] };
  const contract = { views: [{ path: '/', requirementIds: ['R1'], selectors: [{testId:'input',role:'textbox'},{testId:'add',role:'button'},{testId:'list',role:'list'},{testId:'row',role:'listitem'},{testId:'total',role:'status'}] }], routes: [] };
  const before = structuredClone(browser);
  assert.match(browserEngineeringIssues(browser, contract, [], [])[0].message, /不能发明计数选择器/u);
  assert.deepEqual(browser, before);
  step.loadPath = '/api/items';step.countTestId = 'total';
  contract.routes = ['GET', 'POST'].map(method => ({method,path:'/api/items'}));
  assert.deepEqual(browserEngineeringIssues(browser, contract, [], []), []);
  contract.routes.pop();
  assert.match(browserEngineeringIssues(browser, contract, [], [])[0].message, /GET\/POST/u);
});
