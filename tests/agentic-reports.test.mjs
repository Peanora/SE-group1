import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateRequirementTestResults,
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildRtmMatrix,
  computeLatencyStats,
  extractReqIdsFromTestName,
  generatePairwiseMatrix,
} from '../lib/agentic/reports.mjs';

test('buildRtmMatrix computes 100% coverage and flags uncovered requirements accurately', () => {
  const baseSpec = {
    title: 'Notes App',
    requirements: [
      { id: 'REQ-001', title: '创建笔记', description: 'POST /api/notes' },
      { id: 'REQ-002', title: '列出笔记', description: 'GET /api/notes' },
    ],
  };
  const prd = {
    inScope: [
      { id: 'PRD-001', title: '创建笔记', priority: 'P0' },
      { id: 'PRD-002', title: '列出笔记', priority: 'P1' },
    ],
  };
  const testPlan = {
    testMatrix: [
      { id: 'TM-001', reqId: 'REQ-001' },
      { id: 'TM-002', reqId: 'REQ-002' },
    ],
  };
  const attempts = [{ http: { passed: 4, failed: 0 }, browser: { passed: 2, failed: 0 } }];
  const review = { openBlockingIssues: 0, blockingCodeDefects: [] };

  const full = buildRtmMatrix({
    prd,
    spec: baseSpec,
    tasks: [
      { id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] },
      { id: 'TASK-002', requirementIds: ['REQ-002'], writePaths: ['src/app.mjs'] },
    ],
    candidateFiles: [{ path: 'src/app.mjs' }],
    testPlan,
    attempts,
    review,
  });
  assert.equal(full.summary.designCoveragePct, 100);
  assert.equal(full.summary.implCoveragePct, 100);
  assert.equal(full.summary.verificationPassPct, 100);
  assert.deepEqual(full.summary.uncoveredReqIds, []);
  assert.match(full.markdown, /REQ-001/u);
  assert.match(full.markdown, /TM-001/u);

  // Deliberately drop REQ-002 from tasks to verify gap alert
  const gap = buildRtmMatrix({
    prd,
    spec: baseSpec,
    tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }],
    candidateFiles: [{ path: 'src/app.mjs' }],
    testPlan,
    attempts,
    review,
  });
  assert.equal(gap.summary.designCoveragePct, 50);
  assert.deepEqual(gap.summary.uncoveredReqIds, ['REQ-002']);
  assert.match(gap.markdown, /覆盖缺口告警/u);
});

test('buildIntegrationTestReport computes API latency stats and exit criteria verdicts', () => {
  const latency = computeLatencyStats([{ durationMs: 10 }, { durationMs: 20 }, { durationMs: 30 }, { durationMs: 100 }]);
  assert.equal(latency.count, 4);
  assert.equal(latency.avgMs, 40);
  assert.equal(latency.p95Ms, 100);
  assert.equal(latency.maxMs, 100);

  const report = buildIntegrationTestReport({
    spec: { title: 'Notes App' },
    attempts: [{
      candidateCommit: 'abcdef123456',
      selfCheck: { ok: true, testsPassed: 3, testsFailed: 0, smokeOk: true },
      http: { passed: 5, failed: 0, cases: [{ durationMs: 12 }, { durationMs: 28 }] },
      browser: { passed: 2, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    testPlan: {
      exitCriteria: ['P0 接口通过', '审查阻塞清零', 'ZIP 冷启复验通过'],
    },
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 5 }, browserSuite: { passed: 2 } },
  });
  assert.equal(report.overallPassed, true);
  assert.equal(report.layers.length, 4);
  assert.equal(report.latencyStats.avgMs, 20);
  assert.match(report.markdown, /四层集成测试执行汇总/u);
});

test('buildPspPostmortemReport sums effort percentages to 100% and generates defect/PIP metrics', () => {
  const psp = buildPspPostmortemReport({
    spec: { title: 'Notes App', requirements: [{ id: 'REQ-001' }, { id: 'REQ-002' }] },
    tasks: [{ id: 'TASK-001' }, { id: 'TASK-002' }],
    nodeTraces: {
      intake: { durationMs: 100 },
      meeting: { durationMs: 1900 },
      spec: { durationMs: 1000 },
      planning: { durationMs: 1000 },
      design_review: { durationMs: 1000 }, // analysis_design = 5000 (50%)
      coding: { durationMs: 3000 }, // coding = 3000 (30%)
      api_test: { durationMs: 800 },
      e2e_test: { durationMs: 700 },
      review: { durationMs: 300 },
      release: { durationMs: 200 }, // verify_review = 2000 (20%)
    },
    schedule: { totalExpectedHours: 10, criticalPathStdDev: 1.5, totalStoryPoints: 8 },
    staticAudit: { metrics: { totalFiles: 3, totalLoc: 250, totalSloc: 200, kloc: 0.2, testSloc: 50, testToCodeRatio: 0.25 }, warnCount: 1 },
    bugTracker: [{ key: 'empty_note_400', sev: 'Sev2', category: 'code_defect', status: 'closed', rootCause: '缺少输入校验' }],
    attempts: [{ routing: 'rework_code' }, { routing: 'accepted' }],
    usage: { calls: 16, inputTokens: 1200, outputTokens: 800, unknownUsageCalls: 0 },
    durationMs: 10_000,
  });

  const sumPct = Number((psp.effort.analysisDesignPct + psp.effort.codingPct + psp.effort.verificationReviewPct).toFixed(1));
  assert.equal(sumPct, 100);
  assert.equal(psp.effort.analysisDesignPct, 50);
  assert.equal(psp.effort.codingPct, 30);
  assert.equal(psp.effort.verificationReviewPct, 20);
  assert.equal(psp.quality.totalDefects, 1);
  assert.equal(psp.quality.closedDefects, 1);
  assert.equal(psp.quality.defectDensity, 5);
  assert.ok(psp.pipRecommendations.some(r => r.includes('返工根因改进')));
  assert.match(psp.markdown, /PSP 过程度量与 Postmortem/u);
});

test('E2: buildRtmMatrix never falls back to prdItems[0] or slice(0, 3) source files', () => {
  const rtm = buildRtmMatrix({
    prd: { inScope: [{ id: 'PRD-001', title: '用户登录', priority: 'P0' }] },
    spec: {
      title: 'Shop',
      requirements: [
        { id: 'REQ-001', title: '用户登录' },
        { id: 'REQ-002', title: '完全不匹配的导出功能' },
      ],
    },
    tasks: [
      { id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/auth.mjs'] },
      { id: 'TASK-002', requirementIds: ['REQ-002'], writePaths: ['src/missing-export.mjs'] },
    ],
    candidateFiles: [{ path: 'src/auth.mjs' }, { path: 'src/other1.mjs' }, { path: 'src/other2.mjs' }],
    attempts: [{ http: { passed: 2, failed: 0 }, browser: { passed: 2, failed: 0 } }],
    review: { openBlockingIssues: 0, blockingCodeDefects: [] },
  });

  const req2 = rtm.rows.find(r => r.reqId === 'REQ-002');
  assert.equal(req2.prdId, '—');
  assert.deepEqual(req2.sourceFiles, []);
  assert.equal(req2.sourceLinkStatus, 'unlinked');
  assert.equal(req2.status, 'uncovered');
  assert.match(rtm.markdown, /\| unlinked \|/u);
});

test('E2 & E5: skipped E2E and missing selfCheck fail structured Exit Criteria', () => {
  const report = buildIntegrationTestReport({
    spec: { title: 'Notes App' },
    attempts: [{
      candidateCommit: 'abc123',
      http: { passed: 4, failed: 0 },
      browser: { passed: 0, failed: 0, skipped: true },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 4 }, browserSuite: { passed: 0 } },
  });

  const l1 = report.layers[0];
  const l3 = report.layers[2];
  assert.equal(l1.status, 'no_data');
  assert.equal(l1.ok, false);
  assert.equal(l1.detail, '无数据');
  assert.equal(l3.status, 'skipped');
  assert.equal(l3.ok, false);
  assert.equal(report.exitCriteria.e2e_not_skipped, false);
  assert.equal(report.overallPassed, false);
  assert.match(report.markdown, /`SKIPPED`/u);
  assert.match(report.markdown, /`NO_DATA`/u);
});

test('E5: structured Exit Criteria checks P0 verified status from RTM without regex matching', () => {
  const rtm = {
    rows: [
      { reqId: 'REQ-001', priority: 'P0', status: 'verified' },
      { reqId: 'REQ-002', priority: 'P0', status: 'uncovered' },
    ],
  };
  const report = buildIntegrationTestReport({
    spec: { title: 'Notes App' },
    rtm,
    attempts: [{
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
      http: { passed: 4, failed: 0 },
      browser: { passed: 2, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    testPlan: {
      exitCriteria: [
        { id: 'p0_verified', key: 'p0_verified', criterion: '全部 P0 需求已验证' },
        { id: 'e2e_not_skipped', key: 'e2e_not_skipped', criterion: 'E2E 未跳过且通过' },
      ],
    },
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 4 }, browserSuite: { passed: 2 } },
  });

  assert.equal(report.exitCriteria.p0_verified, false);
  assert.equal(report.overallPassed, false);
  assert.equal(report.exitEvaluations.find(e => e.id === 'p0_verified')?.passed, false);
  assert.equal(report.exitEvaluations.find(e => e.id === 'e2e_not_skipped')?.passed, true);
});

test('E7: buildPspPostmortemReport outputs factual PIP items without hardcoded causal template claims', () => {
  const psp = buildPspPostmortemReport({
    spec: { title: 'Clean Run', requirements: [{ id: 'REQ-001' }] },
    tasks: [{ id: 'TASK-001' }],
    attempts: [{ routing: 'accepted' }],
    bugTracker: [],
    staticAudit: { metrics: { totalFiles: 2, totalLoc: 120, totalSloc: 100, kloc: 0.1, testSloc: 30, testToCodeRatio: 0.3 }, warnCount: 0 },
  });

  assert.doesNotMatch(psp.markdown, /前置需求会议、设计评审与测试左移使本次实现一次性通过/u);
  assert.doesNotMatch(psp.markdown, /本次流程各项度量指标健康/u);
  assert.ok(psp.pipRecommendations.some(item => item.includes('实际返工轮次：0 轮')));
  assert.ok(psp.pipRecommendations.some(item => item.includes('测试代码比 0.3')));
});

test('E1 / E-3: RTM marks REQ-002 untested when no [REQ-002] test exists and drops verification coverage', () => {
  assert.deepEqual(extractReqIdsFromTestName('[REQ-001][REQ-003] create note'), ['REQ-001', 'REQ-003']);

  const agg = aggregateRequirementTestResults([
    { name: '[REQ-001] POST /api/notes creates note', ok: true },
    { name: '[REQ-003] DELETE /api/notes removes note', ok: false },
    { name: 'health check without req tag', ok: true },
  ]);
  assert.equal(agg.taggedCaseCount, 2);
  assert.equal(agg.untaggedCaseCount, 1);
  assert.equal(agg.byReqId['REQ-001'].passed, 1);
  assert.equal(agg.byReqId['REQ-003'].failed, 1);

  const rtm = buildRtmMatrix({
    spec: {
      title: 'Notes App',
      requirements: [
        { id: 'REQ-001', title: '创建笔记' },
        { id: 'REQ-002', title: '列出笔记' },
        { id: 'REQ-003', title: '删除笔记' },
      ],
    },
    tasks: [
      { id: 'TASK-001', requirementIds: ['REQ-001', 'REQ-002', 'REQ-003'], writePaths: ['src/app.mjs'] },
    ],
    candidateFiles: [{ path: 'src/app.mjs' }],
    attempts: [{
      http: {
        passed: 2,
        failed: 1,
        cases: [
          { name: '[REQ-001] POST /api/notes returns 201', ok: true },
          { name: '[REQ-003] DELETE /api/notes returns 204', ok: false },
        ],
      },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] create note via UI', ok: true }] },
    }],
    review: { openBlockingIssues: 0, blockingCodeDefects: [] },
  });

  assert.equal(rtm.rows.find(r => r.reqId === 'REQ-001').status, 'verified');
  assert.equal(rtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  assert.equal(rtm.rows.find(r => r.reqId === 'REQ-003').status, 'failed');
  assert.deepEqual(rtm.summary.untestedReqIds, ['REQ-002']);
  assert.deepEqual(rtm.summary.failedReqIds, ['REQ-003']);
  assert.equal(rtm.summary.verificationPassPct, 33.3);
  assert.match(rtm.markdown, /未测需求告警.*REQ-002/u);
});

test('E3 / E-4: greedy Pairwise reduces 3x3x3=27 combinations to 9-10 with 100% pairwise coverage', () => {
  const matrix = generatePairwiseMatrix([
    { name: '视口', values: ['桌面', '平板', '移动'] },
    { name: '数据状态', values: ['空数据', '常规', '边界'] },
    { name: '登录角色', values: ['访客', '用户', '管理员'] },
  ]);

  assert.equal(matrix.fullCombinationCount, 27);
  assert.ok(matrix.reducedCombinationCount >= 9 && matrix.reducedCombinationCount <= 10, `expected 9-10, got ${matrix.reducedCombinationCount}`);
  assert.equal(matrix.totalPairs, 27);
  assert.equal(matrix.coveredPairs, 27);
  assert.equal(matrix.allPairsCovered, true);

  // Independently verify all 27 value-pairs exist in the reduced rows
  const seenPairs = new Set();
  const names = ['视口', '数据状态', '登录角色'];
  for (const row of matrix.rows) {
    for (let i = 0; i < names.length; i += 1) {
      for (let j = i + 1; j < names.length; j += 1) {
        seenPairs.add(`${names[i]}=${row.values[names[i]]}|${names[j]}=${row.values[names[j]]}`);
      }
    }
  }
  assert.equal(seenPairs.size, 27);

  const report = buildIntegrationTestReport({
    spec: { title: 'Pairwise Check' },
    attempts: [{
      selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 0 },
      browser: { passed: 1, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 1 }, browserSuite: { passed: 1 } },
  });
  assert.equal(report.environmentMatrix.fullCombinationCount, 27);
  assert.match(report.markdown, /环境测试矩阵（Pairwise 削减）/u);
  assert.match(report.markdown, /全组合 `27` 组 → Pairwise 削减后 `(9|10)` 组/u);
});
