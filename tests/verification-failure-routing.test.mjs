import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyVerificationFailure, guardVerificationRework } from '../lib/verification-failure-routing.mjs';

const scope = 'delivery-integration';
const mismatch = { id: 'signed-run-1', state: 'completed', outcome: 'mismatch' };

test('only an observed and referenced completed business mismatch routes to coding', () => {
  const checkIds = ['browser-late-task', 'browser-board', 'browser-board'];
  const failure = classifyVerificationFailure({ reason: 'observed_mismatch', scope, checkIds, evidence: mismatch });
  assert.deepEqual(failure, {
    scope, checkIds: ['browser-board', 'browser-late-task'], obligationIds: [], evidenceId: 'signed-run-1',
    category: 'functional_error', route: 'coding_repair', code: 'observed_business_mismatch',
  });
  checkIds.length = 0;
  assert.equal(failure.checkIds.length, 2);
  assert.ok(Object.isFrozen(failure) && Object.isFrozen(failure.checkIds) && Object.isFrozen(failure.obligationIds));

  for (const evidence of [{ ...mismatch, state: 'not_run' }, { state: 'completed', outcome: 'mismatch' }, { id: 'run-1', state: 'completed' }]) {
    const result = classifyVerificationFailure({ reason: 'observed_mismatch', scope, checkIds: ['browser-board'], evidence });
    assert.equal(result.route, 'retry_verification');
    assert.equal(result.code, 'verification_evidence_missing');
  }
  assert.equal(classifyVerificationFailure({ reason: 'observed_mismatch', scope, evidence: mismatch }).code, 'verification_evidence_missing');
});

test('coverage diagnostics and a declared unsupported operation route separately', () => {
  const coverage = classifyVerificationFailure({ reason: 'coverage_omission', scope, obligationIds: ['R-006-fresh-session'] });
  assert.equal(coverage.category, 'acceptance_omission');
  assert.equal(coverage.route, 'checklist_repair');
  assert.deepEqual(coverage.obligationIds, ['R-006-fresh-session']);
  assert.throws(() => classifyVerificationFailure({ reason: 'coverage_omission', scope, checkIds: ['edge-revisit'] }), /obligation ID/u);

  const tooling = classifyVerificationFailure({ reason: 'unsupported_operation', scope,
    evidence: { state: 'unsupported', operation: 'restartBrowser' } });
  assert.equal(tooling.category, 'tool_capability_missing');
  assert.equal(tooling.route, 'tooling_block');
  assert.equal(tooling.operation, 'restartBrowser');
  assert.equal(classifyVerificationFailure({ reason: 'unsupported_operation', scope,
    evidence: { state: 'error' } }).category, 'test_infrastructure_error');
});

test('runner errors are distinct from unconfirmed stopping and arbitrary prose cannot route', () => {
  const error = classifyVerificationFailure({ reason: 'run_error', scope, evidence: { state: 'error' } });
  assert.equal(error.code, 'verification_run_error');
  assert.equal(error.requiresSettlement, false);
  const pending = classifyVerificationFailure({ reason: 'observed_mismatch', scope, checkIds: ['browser-board'],
    evidence: { ...mismatch, state: 'unconfirmed' } });
  assert.equal(pending.code, 'verification_run_unconfirmed');
  assert.equal(pending.requiresSettlement, true);
  assert.throws(() => classifyVerificationFailure({ reason: 'could not verify the browser', scope }), /Invalid verification failure/u);
});

const snapshot = fields => ({ scope, ...fields });
const guard = (current, history, limits) => guardVerificationRework({ current, history, maxAttempts: 3, remainingBudget: 2, ...limits });

test('rework ignores new commit and receipt identifiers for unchanged scoped obligations', () => {
  const earlier = snapshot({ checkIds: ['b', 'a', 'a'], obligationIds: ['r-2'], candidateCommit: 'sha1', evidenceId: 'r1' });
  const current = snapshot({ checkIds: ['a', 'b'], obligationIds: ['r-2'], candidateCommit: 'sha2', evidenceId: 'r2' });
  const first = guard(earlier, []);
  const repeated = guard(current, [earlier, { ...earlier, scope: 'other-task' }]);
  assert.equal(first.code, 'rework_first_attempt');
  assert.deepEqual(repeated, { allowed: false, code: 'rework_no_progress', signature: first.signature, attempts: 1 });
  assert.ok(Object.isFrozen(repeated));
});

test('verified closures allow bounded rework and preserve existing unresolved and verified references', () => {
  const earlier = snapshot({ checkIds: ['a', 'b'], obligationIds: ['r-2', 'r-3'], verifiedCheckIds: ['prior-pass'] });
  const progress = snapshot({ checkIds: ['b'], obligationIds: ['r-3'], verifiedCheckIds: ['a'], verifiedObligationIds: ['r-2'] });
  assert.equal(guard(progress, [earlier]).code, 'rework_verified_progress');
  assert.equal(guard({ ...progress, obligationIds: [] }, [earlier]).code, 'rework_no_progress');
  assert.equal(guard({ ...progress, verifiedCheckIds: [] }, [earlier]).code, 'rework_no_progress');
  assert.equal(guard({ ...progress, checkIds: ['b', 'prior-pass'] }, [earlier]).code, 'rework_regression');
  assert.equal(guard(progress, [earlier], { maxAttempts: 1 }).code, 'rework_attempt_limit');
  assert.equal(guard(progress, [earlier], { remainingBudget: 0 }).code, 'rework_budget_exhausted');
  assert.throws(() => guard({ ...progress, verifiedCheckIds: ['b'] }, [earlier]), /unresolved and verified/u);
});

test('guard skips rework for resolved scope and deduplicates a no-evidence infrastructure retry', () => {
  assert.equal(guard(snapshot({ verifiedCheckIds: ['a'] }), []).code, 'verification_resolved');
  const unavailable = snapshot({ code: 'verification_run_error' });
  assert.equal(guard(unavailable, []).allowed, true);
  assert.equal(guard(unavailable, [unavailable]).code, 'rework_no_progress');
  assert.throws(() => guard(unavailable, [], { remainingBudget: -1 }), /budget or history/u);
});
