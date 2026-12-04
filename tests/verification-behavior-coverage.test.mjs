import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectVerificationBehaviorCoverage, normalizeVerificationBehaviors } from '../lib/verification-behavior-coverage.mjs';

const scenarioStep = (id, role, sessionId = 'visitor', requirementIds = ['R-100']) => ({ id, role, sessionId, requirementIds });

function fixture() {
  const input = {
    requirements: [
      { id: 'R-100', behaviors: [
        { id: 'R-100-B1', kind: 'browser', description: 'Searching for a missing item shows its empty state.' },
        { id: 'R-100-B2', kind: 'browser', description: 'Clearing search restores the item listing.' },
      ] },
      { id: 'R-200', behaviors: [
        { id: 'R-200-B1', kind: 'http', description: 'Creating an item returns its persisted label.' },
      ] },
    ],
    scenarios: [
      { id: 'search', kind: 'browser', steps: [
        scenarioStep('type-search', 'operation'), scenarioStep('empty-visible', 'assertion'),
        scenarioStep('clear-search', 'operation'), scenarioStep('items-restored', 'assertion'),
      ] },
      { id: 'catalog-api', kind: 'http', steps: [
        scenarioStep('create-item', 'operation', 'default', ['R-200']),
        scenarioStep('CREATED_LABEL', 'assertion', 'default', ['R-200']),
      ] },
    ],
    mappings: [
      { behaviorId: 'R-100-B1', scenarioId: 'search', operationStepIds: ['type-search'], assertionStepIds: ['empty-visible'] },
      { behaviorId: 'R-100-B2', scenarioId: 'search', operationStepIds: ['clear-search'], assertionStepIds: ['items-restored'] },
      { behaviorId: 'R-200-B1', scenarioId: 'catalog-api', operationStepIds: ['create-item'], assertionStepIds: ['CREATED_LABEL'] },
    ],
  };
  return input;
}

test('accepts separate browser actions and assertions, and an actual HTTP assertion after its request', () => {
  const input = fixture();
  assert.deepEqual(inspectVerificationBehaviorCoverage(input), {
    passed: true, code: null, covered: ['R-100-B1', 'R-100-B2', 'R-200-B1'], missing: [], issues: [],
  });
  const normalized = normalizeVerificationBehaviors(input.requirements);
  assert.ok(Object.isFrozen(normalized[0].behaviors[0]));
});

test('does not replace mandatory behavior coverage with requirement tags', () => {
  const input = fixture();
  input.mappings.splice(1, 1);
  const result = inspectVerificationBehaviorCoverage(input);
  assert.equal(result.passed, false);
  assert.equal(result.code, 'behavior_coverage_missing');
  assert.deepEqual(result.missing, ['R-100-B2']);
  assert.deepEqual(result.covered, ['R-100-B1', 'R-200-B1']);
});

test('one behavior may have executable proof in multiple independent browser groups', () => {
  const input = fixture();
  input.scenarios.push({ id: 'alternate-search', kind: 'browser', steps: [
    scenarioStep('type-search', 'operation', 'new-visitor'), scenarioStep('empty-visible', 'assertion', 'new-visitor'),
  ] });
  input.mappings.push({ ...input.mappings[0], scenarioId: 'alternate-search' });
  assert.equal(inspectVerificationBehaviorCoverage(input).passed, true);
});

test('mixed interface requirements can prove an HTTP-specific behavior through HTTP', () => {
  const input = fixture();
  input.requirements[0].behaviors[0].kind = 'either';
  input.scenarios[1].steps.push(scenarioStep('lookup', 'operation', 'default'), scenarioStep('lookup-result', 'assertion', 'default'));
  input.mappings[0] = { behaviorId: 'R-100-B1', scenarioId: 'catalog-api', operationStepIds: ['lookup'], assertionStepIds: ['lookup-result'] };
  assert.equal(inspectVerificationBehaviorCoverage(input).passed, true);
  input.scenarios[1].steps.pop();
  assert.deepEqual(inspectVerificationBehaviorCoverage(input).missing, ['R-100-B1']);
});

test('an operation may support two behaviors with distinct actual result assertions', () => {
  const input = fixture();
  input.mappings[1].operationStepIds = ['type-search', 'clear-search'];
  assert.equal(inspectVerificationBehaviorCoverage(input).passed, true);
});

test('rejects cloning one assertion across distinct behaviors carrying the same requirement ID', () => {
  const input = fixture();
  input.mappings[1].operationStepIds = ['type-search'];
  input.mappings[1].assertionStepIds = ['empty-visible'];
  const result = inspectVerificationBehaviorCoverage(input);
  assert.equal(result.passed, false);
  assert.deepEqual(result.missing, ['R-100-B1', 'R-100-B2']);
  assert.deepEqual(result.issues, [{ code: 'shared_assertion', scenarioId: 'search', stepId: 'empty-visible', behaviorIds: ['R-100-B1', 'R-100-B2'] }]);
});

for (const [name, expected, inject] of [
  ['a nonexistent executable step', 'unknown_step', input => { input.mappings[0].operationStepIds = ['fragment-made-up']; }],
  ['the same operation and assertion ID', 'same_operation_and_assertion', input => { input.mappings[0].assertionStepIds = ['type-search']; }],
  ['an operation mislabeled as an assertion', 'wrong_step_role', input => { input.mappings[0].assertionStepIds = ['clear-search']; }],
  ['an assertion tagged for a different requirement', 'wrong_requirement', input => { input.scenarios[0].steps[1].requirementIds = ['R-200']; }],
  ['an assertion from a different session', 'different_sessions', input => { input.scenarios[0].steps[1].sessionId = 'reviewer'; }],
  ['an assertion executed before its operation', 'assertion_before_operation', input => { input.scenarios[0].steps.reverse(); }],
  ['a different kind of scenario', 'wrong_scenario_kind', input => { input.mappings[0].scenarioId = 'catalog-api'; }],
  ['a different browser scenario group', 'unknown_step', input => {
    input.scenarios.push({ id: 'search-second', kind: 'browser', steps: [scenarioStep('empty-visible', 'assertion')] });
    input.mappings[0].scenarioId = 'search-second';
  }],
  ['a missing result assertion', 'missing_or_invalid_step_references', input => { input.mappings[0].assertionStepIds = []; }],
  ['a reference to an unpublished behavior', 'unknown_behavior', input => { input.mappings[0].behaviorId = 'R-100-B9'; }],
]) {
  test(`rejects ${name}`, () => {
    const input = fixture();
    inject(input);
    const result = inspectVerificationBehaviorCoverage(input);
    assert.equal(result.passed, false);
    assert.equal(result.code, 'behavior_coverage_missing');
    assert.ok(result.issues.some(issue => issue.code === expected));
    assert.ok(result.missing.includes('R-100-B1'));
  });
}

test('invalid or empty approved behavior definitions cannot become a vacuously passing manifest', () => {
  const input = fixture();
  assert.throws(() => inspectVerificationBehaviorCoverage({ ...input, requirements: [] }), { code: 'invalid_behavior_definition' });
  input.requirements[0].behaviors.push(input.requirements[0].behaviors[0]);
  assert.throws(() => inspectVerificationBehaviorCoverage(input), { code: 'invalid_behavior_definition' });
});
