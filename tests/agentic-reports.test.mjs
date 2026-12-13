import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  aggregateRequirementTestResults,
  buildDefectAmplificationStats,
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildRtmMatrix,
  classifyErrorsAndDefects,
  computeLatencyStats,
  extractReqIdsFromTestName,
  generatePairwiseMatrix,
  resolveDefectOriginPhase,
} from '../lib/agentic/reports.mjs';
import {
  buildAcceptanceTestSystemPrompt,
  buildAcceptanceTestUserPrompt,
} from '../lib/agentic/prompts/acceptance.mjs';
import { TEST_RUNNER_SOURCE } from '../lib/agentic/acceptance/harness-source.mjs';

const execFileAsync = promisify(execFile);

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
  const attempts = [{
    http: {
      passed: 4,
      failed: 0,
      cases: [
        { name: '[REQ-001] POST /api/notes', passed: true },
        { name: '[REQ-002] GET /api/notes', passed: true },
      ],
    },
    browser: {
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001][REQ-002] UI flow', passed: true },
      ],
    },
  }];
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
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      candidateCommit: 'abcdef123456',
      selfCheck: { ok: true, testsPassed: 3, testsFailed: 0, smokeOk: true },
      http: { passed: 5, failed: 0, cases: [{ durationMs: 12 }, { durationMs: 28 }] },
      browser: { passed: 2, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    testPlan: {
      exitCriteria: [
        { id: 'p0_verified', key: 'p0_verified', criterion: 'P0 核心需求已验证' },
        { id: 'no_blocking_review', key: 'no_blocking_review', criterion: '审查阻塞清零' },
        { id: 'zip_verified', key: 'zip_verified', criterion: 'ZIP 冷启复验通过' },
      ],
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

test('buildPspPostmortemReport renders Estimate vs Actual section and handles missing actuals as 未提供', () => {
  const psp = buildPspPostmortemReport({
    tasks: [
      {
        id: 'TASK-001',
        title: '登录|接口',
        estimate: {
          metrics: {
            modelCalls: { expected: 6, source: 'provided' },
            codingRounds: { expected: 2, source: 'provided' },
            changedLoc: { expected: 100, source: 'provided' },
          },
        },
      },
    ],
    actuals: {
      'TASK-001': { modelCalls: 8, changedLoc: 88 },
    },
  });

  assert.equal(psp.estimateDeviation.summary.sampleCount, 2);
  assert.match(psp.markdown, /## 五、Estimate vs Actual（估算与实际偏差）/u);
  assert.match(psp.markdown, /## 六、Postmortem 复盘与 PIP 过程改进建议/u);
  assert.match(psp.markdown, /\| TASK-001 登录\\\|接口 \| 模型调用次数 \| 6 次 \| 8 次 \| \+33\.33% \|/u);
  assert.match(psp.markdown, /\| TASK-001 登录\\\|接口 \| 编码轮次 \| 2 轮 \| 未提供 \| 未提供 \|/u);
  assert.match(psp.markdown, /\| TASK-001 登录\\\|接口 \| 改动行数 \| 100 行 \| 88 行 \| -12\.00% \|/u);
  assert.match(psp.markdown, /平均绝对偏差率（MAE）.*`22\.66%`（样本 2）/u);
  assert.match(psp.markdown, /历史对比.*未提供/u);
});

test('buildPspPostmortemReport defaults actuals cleanly when omitted', () => {
  const psp = buildPspPostmortemReport({
    tasks: [
      {
        id: 'TASK-001',
        title: 'x',
        estimate: { metrics: { modelCalls: { expected: 4, source: 'provided' } } },
      },
    ],
  });

  assert.equal(psp.estimateDeviation.summary.sampleCount, 0);
  assert.equal(psp.estimateDeviation.summary.mae, null);
  assert.match(psp.markdown, /平均绝对偏差率（MAE）\*\*：未提供（样本 0）/u);
  assert.match(psp.markdown, /偏差率标准差（总体）\*\*：未提供（样本 0）/u);
});

test('buildPspPostmortemReport forwards deviationHistory and renders cross-run historical comparison', () => {
  const psp = buildPspPostmortemReport({
    tasks: [
      {
        id: 'TASK-001',
        title: '接口实现',
        estimate: { metrics: { modelCalls: { expected: 4, source: 'provided' } } },
      },
    ],
    actuals: { 'TASK-001': { modelCalls: 5 } },
    deviationHistory: [
      {
        id: 'run-prev-1',
        summary: {
          perMetric: {
            modelCalls: { sampleCount: 2, mae: 0.5, stdDev: 0.1, meanDeviation: 0.5 },
          },
        },
      },
    ],
  });

  assert.equal(psp.estimateDeviation.history.runCount, 1);
  assert.equal(psp.estimateDeviation.history.overall.mae, 0.5);
  assert.equal(psp.estimateDeviation.history.overall.suggestedMultiplier, 1.5);
  assert.match(psp.markdown, /历史对比.*已累积 1 次历史运行（样本 2）/u);
  assert.match(psp.markdown, /历史 MAE `50\.00%`/u);
  assert.match(psp.markdown, /建议校正系数 `1\.5x`/u);
});

test('buildPspPostmortemReport preserves measured actuals when estimate is missing or zero', () => {
  const psp = buildPspPostmortemReport({
    tasks: [
      {
        id: 'TASK-001',
        title: '边界实测',
        estimate: {
          metrics: {
            modelCalls: { expected: 4, source: 'provided' },
            codingRounds: { source: 'omitted' },
            changedLoc: { expected: 0, source: 'provided' },
          },
        },
      },
    ],
    actuals: {
      'TASK-001': { modelCalls: 6, codingRounds: 3, changedLoc: 12 },
    },
  });

  assert.equal(psp.estimateDeviation.tasks[0].metrics.codingRounds.actual, 3);
  assert.equal(psp.estimateDeviation.tasks[0].metrics.codingRounds.deviationRate, null);
  assert.equal(psp.estimateDeviation.tasks[0].metrics.changedLoc.actual, 12);
  assert.equal(psp.estimateDeviation.tasks[0].metrics.changedLoc.deviationRate, null);
  assert.match(psp.markdown, /\| TASK-001 边界实测 \| 编码轮次 \| 未提供 \| 3 轮 \| 未提供 \|/u);
  assert.match(psp.markdown, /\| TASK-001 边界实测 \| 改动行数 \| 0 行 \| 12 行 \| 未提供 \|/u);
});

test('E2: buildRtmMatrix never falls back to prdItems[0] or slice(0, 3) and prefers exact prdId over title substring', () => {
  const rtm = buildRtmMatrix({
    prd: {
      inScope: [
        { id: 'PRD-OTHER', title: '登录', priority: 'P1' },
        { id: 'PRD-TARGET', title: '用户账号认证模块', priority: 'P0' },
      ],
    },
    spec: {
      title: 'Shop',
      requirements: [
        { id: 'REQ-001', prdId: 'PRD-TARGET', title: '用户登录' },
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

  const req1 = rtm.rows.find(r => r.reqId === 'REQ-001');
  assert.equal(req1.prdId, 'PRD-TARGET');
  assert.equal(req1.priority, 'P0');

  const req2 = rtm.rows.find(r => r.reqId === 'REQ-002');
  assert.equal(req2.prdId, '—');
  assert.deepEqual(req2.sourceFiles, []);
  assert.equal(req2.sourceLinkStatus, 'unlinked');
  assert.equal(req2.status, 'uncovered');
  assert.match(rtm.markdown, /\| unlinked \|/u);
});

test('E2 & E5: skipped E2E, missing selfCheck, and smoke-only selfCheck fail structured Exit Criteria', () => {
  const missingReport = buildIntegrationTestReport({
    spec: { title: 'Notes App' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      candidateCommit: 'abc123',
      http: { passed: 4, failed: 0 },
      browser: { passed: 0, failed: 0, skipped: true },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 4 }, browserSuite: { passed: 0 } },
  });

  assert.equal(missingReport.layers[0].status, 'no_data');
  assert.equal(missingReport.layers[0].ok, false);
  assert.equal(missingReport.layers[0].detail, '无数据');
  assert.equal(missingReport.layers[2].status, 'skipped');
  assert.equal(missingReport.layers[2].ok, false);
  assert.equal(missingReport.exitCriteria.e2e_not_skipped, false);
  assert.equal(missingReport.overallPassed, false);
  assert.match(missingReport.markdown, /`SKIPPED`/u);
  assert.match(missingReport.markdown, /`NO_DATA`/u);

  const smokeOnlyReport = buildIntegrationTestReport({
    spec: { title: 'Smoke Only' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      selfCheck: { ok: true, testsPassed: 0, testsFailed: 0, smokeOk: true },
      http: { passed: 4, failed: 0 },
      browser: { passed: 2, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 4 }, browserSuite: { passed: 2 } },
  });

  assert.equal(smokeOnlyReport.layers[0].status, 'skipped');
  assert.equal(smokeOnlyReport.layers[0].ok, false);
  assert.equal(smokeOnlyReport.layers[0].smokeStatus, 'passed');
  assert.equal(smokeOnlyReport.exitCriteria.unit_passed, false);
  assert.equal(smokeOnlyReport.overallPassed, false);
});

test('E5: missing RTM, omitted P0 custom gate, legacy string criteria, and skipped coldStart never pass', () => {
  const baseAttempt = {
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: { passed: 4, failed: 0 },
    browser: { passed: 2, failed: 0 },
    review: { verdict: 'pass', openBlockingIssues: 0 },
  };
  const okRelease = { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 4 }, browserSuite: { passed: 2 } };

  // 1. Missing RTM cannot pass p0_verified
  const noRtm = buildIntegrationTestReport({
    spec: { title: 'No RTM' },
    attempts: [baseAttempt],
    releaseVerification: okRelease,
  });
  assert.equal(noRtm.exitCriteria.p0_verified, false);
  assert.equal(noRtm.overallPassed, false);
  assert.equal(noRtm.exitEvaluations.find(e => e.key === 'p0_verified')?.status, 'unverified');

  // 2. Custom criteria omitting p0_verified cannot bypass uncovered P0
  const omittedP0 = buildIntegrationTestReport({
    spec: { title: 'Omitted P0 Gate' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'uncovered' }] },
    attempts: [baseAttempt],
    testPlan: { exitCriteria: [{ id: 'e2e_not_skipped', key: 'e2e_not_skipped', criterion: 'E2E 未跳过且通过' }] },
    releaseVerification: okRelease,
  });
  assert.equal(omittedP0.exitCriteria.p0_verified, false);
  assert.equal(omittedP0.overallPassed, false);
  assert.ok(omittedP0.exitEvaluations.some(e => e.key === 'p0_verified' && e.passed === false));

  // 3. Legacy string exitCriteria are preserved visibly as unverified (never dropped or regex-faked)
  const legacyStrings = buildIntegrationTestReport({
    spec: { title: 'Legacy Plan' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [baseAttempt],
    testPlan: { exitCriteria: ['P0 接口全部通过', '桌面端无报错'] },
    releaseVerification: okRelease,
  });
  assert.ok(legacyStrings.exitEvaluations.some(e => e.criterion === 'P0 接口全部通过' && e.status === 'unverified'));
  assert.equal(legacyStrings.overallPassed, false);
  assert.match(legacyStrings.markdown, /`UNVERIFIED`/u);

  // 4. Skipped coldStart in releaseVerification fails L4 and zip_verified
  const skippedColdStart = buildIntegrationTestReport({
    spec: { title: 'Skipped Cold Start' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [baseAttempt],
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: true }, http: { passed: 4 }, browserSuite: { passed: 2 } },
  });
  assert.equal(skippedColdStart.layers[3].status, 'skipped');
  assert.equal(skippedColdStart.layers[3].coldStartStatus, 'skipped');
  assert.equal(skippedColdStart.exitCriteria.zip_verified, false);
  assert.equal(skippedColdStart.overallPassed, false);
});

test('E7: buildPspPostmortemReport outputs factual PIP items and avoids claiming 0 rework when no attempts exist', () => {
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

  const emptyPsp = buildPspPostmortemReport({});
  assert.equal(emptyPsp.quality.hasAttemptEvidence, false);
  assert.ok(!emptyPsp.pipRecommendations.some(item => item.includes('实际返工轮次：0 轮')));
  assert.ok(emptyPsp.pipRecommendations.some(item => item.includes('暂无执行轮次')));
  assert.match(emptyPsp.markdown, /一次通过率.*未提供（无执行记录）/u);
});

test('E5: pre-seal ZIP report shows PENDING (待复验) instead of FAIL before L4 cold-start, then PASS after staging succeeds', () => {
  const baseInput = {
    spec: { title: 'Release Flow' },
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      candidateCommit: 'abc999',
      selfCheck: { ok: true, testsPassed: 4, testsFailed: 0, smokeOk: true },
      http: { passed: 6, failed: 0 },
      browser: { passed: 3, failed: 0 },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    testPlan: {
      exitCriteria: [
        { id: 'p0_verified', key: 'p0_verified', criterion: '所有 P0 核心需求已验证' },
        { id: 'zip_verified', key: 'zip_verified', criterion: '干净目录 ZIP 冷启动复验通过' },
      ],
    },
  };

  // Pre-seal report written into ZIP before L4 cold-start runs
  const preSeal = buildIntegrationTestReport({ ...baseInput, releaseVerification: null });
  assert.equal(preSeal.overallPassed, false);
  assert.equal(preSeal.overallStatus, 'pending');
  assert.equal(preSeal.layers[3].status, 'pending');
  assert.equal(preSeal.exitEvaluations.find(e => e.key === 'zip_verified')?.status, 'pending');
  assert.match(preSeal.markdown, /`PENDING`（封包前报告.*待复验）/u);
  assert.doesNotMatch(preSeal.markdown, /拦截交付/u);

  // Final report after L4 cold-start verification passes
  const finalReport = buildIntegrationTestReport({
    ...baseInput,
    releaseVerification: { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 6 }, browserSuite: { passed: 3 } },
  });
  assert.equal(finalReport.overallPassed, true);
  assert.equal(finalReport.overallStatus, 'passed');
  assert.match(finalReport.markdown, /`PASS`（满足全部测试准出标准/u);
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
  assert.equal(report.environmentMatrix.fullCombinationCount, 9);
  assert.match(report.markdown, /环境测试矩阵（Pairwise 削减）/u);
  assert.match(report.markdown, /全组合 `9` 组 → Pairwise 削减后 `9` 组/u);
});

test('E1 / E-3: acceptance test prompts require [REQ-xxx] tags in generated test names', () => {
  const sys = buildAcceptanceTestSystemPrompt();
  assert.match(sys, /\[REQ-001\]/u);
  assert.match(sys, /REQUIREMENT TRACEABILITY RULE/u);

  const user = buildAcceptanceTestUserPrompt({
    requirements: 'Create and list notes',
    spec: {
      title: 'Notes App',
      requirements: [
        { id: 'REQ-001', title: '创建笔记' },
        { id: 'REQ-002', title: '列出笔记' },
      ],
    },
    candidateFiles: [{ path: 'src/app.mjs', content: '// app' }],
  });
  assert.match(user, /Mandatory Requirement Tags in Test Names: \[REQ-001\], \[REQ-002\]/u);
});

test('E-3 regressions: untagged/empty cases, bare REQ-002, skipped runner test, and unrelated review blocker', async () => {
  const baseSpec = {
    title: 'Notes App',
    requirements: [
      { id: 'REQ-001', title: '创建笔记', priority: 'P1' },
      { id: 'REQ-002', title: '列出笔记', priority: 'P0' },
      { id: 'REQ-003', title: '删除笔记', priority: 'P1' },
    ],
  };
  const baseTasks = [
    { id: 'TASK-001', requirementIds: ['REQ-001', 'REQ-002', 'REQ-003'], writePaths: ['src/app.mjs'] },
  ];
  const baseFiles = [{ path: 'src/app.mjs' }];
  const okRelease = { status: 'checks_passed', coldStart: { skipped: false, httpStatus: 200 }, http: { passed: 2 }, browserSuite: { passed: 1 } };
  const okReview = { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [] };

  // 1a. Untagged cases only -> all linked REQs are untested, p0_verified=false, overallPassed=false
  const untaggedAttempts = [{
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: { passed: 3, failed: 0, cases: [{ name: 'notes create', passed: true }, { name: 'notes list', passed: true }] },
    browser: { passed: 1, failed: 0, cases: [{ name: 'desktop flow', passed: true }] },
    review: okReview,
  }];
  const untaggedRtm = buildRtmMatrix({ spec: baseSpec, tasks: baseTasks, candidateFiles: baseFiles, attempts: untaggedAttempts, review: okReview });
  assert.equal(untaggedRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  assert.equal(untaggedRtm.summary.verificationPassPct, 0);
  assert.match(untaggedRtm.suiteSummary, /HTTP 3\/3/u);
  assert.doesNotMatch(untaggedRtm.rows.find(r => r.reqId === 'REQ-002').executionSummary, /HTTP 3\/3/u);
  const untaggedReport = buildIntegrationTestReport({ spec: baseSpec, rtm: untaggedRtm, attempts: untaggedAttempts, releaseVerification: okRelease });
  assert.equal(untaggedReport.exitCriteria.p0_verified, false);
  assert.equal(untaggedReport.overallPassed, false);

  // 1b. Empty cases array with passed count -> still untested
  const emptyCasesAttempts = [{
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: { passed: 3, failed: 0, cases: [] },
    browser: { passed: 1, failed: 0, cases: [] },
    review: okReview,
  }];
  const emptyCasesRtm = buildRtmMatrix({ spec: baseSpec, tasks: baseTasks, candidateFiles: baseFiles, attempts: emptyCasesAttempts, review: okReview });
  assert.equal(emptyCasesRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  const emptyCasesReport = buildIntegrationTestReport({ spec: baseSpec, rtm: emptyCasesRtm, attempts: emptyCasesAttempts, releaseVerification: okRelease });
  assert.equal(emptyCasesReport.exitCriteria.p0_verified, false);
  assert.equal(emptyCasesReport.overallPassed, false);

  // 2. Bare REQ-002 without brackets is ignored, while multi-tag [REQ-001][REQ-003] still works
  assert.deepEqual(extractReqIdsFromTestName('Notes index mentions REQ-002'), []);
  assert.deepEqual(extractReqIdsFromTestName('[REQ-001][REQ-003] CRUD flow'), ['REQ-001', 'REQ-003']);
  const bareAttempts = [{
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001][REQ-003] CRUD flow', passed: true },
        { name: 'Notes index mentions REQ-002', passed: true },
      ],
    },
    browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] ui', passed: true }] },
    review: okReview,
  }];
  const bareRtm = buildRtmMatrix({ spec: baseSpec, tasks: baseTasks, candidateFiles: baseFiles, attempts: bareAttempts, review: okReview });
  assert.equal(bareRtm.rows.find(r => r.reqId === 'REQ-001').status, 'verified');
  assert.equal(bareRtm.rows.find(r => r.reqId === 'REQ-003').status, 'verified');
  assert.equal(bareRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
  const bareReport = buildIntegrationTestReport({ spec: baseSpec, rtm: bareRtm, attempts: bareAttempts, releaseVerification: okRelease });
  assert.equal(bareReport.exitCriteria.p0_verified, false);
  assert.equal(bareReport.overallPassed, false);

  // 3. Real Node test runner (TEST_RUNNER_SOURCE) preserves skipped status -> REQ-002 untested
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'e3-runner-skip-'));
  try {
    const runnerPath = path.join(tmpDir, 'runner.cjs');
    const suitePath = path.join(tmpDir, 'suite.test.mjs');
    await writeFile(runnerPath, TEST_RUNNER_SOURCE, 'utf8');
    await writeFile(suitePath, [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'test("[REQ-001] real passing test", () => { assert.equal(1 + 1, 2); });',
      'test.skip("[REQ-002] skipped P0 test", () => { assert.fail("should not run"); });',
    ].join('\n'), 'utf8');
    const { stdout } = await execFileAsync(process.execPath, [runnerPath, suitePath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.skipped, 1);
    const req2Case = parsed.cases.find(c => c.name.includes('[REQ-002]'));
    assert.equal(req2Case.skipped, true);
    assert.equal(req2Case.passed, false);

    const skippedAttempts = [{
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
      http: parsed,
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] ui', passed: true }] },
      review: okReview,
    }];
    const skippedRtm = buildRtmMatrix({ spec: baseSpec, tasks: baseTasks, candidateFiles: baseFiles, attempts: skippedAttempts, review: okReview });
    assert.equal(skippedRtm.rows.find(r => r.reqId === 'REQ-001').status, 'verified');
    assert.equal(skippedRtm.rows.find(r => r.reqId === 'REQ-002').status, 'untested');
    const skippedReport = buildIntegrationTestReport({ spec: baseSpec, rtm: skippedRtm, attempts: skippedAttempts, releaseVerification: okRelease });
    assert.equal(skippedReport.exitCriteria.p0_verified, false);
    assert.equal(skippedReport.overallPassed, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // 4. Unrelated review blocker on REQ-003 does not mark passing REQ-001/REQ-002 as failed
  const blockedReview = {
    verdict: 'fail',
    openBlockingIssues: 1,
    blockingCodeDefects: [{ title: 'REQ-003 delete missing auth', detail: 'REQ-003 allows unauthenticated delete' }],
  };
  const allTaggedAttempts = [{
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 3,
      failed: 0,
      cases: [
        { name: '[REQ-001] create', passed: true },
        { name: '[REQ-002] list', passed: true },
        { name: '[REQ-003] delete', passed: true },
      ],
    },
    browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] ui', passed: true }] },
    review: blockedReview,
  }];
  const blockedRtm = buildRtmMatrix({ spec: baseSpec, tasks: baseTasks, candidateFiles: baseFiles, attempts: allTaggedAttempts, review: blockedReview });
  assert.equal(blockedRtm.rows.find(r => r.reqId === 'REQ-001').status, 'verified');
  assert.equal(blockedRtm.rows.find(r => r.reqId === 'REQ-002').status, 'verified');
  assert.equal(blockedRtm.rows.find(r => r.reqId === 'REQ-003').status, 'failed');
  const blockedReport = buildIntegrationTestReport({ spec: baseSpec, rtm: blockedRtm, attempts: allTaggedAttempts, releaseVerification: okRelease });
  assert.equal(blockedReport.exitCriteria.no_blocking_review, false);
  assert.equal(blockedReport.overallPassed, false);
});

test('E4 / E-5: buildDefectAmplificationStats computes per-phase detections, escaped counts, and DRE without fake numbers', () => {
  assert.equal(resolveDefectOriginPhase({ sourceStage: 'design_review', rootCause: '未提供' }), 'design_review');
  assert.equal(resolveDefectOriginPhase({ originPhase: 'design_review' }), 'design_review');
  assert.equal(resolveDefectOriginPhase({ rootCause: '需求规格遗漏边界条件' }), 'requirements');
  assert.equal(resolveDefectOriginPhase({ rootCause: '缺少输入校验逻辑' }), 'self_check');
  assert.equal(resolveDefectOriginPhase({ rootCause: 'other miscellaneous note' }), 'unknown');

  const psp = buildPspPostmortemReport({
    spec: { title: 'Amplification App', requirements: [{ id: 'REQ-001' }] },
    meetingResult: { prd: { openIssues: [{ id: 'OI-1' }, { id: 'OI-2' }] } },
    designReview: { blockingFindings: [{ id: 'DR-1' }] },
    attempts: [
      { selfCheck: { testsPassed: 3, testsFailed: 2 }, http: { passed: 4, failed: 1 }, browser: { passed: 2, failed: 0 }, routing: 'rework_code' },
      { selfCheck: { testsPassed: 5, testsFailed: 0 }, http: { passed: 5, failed: 0 }, browser: { passed: 2, failed: 0 }, routing: 'accepted' },
    ],
    bugTracker: [
      { key: 'b1', sev: 'Sev2', status: 'closed', rootCause: '需求理解偏差' },
      { key: 'b2', sev: 'Sev2', status: 'closed', sourceStage: 'design_review', rootCause: '未提供' },
      { key: 'b3', sev: 'Sev3', status: 'closed', rootCause: 'unclassified mystery' },
    ],
  });

  const amp = psp.defectAmplification;
  assert.equal(amp.hasEvidence, true);
  assert.equal(amp.totalDetected, 9); // 2 + 1 + 2 + 1 + 0 + 3
  assert.equal(amp.totalAttributedOrigins, 2);
  assert.equal(amp.unknownOriginCount, 1);

  const reqPhase = amp.phases.find(p => p.phaseId === 'requirements');
  // 2 found in requirements, 1 escaped from requirements to code_review -> DRE = 2 / (2 + 1) = 66.7%
  assert.equal(reqPhase.found, 2);
  assert.equal(reqPhase.injected, 1);
  assert.equal(reqPhase.escapedToLater, 1);
  assert.equal(reqPhase.detectionEfficiencyPct, 66.7);

  const designPhase = amp.phases.find(p => p.phaseId === 'design_review');
  // 1 found in design_review, 2 escaped past design_review (b1 from req + b2 from design) -> DRE = 1 / 3 = 33.3%
  assert.equal(designPhase.found, 1);
  assert.equal(designPhase.escapedToLater, 2);
  assert.equal(designPhase.detectionEfficiencyPct, 33.3);

  const reviewPhase = amp.phases.find(p => p.phaseId === 'code_review');
  assert.equal(reviewPhase.found, 3);
  assert.equal(reviewPhase.detectionEfficiencyPct, 100);

  assert.match(psp.markdown, /## 七、Defect Amplification（缺陷放大统计与各阶段检出效率）/u);
  assert.match(psp.markdown, /\| 需求会议 \| 2 \| 1 \| 1 \| `66\.7%` \|/u);
  assert.match(psp.markdown, /\| 设计评审 \| 1 \| 1 \| 2 \| `33\.3%` \|/u);

  const emptyAmp = buildDefectAmplificationStats({});
  assert.equal(emptyAmp.hasEvidence, false);
  assert.ok(emptyAmp.phases.every(p => p.detectionEfficiencyPct === null));
  const emptyPsp = buildPspPostmortemReport({});
  assert.match(emptyPsp.markdown, /统计状态\*\*：未提供/u);
});

test('E6: classifyErrorsAndDefects separates pre-delivery Errors from post-delivery Defects', () => {
  const preDelivery = classifyErrorsAndDefects({
    isIteration: false,
    attempts: [{ routing: 'accepted' }],
    bugTracker: [
      { key: 'e1', sev: 'Sev2', status: 'closed' },
      { key: 'd1', sev: 'Sev1', status: 'closed', stage: 'post_delivery' },
    ],
  });
  assert.equal(preDelivery.hasEvidence, true);
  assert.equal(preDelivery.errorCount, 1);
  assert.equal(preDelivery.defectCount, 1);

  const postDeliveryPsp = buildPspPostmortemReport({
    isIteration: true,
    parentRunId: 'run-prev-1',
    previousDeliveryCommit: 'abc1234',
    attempts: [{ routing: 'accepted' }],
    bugTracker: [
      { key: 'd1', sev: 'Sev2', status: 'closed', fromPreviousRelease: true, rootCause: '旧版边界缺陷' },
      { key: 'e2', sev: 'Sev3', status: 'closed', rootCause: '本轮交付前新引入错误' },
    ],
  });
  assert.equal(postDeliveryPsp.errorDefectSplit.errorCount, 1);
  assert.equal(postDeliveryPsp.errorDefectSplit.defectCount, 1);
  assert.match(postDeliveryPsp.markdown, /Error \/ Defect 区分\*\*：交付前 Error `1` 项 \/ 交付后 Defect `1` 项/u);

  const emptySplit = classifyErrorsAndDefects({});
  assert.equal(emptySplit.hasEvidence, false);
  const emptyPsp = buildPspPostmortemReport({});
  assert.match(emptyPsp.markdown, /Error \/ Defect 区分\*\*：未提供/u);
});
