import test from 'node:test';
import assert from 'node:assert/strict';
import { completeHttpSettingsDependencies, missingHttpSettingsDependencies } from '../lib/verification-http-settings-dependencies.mjs';

const path = '/api/settings';
const contract = { routes: [
  { method: 'GET', path },
  { method: 'PUT', path, errors: [{ status: 400 }] },
] };
const status = value => ({ op: 'status', value });
const equals = (id, path, value) => ({ id, op: 'jsonEquals', path, value });
const request = (id, method, path, assertions, { dependsOn = [], ...properties } = {}) => ({ id, type: 'request', dependsOn,
  request: { method, path, session: 'owner', assertions, ...properties } });

function scenario() {
  return [
    request('settings-default', 'GET', path, [status(200), equals('theme-default', '$.theme', 'light')]),
    request('create-task', 'POST', '/api/tasks', [status(201)]),
    request('save-settings', 'PUT', path, [status(200), equals('written-theme', '$.theme', 'dark')],
      { dependsOn: ['create-task'], body: { theme: 'dark' } }),
    request('settings-immediate', 'GET', path, [status(200), equals('theme-before-restart', '$.theme', 'dark')],
      { dependsOn: ['save-settings'] }),
    request('invalid-settings', 'PUT', path, [status(400)], { dependsOn: ['save-settings'], body: { theme: 'blue' } }),
    { id: 'restart', type: 'restart', dependsOn: ['create-task'] },
    request('read-task', 'GET', '/api/tasks', [status(200)], { dependsOn: ['restart'] }),
    request('settings-persisted', 'GET', path, [status(200), equals('theme-after-restart', '$.theme', 'dark')], { dependsOn: ['restart'] }),
  ];
}

test('repairs only the persisted settings reader and leaves the shared restart and assertions intact', () => {
  const steps = scenario(), original = structuredClone(steps);
  const diagnostics = [{ readerId: 'settings-persisted', assertionId: 'theme-after-restart', dependencyStepId: 'settings-persisted',
    missingDependencyIds: ['save-settings'], writerAssertionId: 'written-theme' }];
  assert.deepEqual(missingHttpSettingsDependencies(steps, contract), diagnostics);
  assert.deepEqual(steps, original);
  assert.deepEqual(completeHttpSettingsDependencies(steps, contract), diagnostics);
  original.at(-1).dependsOn.push('save-settings');
  assert.deepEqual(steps, original);
  assert.deepEqual(completeHttpSettingsDependencies(steps, contract), []);
});

test('repairs a confirmed PATCH on another static endpoint without duplicating a multi-field dependency', () => {
  const steps = scenario(), endpoint = '/api/account/preferences';
  for (const step of steps) {
    if (step.request?.path !== path) continue;
    step.request.path = endpoint;
    if (step.request.method === 'PUT') step.request.method = 'PATCH';
  }
  steps[0].request.assertions.push(equals('before-contrast', '$.highContrast', false));
  steps[2].request.body.highContrast = true;
  steps[2].request.assertions.push(equals('written-contrast', '$.highContrast', true));
  steps.at(-1).request.assertions.push(equals('read-contrast', '$.highContrast', true));
  const approved = { routes: [{ method: 'GET', path: endpoint }, { method: 'PATCH', path: endpoint, errors: [{ status: 400 }] }] };
  const diagnostic = completeHttpSettingsDependencies(steps, approved);
  assert.deepEqual(diagnostic.map(item => [item.assertionId, item.writerAssertionId]), [
    ['theme-after-restart', 'written-theme'], ['read-contrast', 'written-contrast'],
  ]);
  assert.deepEqual(steps.at(-1).dependsOn, ['restart', 'save-settings']);
});

test('refuses ambiguous mutations, unproven state, and unrelated restart or session contexts', () => {
  const unsupported = {
    'settings route missing': (_steps, approval) => approval.routes.pop(),
    'ambiguous approved route': (_steps, approval) => approval.routes.push({ method: 'PUT', path }),
    'rejection not confirmed': (_steps, approval) => { approval.routes[1].errors = []; },
    'timeout or server failure': steps => { steps[4].request.assertions = [status(500)]; },
    'rejection could also succeed': steps => { steps[4].request.assertions = [{ op: 'statusIn', value: [200, 400] }]; },
    'conflicting successful setter': steps => { steps[4].request.assertions = [status(200)]; },
    'concurrent potential writer': steps => { steps[4] = { ...steps[4], type: 'concurrent', requests: [steps[4].request] }; },
    'unknown query mutation': steps => { steps[4].request.path = `${path}?scope=profile`; },
    'alias endpoint mutation': steps => { steps[4].request.path = '/api/${resource}'; },
    'nested resource mutation': steps => { steps[4].request.path = `${path}/theme`; },
    'writer never confirmed synchronously': steps => { steps[2].request.assertions[0] = status(202); },
    'unrelated writer session': steps => { steps[2].request.session = 'guest'; },
    'value different from submitted input': steps => { steps[2].request.body.theme = 'blue'; },
    'contradictory writer assertions': steps => steps[2].request.assertions.push(equals('contradiction', '$.theme', 'blue')),
    'missing exact old setting': steps => steps[0].request.assertions.pop(),
    'no observed change': steps => { steps[0].request.assertions[1].value = 'dark'; },
    'conflicting later read': steps => { steps[3].request.assertions[1].value = 'light'; },
    'read from a different session': steps => { steps.at(-1).request.session = 'guest'; },
    'non-scalar guard': steps => { steps.at(-1).request.assertions[1].value = { theme: 'dark' }; },
    'restarts are ambiguous': steps => steps.splice(6, 0, { id: 'restart-2', type: 'restart', dependsOn: ['restart'] }),
    'read omits the relevant restart': steps => { steps.at(-1).dependsOn = ['create-task']; },
    'writer already reachable through restart': steps => { steps[5].dependsOn.push('save-settings'); },
  };
  for (const [name, alter] of Object.entries(unsupported)) {
    const steps = scenario(), approval = structuredClone(contract);
    alter(steps, approval);
    const original = structuredClone(steps);
    assert.deepEqual(completeHttpSettingsDependencies(steps, approval), [], name);
    assert.deepEqual(steps, original, name);
  }
});
