import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectVerificationProposal, resolveScenarioValue } from '../lib/verification-contract.mjs';
import { compileHttpValueReferences } from '../lib/verification-http-references.mjs';

const routePath = '/api/records';
const valuePath = '$.records[0].savedAt';
const requirementIds = ['R1'];
const binding = { projectId: 'project', runId: 'run', specRevision: 'a'.repeat(64), planRevision: 'b'.repeat(64) };

function contract(errors = []) {
  return {
    entities: [{ fields: [{ name: 'savedAt', type: 'datetime' }, { name: 'label', type: 'string' }] }],
    routes: [
      { method: 'GET', path: routePath, response: '{records:[{savedAt:datetime,label:string}]}' },
      { method: 'POST', path: routePath, response: '{savedAt:datetime}', errors },
    ],
  };
}

function request(id, method, status, dependsOn = []) {
  return {
    id, type: 'request', requirementIds, dependsOn,
    request: { id, method, path: routePath, assertions: [{ id: `${id}_status`, op: 'status', value: status }] },
  };
}

function scenario() {
  const baseline = request('before_restart', 'GET', 200);
  baseline.request.assertions.push({ id: 'before_exists', op: 'jsonExists', path: valuePath });
  const restart = { id: 'restart', type: 'restart', requirementIds, dependsOn: [baseline.id] };
  const reader = request('after_restart', 'GET', 200, [restart.id]);
  reader.request.assertions.push({
    id: 'exact', op: 'jsonEquals', path: '$',
    value: { records: [{ savedAt: '${savedAt}', label: 'original', active: false, count: 0, note: null }], total: 1 },
  }, { id: 'total', op: 'jsonEquals', path: '$.total', value: 1 });
  return { id: 'readback', name: '读回', version: 1, sessions: [], steps: [baseline, restart, reader] };
}

function verifyReferenceError(definition, engineering, stepId = 'after_restart', assertionId = 'exact', path = valuePath) {
  assert.throws(() => compileHttpValueReferences(definition, engineering), error => {
    assert.match(error.message, /未绑定的运行时值/u);
    assert.deepEqual(error.diagnostic, { kind: 'http_value_reference', stepId, assertionId, path });
    return true;
  });
}

test('ordered reads across a restart capture the original timestamp and preserve all exact sibling checks', () => {
  const source = scenario();
  const untouched = structuredClone(source);
  const { definition, conversions } = compileHttpValueReferences(source, contract());
  const expected = structuredClone(source);
  expected.steps[0].request.captures = [{ name: 'savedAt', path: valuePath }];
  expected.steps[2].request.assertions[1].value.records[0].savedAt = { $var: 'savedAt' };
  assert.deepEqual(source, untouched);
  assert.deepEqual(definition, expected);
  assert.deepEqual(conversions, [{ kind: 'http_value_reference', stepId: 'after_restart', assertionId: 'exact',
    path: valuePath, captureStepId: 'before_restart' }]);
  const checked = inspectVerificationProposal({ proposal: definition, requirements: requirementIds, binding });
  assert.ok(checked.checks.some(check => check.id === 'CAP_before_restart_savedAt'));
  assert.ok(checked.checks.some(check => check.id === 'RESTART_restart'));
  assert.deepEqual(resolveScenarioValue(checked.steps[2].request.assertions[1].value, { savedAt: '2030-01-01T00:00:00.000Z' }),
    { records: [{ savedAt: '2030-01-01T00:00:00.000Z', label: 'original', active: false, count: 0, note: null }], total: 1 });
});

test('an undefined, unrelated, or unsafe timestamp anchor fails with the exact assertion binding', () => {
  const noRestart = scenario();
  noRestart.steps.splice(1, 1);
  noRestart.steps[1].dependsOn = ['before_restart'];
  verifyReferenceError(noRestart, contract());

  const unorderedAnchor = scenario();
  unorderedAnchor.steps[1].dependsOn = [];
  verifyReferenceError(unorderedAnchor, contract());

  const mismatchedCapture = scenario();
  mismatchedCapture.steps[0].request.captures = [{ name: 'savedAt', path: '$.records[1].savedAt' }];
  verifyReferenceError(mismatchedCapture, contract());

  const interveningWrite = scenario();
  interveningWrite.steps.splice(1, 0, request('write', 'POST', 201, ['before_restart']));
  interveningWrite.steps[2].dependsOn = ['write'];
  verifyReferenceError(interveningWrite, contract());

  const writeAssertion = scenario();
  const writer = request('write', 'POST', 201, ['after_restart']);
  writer.request.assertions.push({ id: 'bad_write_value', op: 'jsonEquals', path: '$.savedAt', value: '${savedAt}' });
  writeAssertion.steps.push(writer);
  verifyReferenceError(writeAssertion, contract(), 'write', 'bad_write_value', '$.savedAt');
});

test('a documented validation rejection preserves the anchor only if the approved route allows that status', () => {
  const source = scenario();
  const rejection = request('rejection', 'POST', 422, ['before_restart']);
  rejection.request.body = { label: '' };
  source.steps.splice(1, 0, rejection);
  source.steps[2].dependsOn = [rejection.id];

  const { definition } = compileHttpValueReferences(source, contract([{ status: 422, message: '标签不能为空' }]));
  assert.deepEqual(definition.steps[1], rejection);
  assert.deepEqual(definition.steps[0].request.captures, [{ name: 'savedAt', path: valuePath }]);
  assert.deepEqual(definition.steps[3].request.assertions[1].value.records[0].savedAt, { $var: 'savedAt' });
  verifyReferenceError(source, contract());
  verifyReferenceError(source, contract([{ status: 400, message: '请求格式错误' }]));
});

test('placeholder-looking text in a documented string field remains an exact literal', () => {
  const definition = scenario();
  const expected = definition.steps[2].request.assertions[1].value;
  expected.records[0].savedAt = '2030-01-01T00:00:00.000Z';
  expected.records[0].label = '${savedAt}';
  const outcome = compileHttpValueReferences(definition, contract());
  assert.deepEqual(outcome.definition, definition);
  assert.deepEqual(outcome.conversions, []);
});
