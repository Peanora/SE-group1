import test from 'node:test';
import assert from 'node:assert/strict';
import { captureRequirements } from '../lib/agentic/spec/intake.mjs';
import { requiresBrowserChannel } from '../lib/agentic/nfr-matrix-verification.mjs';
import {
  buildFrozenCrossModuleContract,
  evaluateDesignEvidenceFeasibility,
} from '../lib/agentic/design-review.mjs';
import { classifyMatrixGapRemediation } from '../lib/agentic/acceptance/matrix-gap.mjs';
import { buildR3BorrowingDeskMatrixFixture } from './fixtures/complex-delivery-fixtures.mjs';

test('R3/Card 06: unnumbered supplementary paragraphs are preserved alongside numbered REQ items', () => {
  const raw = [
    '# 器材借用台',
    '',
    'REQ-001: 管理员可以登记器材并保证编号唯一。',
    '',
    '归还规则补充：已领用的器材必须由管理员确认归还后才可释放给下一次预约，且历史记录不可删除。',
  ].join('\n');
  const captured = captureRequirements(raw);
  assert.equal(captured.prd.inScope.length, 2);
  assert.equal(captured.prd.inScope[0].originalReqId, 'REQ-001');
  assert.match(captured.prd.inScope[1].requirement, /归还规则补充/u);
  assert.equal(captured.prd.inScope[1].sourceIds.length, 1);
});

test('R3/Card 06: paraphrasing and server visibility wording do not falsely demand browser channel while real UI clicks still do', () => {
  const fixture = buildR3BorrowingDeskMatrixFixture();

  // Original & paraphrase both map to HTTP (not browser)
  assert.equal(requiresBrowserChannel(fixture.nfrConcurrencyOriginal), false);
  assert.equal(requiresBrowserChannel(fixture.nfrConcurrencyParaphrase), false);

  // "提交互斥" must not trigger "交互"
  assert.equal(requiresBrowserChannel({
    id: 'NFR-010',
    category: 'reliability',
    requirement: '数据库保证提交互斥，避免并发覆盖。',
    testableClause: '数据库保证提交互斥。',
  }), false);

  // Server-side permission filtering of data row visibility must not trigger browser channel
  assert.equal(requiresBrowserChannel(fixture.nfrServerVisibility), false);

  // Genuine UI click requirement STILL strictly requires browser evidence
  assert.equal(requiresBrowserChannel(fixture.nfrRealClickRequirement), true);

  // Explicit frozen channel overrides regex heuristic
  assert.equal(requiresBrowserChannel({ ...fixture.nfrRealClickRequirement, requiredChannel: 'http' }), false);
  assert.equal(requiresBrowserChannel({ ...fixture.nfrConcurrencyOriginal, requiredChannel: 'browser' }), true);
});

test('R3/Card 06 & Card 09: design-time feasibility catches unsatisfiable channels before coding and matrix gaps route to revise_test_plan', () => {
  const fixture = buildR3BorrowingDeskMatrixFixture();
  const spec = {
    requirements: [
      { id: 'REQ-001', title: '预约抢最后一名额', description: '两名会员并发预约扣减余额与名额' },
    ],
    apiRoutes: ['GET /healthz', 'POST /api/auth/login', 'POST /api/reservations', 'GET /api/schedules'],
    nonFunctionalRequirements: [fixture.nfrRealClickRequirement],
  };

  // Test plan only schedules an API row for a browser-required NFR -> caught BEFORE coding!
  const unsatisfiablePlan = {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '并发预约' },
      { id: 'TM-007', reqId: 'NFR-007', viewport: 'api', inputType: 'positive', scenario: '接口取消预约' },
    ],
  };
  const preflightBad = evaluateDesignEvidenceFeasibility({ spec, testPlan: unsatisfiablePlan });
  assert.equal(preflightBad.ok, false);
  assert.ok(preflightBad.findings.some(f => f.code === 'channel_unsatisfiable' && f.target === 'NFR-007'));

  // Same unsatisfiable plan at acceptance routes remediation to 'revise_test_plan' (never coder!)
  const remediations = classifyMatrixGapRemediation({
    spec,
    testPlan: unsatisfiablePlan,
    candidateCommit: fixture.candidateCommit,
    sourceHash: fixture.sourceHash,
    execution: {
      http: {
        ok: true,
        cases: [
          { name: '[REQ-001][TM-001] 并发预约', passed: true, recordedRequests: 2, requestLog: [{ method: 'POST', path: '/api/reservations', status: 201 }] },
          { name: '[NFR-007][TM-007] 接口取消预约', passed: true, recordedRequests: 1, requestLog: [{ method: 'DELETE', path: '/api/reservations/1', status: 200 }] },
        ],
      },
      browserSuite: { ok: true, cases: [] },
    },
  });
  const nfrGap = remediations.find(r => r.id === 'NFR-007');
  assert.equal(nfrGap?.remediation, 'revise_test_plan');

  // Adding desktop row satisfies design-time feasibility and freezes cross-module contract
  const satisfiablePlan = {
    testMatrix: [
      ...unsatisfiablePlan.testMatrix,
      { id: 'TM-008', reqId: 'NFR-007', viewport: 'desktop', inputType: 'positive', scenario: '页面点击取消按钮后列表移除' },
    ],
  };
  const preflightOk = evaluateDesignEvidenceFeasibility({ spec, testPlan: satisfiablePlan });
  assert.equal(preflightOk.ok, true);

  const contract = buildFrozenCrossModuleContract({ spec, testPlan: satisfiablePlan });
  assert.equal(contract.frozen, true);
  assert.equal(contract.errorCodeMap.missingField, 400);
  assert.equal(contract.errorCodeMap.invalidCredentials, 401);
  assert.equal(contract.errorCodeMap.forbidden, 403);
  assert.ok(contract.sharedEntities.some(e => e.name === 'seats_remaining'));
  assert.ok(contract.sharedEntities.some(e => e.name === 'member_balance'));
});
