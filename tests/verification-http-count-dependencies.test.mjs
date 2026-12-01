import test from 'node:test';
import assert from 'node:assert/strict';
import { missingHttpCountDependencies } from '../lib/verification-http-count-dependencies.mjs';

const contract = { routes: [
  { method: 'GET', path: '/api/tasks', request: '无请求参数，返回全部任务', response: '返回任务数组' },
  { method: 'POST', path: '/api/tasks', request: '提交一个任务', response: '返回新建任务对象', errors: [{ status: 400 }] },
] };
const status = value => ({ op: 'status', value });
const count = value => ({ op: 'jsonLength', path: '$', value });
const request = (id, method, path, assertions, { dependsOn = [], session = 'alice', ...input } = {}) =>
  ({ id, type: 'request', dependsOn, request: { method, path, session, assertions, ...input } });
const create = (id, title) => request(id, 'POST', '/api/tasks', [status(200)],
  { body: { title }, captures: [{ name: `${id}Id`, path: '$.id' }] });
const scenario = () => [
  request('empty', 'GET', '/api/tasks', [status(200), count(0)]),
  request('invalid', 'POST', '/api/tasks', [status(400)], { body: { title: '' } }),
  create('first', 'first example'), create('second', 'second example'),
  { id: 'restart', type: 'restart', dependsOn: ['first'] },
  request('read', 'GET', '/api/tasks', [status(200), count(2)], { dependsOn: ['restart'] }),
];

test('a full shared collection read needs the second accepted create in its restart closure', () => {
  const steps = scenario(), original = structuredClone(steps);
  assert.deepEqual(missingHttpCountDependencies(steps, contract), [{ readerId: 'read', collectionPath: '/api/tasks', baselineStepId: 'empty',
    expectedCount: 2, dependencyStepId: 'restart', missingDependencyIds: ['second'] }]);
  assert.deepEqual(steps, original);
  steps.find(step => step.id === 'restart').dependsOn.push('second');
  assert.deepEqual(missingHttpCountDependencies(steps, contract), []);

  const withoutRestart = scenario().filter(step => step.type !== 'restart');
  withoutRestart.at(-1).dependsOn = ['first'];
  assert.deepEqual(missingHttpCountDependencies(withoutRestart, contract), [{ readerId: 'read', collectionPath: '/api/tasks', baselineStepId: 'empty',
    expectedCount: 2, dependencyStepId: 'read', missingDependencyIds: ['second'] }]);
});

test('missing-count inference requires actual empty and success assertions without unknown effects', () => {
  const unsupported = [
    steps => { steps[0].request.assertions = [status(200), count(1)]; },
    steps => { steps[1].request.assertions = [status(500)]; },
    steps => { steps[1].request.path = '/api/other'; },
    steps => { steps[3].request.assertions = [{ op: 'statusIn', value: [200, 400] }]; },
    steps => { steps[3].request.assertions = [status(202)]; },
    steps => { steps[3].request.captures[0].name = steps[2].request.captures[0].name; },
    steps => { steps[3].request.body = steps[2].request.body; },
    steps => { steps[3].request.session = 'another'; },
    steps => { steps[3].request.captures = []; },
    steps => { steps[4].dependsOn = []; },
    steps => { steps[5].request.path = '/api/tasks?done=false'; },
    steps => { steps[5].request.assertions = [status(200), count(2), count(3)]; },
    steps => { steps[5].dependsOn = ['first']; },
    steps => { steps.splice(3, 0, request('update', 'PATCH', '/api/tasks/first', [status(200)])); },
  ];
  for (const alter of unsupported) {
    const steps = scenario();
    alter(steps);
    assert.deepEqual(missingHttpCountDependencies(steps, contract), [], String(alter));
  }
  const filtered = structuredClone(contract);
  filtered.routes[0].request = '返回符合条件的任务';
  assert.deepEqual(missingHttpCountDependencies(scenario(), filtered), []);
  const upsert = structuredClone(contract);
  upsert.routes[1].response = '更新已有任务';
  assert.deepEqual(missingHttpCountDependencies(scenario(), upsert), []);
});
