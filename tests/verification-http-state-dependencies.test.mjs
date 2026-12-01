import test from 'node:test';
import assert from 'node:assert/strict';
import { plannedFailureHelp } from '../lib/planned-failure-help.mjs';
import { missingHttpStateDependencies } from '../lib/verification-http-state-dependencies.mjs';

const collection = '/api/tickets';
const recordPath = '/api/tickets/${ticketId}';
const contract = { routes: [
  { method: 'GET', path: collection },
  { method: 'POST', path: collection, errors: [{ status: 400 }] },
  { method: 'PATCH', path: '/api/tickets/:id' },
] };
const status = value => ({ op: 'status', value });
const state = (id, path, value) => ({ id, op: 'jsonEquals', path, value });
const request = (id, method, path, assertions, { dependsOn = [], session = 'owner', ...input } = {}) =>
  ({ id, type: 'request', dependsOn, request: { method, path, session, assertions, ...input } });

function scenario() {
  return [
    request('empty', 'GET', collection, [status(200), { op: 'jsonLength', path: '$', value: 0 }]),
    request('invalid', 'POST', collection, [status(400)]),
    request('create', 'POST', collection, [status(201), state('initial-state', '$.status', 'pending')],
      { dependsOn: ['empty'], body: { title: 'Ticket' }, captures: [{ name: 'ticketId', path: '$.id' }] }),
    { id: 'initial-restart', type: 'restart', dependsOn: ['create'] },
    request('update', 'PATCH', recordPath, [status(200), state('write-state', '$.status', 'closed')],
      { dependsOn: ['initial-restart'], body: { status: 'closed' } }),
    request('change-setting', 'PUT', '/api/settings/theme', [status(200)], { dependsOn: ['initial-restart'] }),
    { id: 'restart', type: 'restart', dependsOn: ['change-setting'] },
    request('read', 'GET', collection, [status(200), state('read-state', '$[0].status', 'closed')], { dependsOn: ['restart'] }),
  ];
}

test('requires writing the captured record state before the restart without changing any assertion', () => {
  const steps = scenario(), original = structuredClone(steps);
  assert.deepEqual(missingHttpStateDependencies(steps, contract), [{ readerId: 'read', assertionId: 'read-state',
    dependencyStepId: 'restart', missingDependencyIds: ['update'], writerAssertionId: 'write-state' }]);
  assert.deepEqual(steps, original);
  steps.find(step => step.id === 'restart').dependsOn.push('update');
  assert.deepEqual(missingHttpStateDependencies(steps, contract), []);
});

test('only a failed readback that omitted the writer offers a checklist revision', () => {
  const definition = { steps: scenario(), taskScopes: [{ taskId: 'report' }] };
  const checks = [{ id: 'read-state', passed: false, actual: '响应未满足固定断言' }];
  const record = { status: 'failed', versions: [{ selfCheck: { checks } }] };
  const help = () => plannedFailureHelp({ record, definition, engineeringContract: contract });
  assert.equal(help().action, 'review_checklist');
  assert.equal(help().checkId, 'read-state');
  checks[0].actual = '该断言未执行或前置步骤失败';
  assert.notEqual(help().action, 'review_checklist');
  checks[0].actual = '响应未满足固定断言';
  checks.push({ id: 'write-state', passed: true, actual: '符合固定断言' });
  assert.notEqual(help().action, 'review_checklist');
});

test('does not infer a restart edge with ambiguous records, writes, assertions, or sessions', () => {
  const unsupported = [
    steps => { steps[0].request.assertions.at(-1).value = 1; },
    steps => { steps[1].request.assertions = [status(500)]; },
    steps => { steps[2].request.captures[0].path = '$.otherId'; },
    steps => { steps[2].request.assertions.at(-1).value = 'closed'; },
    steps => { steps[2].dependsOn = []; },
    steps => { steps[4].request.path = '/api/tickets/${anotherId}'; },
    steps => { steps[4].request.session = 'another'; },
    steps => { steps[4].request.body.status = 'pending'; },
    steps => { steps[4].request.assertions[0] = status(202); },
    steps => { steps[4].request.assertions.at(-1).value = 'pending'; },
    steps => { steps[4].request.assertions.push(state('another-state', '$.status', 'pending')); },
    steps => { steps[5] = request('change-setting', 'PATCH', recordPath, [status(200)], { dependsOn: ['create'] }); },
    steps => { steps[5] = { id: 'change-setting', type: 'concurrent', dependsOn: ['create'], requests: [{ method: 'DELETE', path: recordPath }] }; },
    steps => { steps[6].dependsOn = []; },
    steps => { steps.splice(7, 0, { id: 'another-restart', type: 'restart', dependsOn: ['restart'] }); },
    steps => { steps.at(-1).request.path = '/api/tickets?status=closed'; },
    steps => { steps.at(-1).request.assertions.at(-1).path = '$[1].status'; },
  ];
  for (const alter of unsupported) {
    const steps = scenario();
    alter(steps);
    assert.deepEqual(missingHttpStateDependencies(steps, contract), [], String(alter));
  }
  assert.deepEqual(missingHttpStateDependencies(scenario(), { routes: contract.routes.slice(0, -1) }), []);
});
