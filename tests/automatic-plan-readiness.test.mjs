import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectAutomaticPlanReadiness, mergeReadOnlyIntegration } from '../lib/automatic-plan-readiness.mjs';

const calculatorTasks = () => [
  { id: 'calculator-core', writePaths: ['src/app.mjs', 'public/app.js', 'public/index.html'], dependsOn: [], requirementIds: ['R-001'] },
  { id: 'integration', writePaths: ['README.md', 'tests/calc.test.mjs'], dependsOn: ['calculator-core'], requirementIds: ['R-001'] },
];

test('repository-only calculator integration inherits the runtime producer through approved dependencies', () => {
  const tasks = calculatorTasks();
  assert.deepEqual(inspectAutomaticPlanReadiness({ tasks }).issues, []);
  tasks.splice(1, 0, { id: 'notes', writePaths: ['docs/flow.md'], dependsOn: ['calculator-core'], requirementIds: ['R-001'] });
  tasks.at(-1).dependsOn = ['notes'];
  assert.deepEqual(inspectAutomaticPlanReadiness({ tasks }).issues, []);
});

test('read-only final proof folds into the existing writable repository task', () => {
  const [app, repository] = calculatorTasks();
  Object.assign(repository, { inputs: ['app'], outputs: ['tests', 'readme'], acceptance: ['start and document the app'] });
  const gate = { id: 'read-only-gate', dependsOn: [app.id, repository.id], writePaths: [],
    requirementIds: ['R-001', 'R-002'], inputs: ['tests', 'readme', 'app'], outputs: ['integrated result'],
    acceptance: ['independent integration verification'] };
  const original = structuredClone([app, repository, gate]);
  const result = mergeReadOnlyIntegration(original);
  assert.equal(result.gateId, gate.id);
  assert.equal(result.integrationTaskId, repository.id);
  assert.deepEqual(result.tasks[0], app);
  assert.deepEqual(result.tasks[1], { ...repository, requirementIds: ['R-001', 'R-002'],
    outputs: ['tests', 'readme', 'integrated result'],
    acceptance: ['start and document the app', 'independent integration verification'] });
  assert.deepEqual(original, [app, repository, gate]);
  assert.equal(mergeReadOnlyIntegration([app, { ...repository, dependsOn: [] }, gate]), null);
  assert.equal(mergeReadOnlyIntegration([app, repository, { ...gate, writePaths: ['docs/report.md'] }]), null);
});

test('unreachable writers do not prove a runtime requirement for repository-only tasks', () => {
  const tasks = calculatorTasks();
  tasks.at(-1).dependsOn = [];
  tasks.at(-1).requirementIds.push('R-002');
  const { issues } = inspectAutomaticPlanReadiness({ tasks, repositoryRequirementIds: ['R-002'] });
  assert.deepEqual(issues.map(({ kind, taskId, requirementId }) => ({ kind, taskId, requirementId })), [
    { kind: 'integration_runtime_owner_missing', taskId: 'integration', requirementId: 'R-001' },
  ]);
  tasks.at(-1).dependsOn = ['calculator-core'];
  tasks.at(-1).requirementIds.push('R-003');
  assert.deepEqual(inspectAutomaticPlanReadiness({ tasks, repositoryRequirementIds: ['R-002'] }).issues.map(item => item.requirementId), ['R-003']);
  tasks.at(-1).writePaths.push('src/final.mjs');
  assert.deepEqual(inspectAutomaticPlanReadiness({ tasks }).issues, []);
});
