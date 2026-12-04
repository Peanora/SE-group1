import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectVerificationProposal } from '../lib/verification-contract.mjs';
import { compileHttpRecordReadbacks } from '../lib/verification-http-record-readback.mjs';

const collection = '/api/widgets', item = '/api/widgets/${widgetId}', otherItem = '/api/widgets/${otherId}';
const requirementIds = ['R1'];
const value = (id, path, value) => ({ id, op: 'jsonEquals', path, value });
const length = (id, value) => ({ id, op: 'jsonLength', path: '$.items', value });
const ref = name => ({ $var: name });
const request = (id, method, path, dependsOn, status, assertions = [], extras = {}) => ({
  id, type: 'request', dependsOn, requirementIds,
  request: { id: `req-${id}`, method, path, session: 'visitor', assertions: [{ id: `status-${id}`, op: 'status', value: status }, ...assertions], ...extras },
});

function fixture() {
  const definition = { id: 'readback', version: 1, name: 'Record readback', sessions: ['visitor', 'other'], steps: [
    request('empty', 'GET', collection, [], 200, [length('starts-empty', 0)]),
    request('create', 'POST', collection, ['empty'], 201, [value('initial-title', '$.title', 'Sample')], {
      body: { title: 'Sample', priority: 'high' }, captures: [{ name: 'widgetId', path: '$.id' }, { name: 'originalTime', path: '$.createdAt' }],
    }),
    request('invalid', 'POST', collection, ['create'], 400, [], { body: { title: '' } }),
    request('count', 'GET', collection, ['create'], 200, [length('one-row', 1)]),
    request('edit', 'PATCH', item, ['create'], 200, [value('returned-title', '$.title', 'Updated'), value('returned-priority', '$.priority', 'low')],
      { body: { title: 'Updated', priority: 'low' } }),
    request('read-edited', 'GET', item, ['edit'], 200, [value('edited-title', '$.title', 'Updated'), value('edited-priority', '$.priority', 'low')]),
    request('finish', 'PATCH', item, ['create'], 200, [value('returned-state', '$.status', 'done')], { body: { status: 'done' } }),
    request('create-other', 'POST', collection, ['create'], 201, [], { body: { title: 'Other' }, captures: [{ name: 'otherId', path: '$.id' }] }),
    request('delete-other', 'DELETE', otherItem, ['create-other'], 200),
    request('remaining', 'GET', collection, ['delete-other'], 200, [length('one-remains', 1), value('one-id', '$.items[0].id', ref('widgetId'))]),
    { id: 'restart', type: 'restart', dependsOn: ['create'], requirementIds },
    request('read-persisted', 'GET', item, ['restart'], 200, [value('same-id', '$.id', ref('widgetId')), value('saved-title', '$.title', 'Updated'),
      value('saved-priority', '$.priority', 'low'), value('saved-state', '$.status', 'done'), value('same-time', '$.createdAt', ref('originalTime'))],
    { captures: [{ name: 'savedTitle', path: '$.title' }] }),
  ] };
  const engineeringContract = { routes: [
    { method: 'GET', path: collection, response: 'JSON对象 {items:[{id,title,priority,status,createdAt}]}。' },
    { method: 'POST', path: collection, errors: [{ status: 400 }] },
    { method: 'PATCH', path: `${collection}/:parameter`, errors: [{ status: 400 }] },
    { method: 'DELETE', path: `${collection}/:parameter`, errors: [{ status: 400 }] },
  ] };
  return { definition, engineeringContract };
}

const byId = (definition, id) => definition.steps.find(step => step.id === id);
const compile = ({ definition, engineeringContract }) => compileHttpRecordReadbacks(definition, engineeringContract);

test('compiles sole captured record readback and retains exact persisted fields and write dependencies', () => {
  const input = fixture(), original = structuredClone(input);
  const { definition, corrections, unresolved } = compile(input);
  assert.deepEqual(input, original);
  assert.deepEqual(unresolved, []);
  assert.deepEqual(corrections.map(({ stepId, captureStepId, anchorStepId, writerStepIds }) => ({ stepId, captureStepId, anchorStepId, writerStepIds })), [
    { stepId: 'read-edited', captureStepId: 'create', anchorStepId: 'count', writerStepIds: [] },
    { stepId: 'read-persisted', captureStepId: 'create', anchorStepId: 'remaining', writerStepIds: ['edit', 'finish'] },
  ]);
  assert.equal(definition.steps.length, original.definition.steps.length);
  for (const id of ['read-edited', 'read-persisted']) {
    const before = byId(original.definition, id).request, after = byId(definition, id).request;
    assert.equal(after.path, collection);
    assert.deepEqual(after.assertions.slice(0, before.assertions.length), before.assertions.map(check =>
      check.path ? { ...check, path: '$.items[0]' + check.path.slice(1) } : check));
    assert.ok(after.assertions.some(check => check.op === 'jsonLength' && check.path === '$.items' && check.value === 1));
    assert.equal(after.assertions.filter(check => check.path === '$.items[0].id').length, 1);
  }
  assert.deepEqual(byId(definition, 'read-edited').dependsOn, ['edit', 'count']);
  assert.deepEqual(byId(definition, 'read-persisted').dependsOn, ['restart', 'remaining', 'edit', 'finish']);
  assert.deepEqual(byId(definition, 'read-persisted').request.captures, [{ name: 'savedTitle', path: '$.items[0].title' }]);
  assert.deepEqual(byId(definition, 'restart'), byId(original.definition, 'restart'));
  const binding = { projectId: 'test', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };
  assert.equal(inspectVerificationProposal({ proposal: definition, binding, requirements: requirementIds }).steps.length, definition.steps.length);
});

test('an approved item route, plain collection read, or unrelated method is left unchanged', () => {
  const input = fixture();
  input.engineeringContract.routes.push({ method: 'GET', path: `${collection}/:parameter` });
  const result = compile(input);
  assert.equal(result.definition, input.definition);
  assert.deepEqual(result.corrections, []);
  assert.deepEqual(result.unresolved, []);
});

test('records unresolved readbacks when identity, collection, writes or assertion budgets lack proof', () => {
  const cases = [
    ['read-edited', 'collection_contract', x => { x.engineeringContract.routes[0].response = '{records:[{id,title}]}'; }],
    ['read-edited', 'unproven_identity', x => { byId(x.definition, 'create').request.captures[0].path = '$.key'; }],
    ['read-edited', 'no_singleton_anchor', x => { byId(x.definition, 'count').request.session = 'other'; }],
    ['read-edited', 'no_singleton_anchor', x => { byId(x.definition, 'create').dependsOn = []; }],
    ['read-edited', 'no_singleton_anchor', x => { byId(x.definition, 'invalid').request.assertions[0].value = 201; }],
    ['read-edited', 'no_singleton_anchor', x => { byId(x.definition, 'count').request.assertions.push(value('another-id', '$.items[0].id', 42)); }],
    ['read-edited', 'unsupported_assertion', x => { byId(x.definition, 'read-edited').request.assertions.push({ id: 'old-text', op: 'textIncludes', value: 'Updated' }); }],
    ['read-edited', 'assertion_budget', x => {
      const checks = byId(x.definition, 'read-edited').request.assertions;
      while (checks.length < 19) checks.push({ id: `extra-${checks.length}`, op: 'jsonExists', path: '$.title' });
    }],
    ['read-persisted', 'contradictory_identity', x => { byId(x.definition, 'read-persisted').request.assertions[1].value = 8; }],
    ['read-persisted', 'unproven_writes', x => { byId(x.definition, 'finish').request.assertions[1].value = 'todo'; }],
    ['read-persisted', 'unproven_writes', x => {
      const index = x.definition.steps.findIndex(step => step.id === 'finish');
      const [finish] = x.definition.steps.splice(index, 1);
      x.definition.steps.splice(-1, 0, finish);
    }],
  ];
  for (const [stepId, reason, mutate] of cases) {
    const input = fixture();
    mutate(input);
    const result = compile(input);
    assert.equal(result.unresolved.find(issue => issue.stepId === stepId)?.reason, reason, stepId + ' / ' + reason);
    assert.deepEqual(byId(result.definition, stepId), byId(input.definition, stepId));
  }
});
