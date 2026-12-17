import test from 'node:test';
import assert from 'node:assert/strict';
import { decideReview } from '../lib/agentic/review/decision.mjs';
import { buildR2ReadbackAuthFixture } from './fixtures/complex-delivery-fixtures.mjs';

test('R2: POST 201/400 followed by unauthenticated GET 401 routes to verification instead of rework_code', () => {
  const fixture = buildR2ReadbackAuthFixture();
  const outcome = decideReview({
    attempt: 1,
    complete: true,
    normalizedIssues: [],
    executionResult: {
      allPassed: false,
      http: {
        ok: false,
        cases: [{ name: '[TM-002] 并发预约抢最后一席', passed: false, requestLog: fixture.readbackMissingAuthSteps }],
        failures: [{ name: '[TM-002] 并发预约抢最后一席', message: 'Expected values to be strictly equal: 401 !== 200' }],
      },
      browserSuite: { ok: true, failures: [] },
    },
  });
  assert.equal(outcome.verdict, 'fail');
  assert.equal(outcome.routing, 'reverify_same_candidate');
  assert.equal(outcome.blockingCodeDefects.length, 0);
  assert.equal(outcome.blockingVerificationGaps.length, 1);
  assert.equal(outcome.blockingVerificationGaps[0].ownership, 'verification');
  assert.equal(outcome.blockingVerificationGaps[0].stepIndex, 6);
});

test('R2: authenticated session still getting 401 routes to application rework_code', () => {
  const fixture = buildR2ReadbackAuthFixture();
  const outcome = decideReview({
    attempt: 1,
    complete: true,
    normalizedIssues: [],
    executionResult: {
      allPassed: false,
      http: {
        ok: false,
        cases: [{ name: '[TM-002] 合法会员查询课表', passed: false, requestLog: fixture.authenticatedRejectedSteps }],
        failures: [{ name: '[TM-002] 合法会员查询课表', message: 'Expected 200, received 401' }],
      },
      browserSuite: { ok: true, failures: [] },
    },
  });
  assert.equal(outcome.verdict, 'fail');
  assert.equal(outcome.routing, 'rework_code');
  assert.equal(outcome.blockingCodeDefects.length, 1);
  assert.equal(outcome.blockingCodeDefects[0].ownership, 'application');
});

test('R2: script auth error + real business defect coexisting keeps BOTH issues', () => {
  const fixture = buildR2ReadbackAuthFixture();
  const outcome = decideReview({
    attempt: 1,
    complete: true,
    httpTestCode: fixture.inconsistentScript,
    normalizedIssues: [
      {
        severity: 'blocking',
        category: 'code_defect',
        key: 'double_deduction',
        title: '失败方会员余额被错误扣减',
        target: 'src/reservations.mjs',
      },
    ],
    executionResult: {
      allPassed: false,
      http: {
        ok: false,
        cases: [{ name: '[TM-002] 并发预约抢最后一席', passed: false, requestLog: fixture.readbackMissingAuthSteps }],
        failures: [{ name: '[TM-002] 并发预约抢最后一席', message: '401 !== 200' }],
      },
      browserSuite: { ok: true, failures: [] },
    },
  });
  assert.equal(outcome.verdict, 'fail');
  assert.equal(outcome.blockingCodeDefects.length, 1);
  assert.ok(outcome.blockingVerificationGaps.length >= 2);
  assert.equal(outcome.triageSummary.authContradictions.length, 1);
});

test('Environment failures, contract conflicts, and missing-evidence failures block delivery without misrouting to coder', () => {
  const envOut = decideReview({
    attempt: 1,
    complete: true,
    normalizedIssues: [],
    executionResult: {
      allPassed: false,
      http: {
        ok: false,
        cases: [{ name: 'runner', passed: false, requestLog: [] }],
        failures: [{ name: 'runner', message: 'connect ECONNREFUSED 127.0.0.1:4321' }],
      },
      browserSuite: { ok: true, failures: [] },
    },
  });
  assert.equal(envOut.verdict, 'fail');
  assert.equal(envOut.routing, 'hold_environment');
  assert.equal(envOut.blockingEnvironmentFaults.length, 1);

  const contractOut = decideReview({
    attempt: 1,
    complete: true,
    normalizedIssues: [{
      severity: 'blocking',
      category: 'contract_conflict',
      ownership: 'contract_conflict',
      key: 'error_code_400_vs_401',
      title: '错误密码返回码两层测试冲突',
      target: 'src/auth.mjs',
    }],
    executionResult: {
      allPassed: false,
      http: { ok: false, cases: [], failures: [{ name: 'login', message: '401 !== 400' }] },
      browserSuite: { ok: true, failures: [] },
    },
  });
  assert.equal(contractOut.verdict, 'fail');
  assert.equal(contractOut.routing, 'hold_contract');
  assert.equal(contractOut.blockingContractConflicts.length, 1);

  const triageOut = decideReview({
    attempt: 1,
    complete: true,
    normalizedIssues: [],
    executionResult: {
      allPassed: false,
      http: {
        ok: false,
        cases: [{ name: '[TM-009] 未发请求断言失败', passed: false, requestLog: [] }],
        failures: [{ name: '[TM-009] 未发请求断言失败', message: 'AssertionError: setup helper returned null' }],
      },
      browserSuite: { ok: true, failures: [] },
    },
  });
  assert.equal(triageOut.verdict, 'fail');
  assert.equal(triageOut.routing, 'needs_triage');
  assert.equal(triageOut.blockingCodeDefects.length, 0);
  assert.equal(triageOut.blockingTriageIssues.length, 1);
});
