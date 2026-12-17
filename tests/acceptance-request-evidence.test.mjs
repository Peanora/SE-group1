import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diagnoseFailedHttpCase,
  diagnoseHttpSuiteFailures,
  evaluateConcurrencyInvariant,
  evaluateNarrowScreenOcclusion,
  inspectAuthSetupContradictions,
} from '../lib/agentic/acceptance/request-diagnostics.mjs';
import { HARNESS_SOURCE } from '../lib/agentic/acceptance/harness-source.mjs';
import { verifyBehavior } from '../lib/agentic/reports/behavior-evidence.mjs';
import {
  buildR2ReadbackAuthFixture,
  buildR5ConcurrencyLastSeatFixture,
} from './fixtures/complex-delivery-fixtures.mjs';

test('R2: detects contradictory positive login credentials without exposing secret values', () => {
  const fixture = buildR2ReadbackAuthFixture();
  const check = inspectAuthSetupContradictions(fixture.inconsistentScript);
  assert.equal(check.ok, false);
  assert.equal(check.contradictions.length, 1);
  assert.equal(check.contradictions[0].principal, 'member_a');
  assert.equal(check.contradictions[0].distinctCredentialCount, 2);
  assert.doesNotMatch(JSON.stringify(check), /fixture_value_one|fixture_value_two/u);
});

test('R2: locates missing auth on readback GET vs real authenticated 401 vs intentional anonymous 401', () => {
  const fixture = buildR2ReadbackAuthFixture();

  // 1) POST 201 + POST 400 followed by unauthenticated GET /api/schedules -> 401 routes to verification
  const readbackDiag = diagnoseFailedHttpCase(
    { name: '[TM-002] 并发预约抢最后一席', passed: false, requestLog: fixture.readbackMissingAuthSteps },
    { name: '[TM-002] 并发预约抢最后一席', message: 'Expected values to be strictly equal: 401 !== 200' },
  );
  assert.equal(readbackDiag.ownership, 'verification');
  assert.equal(readbackDiag.reasonCode, 'missing_auth_on_readback');
  assert.equal(readbackDiag.failingStepIndex, 6);
  assert.equal(readbackDiag.failingStep.method, 'GET');
  assert.equal(readbackDiag.failingStep.path, '/api/schedules');
  assert.equal(readbackDiag.failingStep.hasAuth, false);

  // 2) Authenticated session still gets 401 -> routes to application
  const appDiag = diagnoseFailedHttpCase(
    { name: '[TM-002] 合法会员查询课表', passed: false, requestLog: fixture.authenticatedRejectedSteps },
    { name: '[TM-002] 合法会员查询课表', message: 'Expected 200, received 401' },
  );
  assert.equal(appDiag.ownership, 'application');
  assert.equal(appDiag.reasonCode, 'authenticated_request_rejected');
  assert.equal(appDiag.failingStep.hasAuth, true);

  // 3) Intentional anonymous 401 negative test that passed remains passed
  const anonDiag = diagnoseFailedHttpCase(
    { name: '[TM-003] 匿名访问受保护接口返回 401', passed: true, requestLog: fixture.intentionalAnonymous401Steps },
    null,
  );
  assert.equal(anonDiag.passed, true);
  assert.equal(anonDiag.ownership, null);

  // 4) Zero business requests executed cannot be labeled as business failure
  const emptyDiag = diagnoseFailedHttpCase(
    { name: '[TM-004] 未发出请求的失败', passed: false, requestLog: [] },
    { name: '[TM-004] 未发出请求的失败', message: 'AssertionError' },
  );
  assert.equal(emptyDiag.businessActionReached, false);
  assert.equal(emptyDiag.ownership, 'needs_triage');

  // 5) Suite-level diagnostics combines script auth contradictions and step-level failure diagnostics
  const suiteDiag = diagnoseHttpSuiteFailures(
    {
      cases: [{ name: '[TM-002] 并发预约抢最后一席', passed: false, requestLog: fixture.readbackMissingAuthSteps }],
      failures: [{ name: '[TM-002] 并发预约抢最后一席', message: '401 !== 200' }],
    },
    { scriptCode: fixture.inconsistentScript },
  );
  assert.equal(suiteDiag.authContradictions.length, 1);
  assert.equal(suiteDiag.caseDiagnostics.length, 1);
});

test('R5: concurrency invariant catches serial-only, overbooking, wrong deduction, and lost restart persistence', () => {
  const fixture = buildR5ConcurrencyLastSeatFixture();

  const serial = evaluateConcurrencyInvariant(fixture.cases.serialOnly);
  assert.equal(serial.ok, false);
  assert.equal(serial.status, 'unverified_concurrency');

  const overbook = evaluateConcurrencyInvariant(fixture.cases.bothSucceeded);
  assert.equal(overbook.ok, false);
  assert.equal(overbook.status, 'business_failed');

  const wrongCharge = evaluateConcurrencyInvariant(fixture.cases.failedMemberCharged);
  assert.equal(wrongCharge.ok, false);
  assert.equal(wrongCharge.status, 'business_failed');

  const lostRestart = evaluateConcurrencyInvariant(fixture.cases.lostAfterRestart);
  assert.equal(lostRestart.ok, false);
  assert.equal(lostRestart.status, 'business_failed');

  const valid = evaluateConcurrencyInvariant(fixture.cases.validImplementation);
  assert.equal(valid.ok, true);
  assert.equal(valid.status, 'verified');

  // Paraphrased concurrency wording also requires overlapping writes in verifyBehavior
  const row = {
    scenario: '两名会员同一时刻争抢最后一个名额',
    expectedResult: '仅一人成功，另一人返回 400',
  };
  const noOverlap = verifyBehavior(
    { status: 'verified', reason: '' },
    row,
    'http',
    [{ requestLog: [{ method: 'POST', path: '/api/reservations', status: 201 }, { method: 'POST', path: '/api/reservations', status: 400 }], observations: { statuses: { 201: 1, 400: 1 }, concurrentWrites: false } }],
  );
  assert.equal(noOverlap.status, 'untested');
  assert.match(noOverlap.reason, /时间重叠的写请求/u);
});

test('Harness records step phase/hasAuth/principalAlias and narrow-screen occlusion check flags covered controls', () => {
  assert.match(HARNESS_SOURCE, /createSessionClient/u);
  assert.match(HARNESS_SOURCE, /hasAuth:\s*Boolean/u);
  assert.match(HARNESS_SOURCE, /stepIndex/u);

  const occluded = evaluateNarrowScreenOcclusion({
    viewportWidth: 390,
    targetSelector: '#cancel-booking-btn',
    centerHitMatchesTarget: false,
    blockingElement: '.workspace-banner',
    clickablePoints: 27,
    totalSamplePoints: 81,
  });
  assert.equal(occluded.ok, false);
  assert.match(occluded.reason, /workspace-banner/u);

  const clean = evaluateNarrowScreenOcclusion({
    viewportWidth: 1360,
    targetSelector: '#cancel-booking-btn',
    centerHitMatchesTarget: true,
    clickablePoints: 81,
    totalSamplePoints: 81,
  });
  assert.equal(clean.ok, true);
});
