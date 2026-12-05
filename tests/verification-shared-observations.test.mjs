import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSharedBrowserObservations } from '../lib/verification-shared-observations.mjs';
import { inspectVerificationBehaviorCoverage } from '../lib/verification-behavior-coverage.mjs';
import { verificationBehaviorScenarios } from '../lib/verification-behavior-witnesses.mjs';

function draft() {
  return { steps: [], browser: { version: 1, sessions: ['visitor'], groups: [{ id: 'flow', sessions: ['visitor'] }], steps: [
    { id: 'open', session: 'visitor', op: 'goto', path: '/', requirementIds: ['R'] },
    { id: 'result', session: 'visitor', op: 'text', testId: 'result', value: 'Exact expected', requirementIds: ['R'] },
  ] }, behaviorCoverage: { requirements: [{ id: 'R', behaviors: ['R-B1', 'R-B2'].map(id => ({ id, kind: 'browser', description: id })) }],
    mappings: ['R-B1', 'R-B2'].map(behaviorId => ({ behaviorId, scenarioId: 'flow', operationStepIds: ['open'], assertionStepIds: ['result'] })) } };
}
test('shared references become distinct executable checks, preserving original steps and exact expectations', () => {
  const original = draft(), before = structuredClone(original), result = compileSharedBrowserObservations(original);
  assert.deepEqual(original, before); assert.equal(result.corrections.length, 1);
  assert.deepEqual(result.proposal.browser.steps.slice(0, 2), original.browser.steps);
  const added = result.proposal.browser.steps[2];
  assert.deepEqual({ ...added, id: 'result' }, original.browser.steps[1]);
  assert.notEqual(added.id, 'result'); assert.deepEqual(result.proposal.behaviorCoverage.mappings[1].assertionStepIds, [added.id]);
  assert.equal(inspectVerificationBehaviorCoverage({ requirements: original.behaviorCoverage.requirements,
    scenarios: verificationBehaviorScenarios(result.proposal), mappings: result.proposal.behaviorCoverage.mappings }).passed, true);
  assert.equal(compileSharedBrowserObservations(result.proposal), null);
});
test('cannot reinterpret wrong ownership, missing checks, ordering or role errors', () => {
  for (const mutate of [p => p.browser.steps[1].requirementIds = ['OTHER'],
    p => p.behaviorCoverage.mappings[1].assertionStepIds = ['missing'],
    p => p.behaviorCoverage.mappings[1].operationStepIds = ['result'],
    p => p.browser.steps.reverse(), p => p.browser.steps[1].op = 'click']) {
    const p = draft(); mutate(p); assert.equal(compileSharedBrowserObservations(p), null);
  }
});
test('does not exceed group budgets or reuse IDs; near-limit expansion is rejected', () => {
  const p = draft();
  p.browser.steps[0].id = 'behavior-observation-1';
  p.behaviorCoverage.mappings.forEach(m => m.operationStepIds = ['behavior-observation-1']);
  assert.equal(compileSharedBrowserObservations(p).corrections[0].addedStepId, 'behavior-observation-2');
  for(let n=0;n<58;n++)p.browser.steps.push({...p.browser.steps[1],id:`extra-${n}`});
  assert.equal(compileSharedBrowserObservations(p), null);
});
