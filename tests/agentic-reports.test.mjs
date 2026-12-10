import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIntegrationTestReport,
  buildPspPostmortemReport,
  buildRtmMatrix,
  computeLatencyStats,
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
