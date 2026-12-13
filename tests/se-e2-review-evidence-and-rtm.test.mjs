import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDeliverySummary,
  buildDiagnosticItems,
  buildIntegrationTestReport,
  buildRtmMatrix,
} from '../lib/agentic/reports.mjs';
import { extractReviewBlockingIssues } from '../lib/agentic/reports/matrix-verification.mjs';
import { appendNfrRowsToRtm } from '../lib/agentic/design-review.mjs';

const OK_RELEASE = {
  status: 'checks_passed',
  sourceUnchanged: true,
  terminationConfirmed: true,
  coldStart: { passed: true, skipped: false, terminationConfirmed: true, httpStatus: 200 },
  http: { ok: true, passed: 2, failed: 0 },
  browserSuite: { ok: true, passed: 1, failed: 0 },
};

test('SE-E2-1: legacy review issues missing severity and explicit verification gaps route to e2e_test while advisory/doc stay non-blocking', () => {
  // Exact audit counterexample
  const auditCounterexample = buildDiagnosticItems({
    status: 'failed',
    phase: 'acceptance',
    attempts: [{
      routing: 'stalled',
      review: {
        verdict: 'fail',
        issues: [{ category: 'verification_gap', title: 'Lack of E2E case', target: 'browser' }],
      },
    }],
  });
  assert.equal(auditCounterexample.length, 1);
  assert.equal(auditCounterexample[0].stageId, 'review');
  assert.equal(auditCounterexample[0].attribution, 'test_gap');
  assert.equal(auditCounterexample[0].recommendedRetryNode, 'e2e_test');
  assert.deepEqual(auditCounterexample[0].blastRadius, ['review', 'release']);
  assert.match(auditCounterexample[0].title, /Lack of E2E case/u);

  // Explicit verification_gap without verdict or severity still routes to e2e_test (generic target falls back to title)
  const gapWithoutVerdict = buildDiagnosticItems({
    status: 'failed',
    phase: 'acceptance',
    attempts: [{
      review: {
        issues: [{ category: 'verification_gap', title: '补充桌面端筛选交互端到端用例', target: 'acceptance' }],
      },
    }],
  });
  assert.equal(gapWithoutVerdict.length, 1);
  assert.equal(gapWithoutVerdict[0].attribution, 'test_gap');
  assert.equal(gapWithoutVerdict[0].recommendedRetryNode, 'e2e_test');

  // Historical failed verdicts ('failed', 'blocked', 'rejected') without severity remain blocking
  for (const verdict of ['failed', 'blocked', 'rejected']) {
    const extracted = extractReviewBlockingIssues({
      verdict,
      issues: [
        { category: 'code_defect', title: 'Missing auth check', target: 'src/auth.mjs' },
        { category: 'verification_gap', title: 'Missing API 401 test', target: 'http.test.mjs' },
        { category: 'documentation_evidence', title: 'Update README', severity: 'blocking' },
        { category: 'verification_gap', severity: 'advisory', title: 'Optional extra E2E', target: 'browser' },
        { category: 'code_defect', level: 'detail', title: 'Naming nitpick' },
        { category: 'code_defect', level: 'minor', title: 'Formatting hint' },
        { category: 'code_defect', blocking: false, title: 'Non-blocking note' },
      ],
    });
    assert.equal(extracted.all.length, 2, `verdict=${verdict} should retain only real blocking issues`);
    assert.equal(extracted.codeDefects.length, 1);
    assert.equal(extracted.verificationGaps.length, 1);
  }

  // Review with ONLY advisory / documentation issues must produce zero blocking diagnostics
  const advisoryOnly = buildDiagnosticItems({
    status: 'failed',
    phase: 'acceptance',
    attempts: [{
      routing: 'stalled',
      review: {
        verdict: 'fail',
        advisories: [{ key: 'adv-1', title: 'Consider helper refactor' }],
        issues: [
          { key: 'adv-1', category: 'code_defect', title: 'Consider helper refactor' },
          { category: 'verification_gap', severity: 'advisory', title: 'Nice-to-have E2E', target: 'browser' },
          { category: 'documentation_evidence', title: 'Add changelog entry' },
        ],
      },
    }],
  });
  assert.deepEqual(advisoryOnly, []);

  // Positive control: passing review with untyped legacy note must NOT become blocking
  const passingLegacy = extractReviewBlockingIssues({
    verdict: 'pass',
    openBlockingIssues: 0,
    issues: [{ title: 'Implementation looks clean' }],
  });
  assert.deepEqual(passingLegacy.all, []);

  // Negative control: explicit verification_gap even on a stale verdict:'pass' still blocks review gate
  const reportWithExplicitGap = buildIntegrationTestReport({
    spec: { title: 'Demo' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
      http: { passed: 2, failed: 0 },
      browser: { passed: 1, failed: 0 },
      review: {
        verdict: 'pass',
        openBlockingIssues: 0,
        issues: [{ category: 'verification_gap', title: 'Lack of E2E case', target: 'browser' }],
      },
    }],
    releaseVerification: OK_RELEASE,
  });
  assert.equal(reportWithExplicitGap.exitCriteria.no_blocking_review, false);
  assert.equal(reportWithExplicitGap.overallPassed, false);
});

test('SE-E2-2: verification gap followed by budget interruption explains chronology without blaming current round code', () => {
  const tokenBudgetError = 'Exceeded delivery input token budget (901868 > 900000).';
  const nodeTraces = {
    coding: { nodeId: 'coding', status: 'passed', attempt: 1, summary: '自测 6/6 通过' },
    api_test: {
      nodeId: 'api_test',
      status: 'passed',
      attempt: 1,
      finishedAt: '2026-12-10T10:05:00.000Z',
      summary: 'HTTP 6 通过 / 0 失败',
      testSuite: { passed: 6, failed: 0, skipped: false },
    },
    e2e_test: {
      nodeId: 'e2e_test',
      status: 'failed',
      attempt: 2,
      startedAt: '2026-12-10T10:12:00.000Z',
      finishedAt: '2026-12-10T10:14:00.000Z',
      summary: tokenBudgetError,
      testSuite: { passed: 3, failed: 0, skipped: false },
    },
    review: {
      nodeId: 'review',
      status: 'failed',
      attempt: 1,
      finishedAt: '2026-12-10T10:09:00.000Z',
      summary: '审查裁决：fail → reverify_same_candidate（阻塞 1 项，建议 0 项）',
      reviewSeats: {
        verdict: 'fail',
        routing: 'reverify_same_candidate',
        openBlockingIssues: 1,
        seats: [{
          seatId: 'review',
          verdict: 'fail',
          blockingCount: 1,
          issues: [{ sev: 'Sev2', title: '补充空状态与筛选交互端到端用例' }],
        }],
      },
    },
    release: { nodeId: 'release', status: 'pending', attempt: 0, summary: '' },
  };

  // Case A: attempts contains round-1 gap + round-2 budget halt (even with phase:'error' or 'acceptance')
  for (const phase of ['acceptance', 'error', 'e2e_test']) {
    const summary = buildDeliverySummary({
      status: 'failed',
      phase,
      error: tokenBudgetError,
      errorCode: 'token_budget_exceeded',
      spec: { title: 'Task App' },
      nodeTraces,
      attempts: [{
        attemptId: 'attempt-1',
        routing: 'reverify_same_candidate',
        http: { passed: 6, failed: 0, failures: [] },
        browser: { passed: 3, failed: 0, skipped: false, failures: [] },
        review: {
          verdict: 'fail',
          routing: 'reverify_same_candidate',
          issues: [{ category: 'verification_gap', title: 'Lack of E2E case', target: 'browser' }],
        },
      }],
    });

    assert.equal(summary.interruption.currentStage, 'e2e_test', `phase=${phase} must resolve to e2e_test`);
    assert.equal(summary.interruption.reasonKind, 'token_budget');
    assert.equal(summary.interruption.isBudgetInterruption, true);
    assert.equal(summary.interruption.priorReview.isPriorRound, true);
    assert.equal(summary.interruption.priorReview.isVerificationGapOnly, true);
    assert.deepEqual(
      summary.interruption.timeline.map(e => e.kind),
      ['prior_passed', 'prior_review_gap', 'interruption'],
    );

    assert.equal(summary.diagnostics.length, 2);
    assert.equal(summary.diagnostics[0].stageId, 'review');
    assert.equal(summary.diagnostics[0].attribution, 'test_gap');
    assert.equal(summary.diagnostics[0].isPriorRound, true);
    assert.equal(summary.diagnostics[0].recommendedRetryNode, 'e2e_test');
    assert.match(summary.diagnostics[0].actual, /非本轮代码失败/u);

    assert.equal(summary.diagnostics[1].stageId, 'e2e_test');
    assert.equal(summary.diagnostics[1].attribution, 'budget_exceeded');
    assert.equal(summary.diagnostics[1].recommendedRetryNode, 'e2e_test');
    assert.match(summary.diagnostics[1].actual, /先在上一轮审查发现验证缺口.*随后在阶段 e2e_test/u);

    assert.ok(summary.diagnostics.every(d => d.attribution !== 'code_defect' && d.recommendedRetryNode !== 'coding'));
    assert.match(summary.headline, /先在上一轮审查发现验证缺口.*随后在 e2e_test 阶段因输入 Token 预算上限中断/u);
    assert.match(summary.markdown, /事件时间顺序.*1\..*→ 2\..*→ 3\./u);
    assert.match(summary.gates.find(g => g.id === 'no_blocking_review').detail, /上一轮审查.*非本轮代码失败/u);
  }

  // Case B: attempts is empty (interrupted mid-round 2 before attempt archived); gap exists only in nodeTraces.review.reviewSeats
  const emptyAttemptsSummary = buildDeliverySummary({
    status: 'failed',
    phase: 'acceptance',
    error: tokenBudgetError,
    spec: { title: 'Task App' },
    nodeTraces,
    attempts: [],
  });
  assert.equal(emptyAttemptsSummary.interruption.currentStage, 'e2e_test');
  assert.equal(emptyAttemptsSummary.diagnostics.length, 2);
  assert.equal(emptyAttemptsSummary.diagnostics[0].attribution, 'test_gap');
  assert.equal(emptyAttemptsSummary.diagnostics[0].recommendedRetryNode, 'e2e_test');
  assert.equal(emptyAttemptsSummary.diagnostics[1].attribution, 'budget_exceeded');
  assert.equal(emptyAttemptsSummary.diagnostics[1].stageId, 'e2e_test');
  assert.ok(emptyAttemptsSummary.diagnostics.every(d => d.attribution !== 'code_defect' && d.recommendedRetryNode !== 'coding'));

  // Case C: no nodeTraces supplied, only attempts with round-1 gap + subsequent call budget interruption
  const noTracesDiags = buildDiagnosticItems({
    status: 'failed',
    phase: 'acceptance',
    error: 'Exceeded delivery call budget (80).',
    attempts: [{
      attemptId: 'attempt-1',
      routing: 'reverify_same_candidate',
      review: {
        verdict: 'fail',
        routing: 'reverify_same_candidate',
        issues: [{ category: 'verification_gap', title: 'Lack of E2E case', target: 'browser' }],
      },
    }],
  });
  assert.equal(noTracesDiags.length, 2);
  assert.equal(noTracesDiags[0].attribution, 'test_gap');
  assert.equal(noTracesDiags[0].recommendedRetryNode, 'e2e_test');
  assert.equal(noTracesDiags[1].attribution, 'budget_exceeded');
  assert.equal(noTracesDiags[1].stageId, 'e2e_test');

  // Case D: round-1 unresolved code defect + HTTP failure followed by round-2 token budget halt must NOT look like current-round code failure
  const priorUnresolvedDiags = buildDiagnosticItems({
    status: 'failed',
    phase: 'e2e_test',
    currentAttempt: 2,
    error: tokenBudgetError,
    nodeTraces: {
      ...nodeTraces,
      review: { nodeId: 'review', status: 'failed', attempt: 1, finishedAt: '2026-12-10T10:09:00.000Z' },
    },
    attempts: [{
      attemptId: 'attempt-1',
      routing: 'rework_code',
      http: { passed: 4, failed: 1, failures: [{ name: '[REQ-001] old failure', message: 'Expected 201 got 500' }] },
      review: {
        verdict: 'fail',
        routing: 'rework_code',
        issues: [{ category: 'code_defect', severity: 'blocking', title: 'Old round-1 bug', target: 'src/app.mjs' }],
      },
    }],
  });
  assert.equal(priorUnresolvedDiags.length, 3);
  assert.equal(priorUnresolvedDiags[0].isPriorRound, true);
  assert.equal(priorUnresolvedDiags[0].attribution, 'prior_round_unresolved');
  assert.equal(priorUnresolvedDiags[1].isPriorRound, true);
  assert.equal(priorUnresolvedDiags[1].attribution, 'prior_round_unresolved');
  assert.equal(priorUnresolvedDiags[2].attribution, 'budget_exceeded');
  assert.equal(priorUnresolvedDiags[2].stageId, 'e2e_test');
});

const MULTI_PRIORITY_FIXTURE = {
  spec: {
    title: 'Multi-Priority App',
    requirements: [
      { id: 'REQ-001', prdId: 'PRD-001', title: '新增任务', priority: 'P0' },
      { id: 'REQ-002', prdId: 'PRD-002', title: '导出任务', priority: 'P1' },
    ],
    nonFunctionalRequirements: [
      { id: 'NFR-001', category: 'security', requirement: 'API requires login', testableClause: 'Anonymous returns 401' },
    ],
  },
  prd: {
    inScope: [
      { id: 'PRD-001', title: '新增任务', priority: 'P0' },
      { id: 'PRD-002', title: '导出任务', priority: 'P1' },
    ],
  },
  tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001', 'REQ-002'], writePaths: ['src/app.mjs'] }],
  files: [{ path: 'src/app.mjs' }],
  testPlan: {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '正常新增' },
      { id: 'TM-002', reqId: 'REQ-002', viewport: 'api', inputType: 'negative', scenario: '导出空列表校验' },
    ],
  },
};

test('SE-E2-3: missing mandatory matrix items on P1, NFR, or partial RTM block release instead of only lowering status', () => {
  const { spec, prd, tasks, files, testPlan } = MULTI_PRIORITY_FIXTURE;

  // 1. P1 mandatory matrix row TM-002 missing while P0 REQ-001 passes -> MUST NOT release
  const attemptMissingP1Matrix = [{
    candidateCommit: '2'.repeat(40),
    sourceHash: 'h2',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 1,
      failed: 0,
      cases: [{ name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 2 }],
    },
    browser: {
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001] 桌面端新增', project: 'desktop', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  }];
  const p1GapRtm = buildRtmMatrix({
    prd,
    spec,
    tasks,
    candidateFiles: files,
    testPlan,
    attempts: attemptMissingP1Matrix,
  });
  assert.equal(p1GapRtm.rows.find(r => r.reqId === 'REQ-001').status, 'verified');
  assert.equal(p1GapRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  assert.deepEqual(p1GapRtm.summary.missingMatrixIds, ['TM-002']);

  const p1GapReport = buildIntegrationTestReport({
    spec,
    rtm: p1GapRtm,
    testPlan,
    attempts: attemptMissingP1Matrix,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(p1GapReport.matrixComplete, false);
  assert.equal(p1GapReport.exitCriteria.p0_verified, false);
  assert.equal(p1GapReport.overallPassed, false);
  assert.equal(p1GapReport.overallStatus, 'failed');
  assert.ok(p1GapReport.missingMatrixItems.some(item => item.id === 'TM-002'));

  const p1GapDiags = buildDiagnosticItems({ status: 'failed', phase: 'quality_gate', rtm: p1GapRtm });
  assert.ok(p1GapDiags.some(d => d.attribution === 'verification_coverage' && d.actual.includes('TM-002')));

  // 2. NFR mandatory matrix row missing while P0 & P1 pass -> MUST NOT release
  const nfrTestPlan = {
    testMatrix: [
      ...testPlan.testMatrix,
      { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api', inputType: 'security', scenario: '401 check' },
    ],
  };
  const attemptMissingNfr = [{
    candidateCommit: '2'.repeat(40),
    sourceHash: 'h2',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 2 },
        { name: '[REQ-002][TM-002] 导出空列表校验', passed: true, recordedRequests: 1 },
      ],
    },
    browser: {
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001] 桌面端新增', project: 'desktop', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  }];
  const rtmWithNfr = appendNfrRowsToRtm(
    buildRtmMatrix({ prd, spec, tasks, candidateFiles: files, testPlan: nfrTestPlan, attempts: attemptMissingNfr }),
    { spec, prd, testPlan: nfrTestPlan, attempts: attemptMissingNfr },
  );
  const nfrGapReport = buildIntegrationTestReport({
    spec,
    rtm: rtmWithNfr,
    testPlan: nfrTestPlan,
    attempts: attemptMissingNfr,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(nfrGapReport.matrixComplete, false);
  assert.equal(nfrGapReport.overallPassed, false);
  assert.ok(nfrGapReport.missingMatrixItems.some(item => item.id === 'TM-NFR-001'));

  // 3. Legacy/partial RTM claiming verified while testPlan.testMatrix has missing TM-002 on current attempt -> blocked
  const partialRtmReport = buildIntegrationTestReport({
    spec,
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    testPlan,
    attempts: attemptMissingP1Matrix,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(partialRtmReport.matrixComplete, false);
  assert.equal(partialRtmReport.overallPassed, false);
  assert.ok(partialRtmReport.missingMatrixItems.some(item => item.id === 'TM-002'));
});

test('SE-E2-4: cross-version smuggled cases, stale suites, stale RTM, and stale releaseVerification block release', () => {
  const { spec, prd, tasks, files, testPlan } = MULTI_PRIORITY_FIXTURE;
  const v1Attempt = {
    candidateCommit: '1'.repeat(40),
    sourceHash: 'h1',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1 },
        { name: '[REQ-002][TM-002] 导出空列表校验', passed: true, recordedRequests: 1 },
      ],
    },
    browser: { passed: 1, failed: 0, skipped: false, cases: [{ name: '[REQ-001] ui', project: 'desktop', passed: true }] },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  };
  const v2MissingTm002 = {
    candidateCommit: '2'.repeat(40),
    sourceHash: 'h2',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 1,
      failed: 0,
      cases: [{ name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 2 }],
    },
    browser: { passed: 1, failed: 0, skipped: false, cases: [{ name: '[REQ-001] ui', project: 'desktop', passed: true }] },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  };

  // 1. Cross-version smuggled case (candidateCommit:'v1' inside 'v2' attempt) and stale browser suite MUST NOT verify or pass
  const smuggledAttempts = [{
    candidateCommit: '2'.repeat(40),
    sourceHash: 'h2',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 2, candidateCommit: '2'.repeat(40) },
        { name: '[REQ-002][TM-002] 导出空列表校验', passed: true, recordedRequests: 1, candidateCommit: '1'.repeat(40) },
      ],
    },
    browser: {
      sourceHash: 'h1',
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001] 桌面端新增', project: 'desktop', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  }];
  const smuggledRtm = buildRtmMatrix({
    prd,
    spec,
    tasks,
    candidateFiles: files,
    testPlan,
    attempts: smuggledAttempts,
  });
  assert.equal(smuggledRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  assert.match(smuggledRtm.rows.find(r => r.reqId === 'REQ-002').missingMatrixItems[0].reason, /旧候选版本/u);

  const smuggledReport = buildIntegrationTestReport({
    spec,
    rtm: smuggledRtm,
    testPlan,
    attempts: smuggledAttempts,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(smuggledReport.layers[1].ok, false);
  assert.equal(smuggledReport.layers[2].ok, false);
  assert.equal(smuggledReport.overallPassed, false);

  // 2. Stale v1 RTM paired with v2 attempt MUST NOT pass integration report
  const v1Rtm = buildRtmMatrix({ prd, spec, tasks, candidateFiles: files, testPlan, attempts: [v1Attempt] });
  assert.equal(v1Rtm.candidateCommit, '1'.repeat(40));
  assert.equal(v1Rtm.summary.verificationPassPct, 100);

  const staleRtmReport = buildIntegrationTestReport({
    spec,
    rtm: v1Rtm,
    testPlan,
    attempts: [v1Attempt, v2MissingTm002],
    releaseVerification: OK_RELEASE,
  });
  assert.equal(staleRtmReport.versionAligned, false);
  assert.equal(staleRtmReport.exitCriteria.p0_verified, false);
  assert.equal(staleRtmReport.overallPassed, false);

  // 3. Stale releaseVerification from v1 cannot pass v2 zip layer
  const v2FullAttempt = { ...v1Attempt, candidateCommit: '2'.repeat(40), sourceHash: 'h2' };
  const staleZipReport = buildIntegrationTestReport({
    spec,
    rtm: buildRtmMatrix({ prd, spec, tasks, candidateFiles: files, testPlan, attempts: [v2FullAttempt] }),
    testPlan,
    attempts: [v2FullAttempt],
    releaseVerification: { ...OK_RELEASE, candidateCommit: '1'.repeat(40) },
  });
  assert.equal(staleZipReport.layers[3].ok, false);
  assert.equal(staleZipReport.overallPassed, false);
});

test('SE-E2-5: undeclared extra cases, legacy formats, and matrix-less P1 requirements remain fully compatible', () => {
  const spec = {
    title: 'Compat App',
    requirements: [
      { id: 'REQ-001', prdId: 'PRD-001', title: '新增任务', priority: 'P0' },
      { id: 'REQ-002', prdId: 'PRD-002', title: '辅助排序', priority: 'P1' },
    ],
  };
  const prd = {
    inScope: [
      { id: 'PRD-001', title: '新增任务', priority: 'P0' },
      { id: 'PRD-002', title: '辅助排序', priority: 'P1' },
    ],
  };
  const tasks = [{ id: 'TASK-001', requirementIds: ['REQ-001', 'REQ-002'], writePaths: ['src/app.mjs'] }];
  const files = [{ path: 'src/app.mjs' }];

  // 1. Extra undeclared cases + legacy single-row matrix (using [REQ-001] without [TM-001], ok:true, title, no candidateCommit)
  const singleMatrixPlan = {
    testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', scenario: 'Core add' }],
  };
  const compatAttempts = [{
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 3,
      failed: 0,
      cases: [
        { title: '[REQ-001] add task legacy', ok: true },
        { name: 'health check undeclared', passed: true },
        { name: '[REQ-001][TM-EXTRA] bonus check', passed: true },
      ],
    },
    browser: {
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001] desktop smoke', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  }];
  const compatRtm = buildRtmMatrix({
    prd,
    spec,
    tasks,
    candidateFiles: files,
    testPlan: singleMatrixPlan,
    attempts: compatAttempts,
  });
  assert.equal(compatRtm.rows.find(r => r.reqId === 'REQ-001').status, 'verified');
  // P1 REQ-002 has NO declared matrix items -> stays compatible without falsely blocking P0 gate
  assert.equal(compatRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  assert.deepEqual(compatRtm.summary.missingMatrixIds, []);

  const compatReport = buildIntegrationTestReport({
    spec,
    rtm: compatRtm,
    testPlan: singleMatrixPlan,
    attempts: compatAttempts,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(compatReport.matrixComplete, true);
  assert.equal(compatReport.versionAligned, true);
  assert.equal(compatReport.exitCriteria.p0_verified, true);
  assert.equal(compatReport.overallPassed, true);

  // 2. Legacy hand-crafted RTM without candidateCommit/matrixResults and aggregate-only attempts (no cases, no testMatrix)
  const legacyAggregateReport = buildIntegrationTestReport({
    spec: { title: 'Legacy App' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
      http: { passed: 3, failed: 0 },
      browser: { passed: 2, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: OK_RELEASE,
  });
  assert.equal(legacyAggregateReport.matrixComplete, true);
  assert.equal(legacyAggregateReport.versionAligned, true);
  assert.equal(legacyAggregateReport.overallPassed, true);
});
