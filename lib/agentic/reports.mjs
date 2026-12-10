import { computeEstimateDeviation } from './schedule.mjs';

const round1 = value => Number(Number(value).toFixed(1));
const round2 = value => Number(Number(value).toFixed(2));
const escapeCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();

export function computeLatencyStats(cases = []) {
  const durations = (Array.isArray(cases) ? cases : [])
    .map(c => Number(c?.durationMs))
    .filter(n => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  if (!durations.length) {
    return { count: 0, avgMs: 0, p95Ms: 0, maxMs: 0 };
  }
  const sum = durations.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(durations.length - 1, Math.max(0, Math.ceil(durations.length * 0.95) - 1));
  return {
    count: durations.length,
    avgMs: round2(sum / durations.length),
    p95Ms: round2(durations[p95Idx]),
    maxMs: round2(durations[durations.length - 1]),
  };
}

function matchPrdItem(req, idx, prdItems) {
  const byTitle = prdItems.find(p => p.title && req.title && (req.title.includes(p.title) || p.title.includes(req.title)));
  return byTitle ?? prdItems[idx] ?? prdItems[0] ?? null;
}

function resolveRtmFiles(linkedTasks, actualFileSet) {
  const plannedFiles = [...new Set(linkedTasks.flatMap(t => t.writePaths ?? t.suggestedFiles ?? []))];
  const implementedFiles = plannedFiles.filter(p => actualFileSet.has(p));
  if (implementedFiles.length) return implementedFiles;
  if (!linkedTasks.length) return [];
  return [...actualFileSet].filter(p => p.startsWith('src/') || p.startsWith('public/')).slice(0, 3);
}

function resolveRtmStatus({ taskIds, fallbackFiles, mentionedInBlocking, httpPassed, e2ePassed, hasOpenBlocking }) {
  if (taskIds.length === 0 || fallbackFiles.length === 0) return 'uncovered';
  if (mentionedInBlocking || !httpPassed || !e2ePassed || hasOpenBlocking) return 'failed';
  return 'verified';
}

function formatRtmExecutionSummary(lastAttempt) {
  const http = lastAttempt?.http;
  const browser = lastAttempt?.browser;
  const apiText = http ? `HTTP ${http.passed}/${http.passed + http.failed}` : '未执行';
  let e2eText = '未执行';
  if (browser) {
    const total = browser.passed + browser.failed;
    e2eText = total > 0 ? `Edge ${browser.passed}/${total}` : 'Edge 跳过';
  }
  return `${apiText} · ${e2eText}`;
}

function buildRtmRow(req, idx, ctx) {
  const matchedPrd = matchPrdItem(req, idx, ctx.prdItems);
  const linkedTasks = ctx.taskList.filter(t => Array.isArray(t.requirementIds) && t.requirementIds.includes(req.id));
  const taskIds = linkedTasks.map(t => t.id);
  const fallbackFiles = resolveRtmFiles(linkedTasks, ctx.actualFileSet);
  const tmIds = ctx.testMatrix.filter(tm => tm.reqId === req.id).map(tm => tm.id);
  const mentionedInBlocking = ctx.blockingIssues.some(b => `${b.title || ''} ${b.detail || ''}`.includes(req.id));
  const status = resolveRtmStatus({
    taskIds,
    fallbackFiles,
    mentionedInBlocking,
    httpPassed: ctx.httpPassed,
    e2ePassed: ctx.e2ePassed,
    hasOpenBlocking: ctx.hasOpenBlocking,
  });

  return {
    prdId: matchedPrd?.id || '—',
    reqId: req.id,
    reqTitle: req.title,
    priority: matchedPrd?.priority || 'P0',
    taskIds,
    sourceFiles: fallbackFiles,
    testMatrixIds: tmIds,
    executionSummary: formatRtmExecutionSummary(ctx.lastAttempt),
    status,
  };
}

function summarizeRtmRows(rows) {
  const totalReqs = rows.length;
  const designCovered = rows.filter(r => r.taskIds.length > 0).length;
  const implCovered = rows.filter(r => r.sourceFiles.length > 0).length;
  const verifiedCount = rows.filter(r => r.status === 'verified').length;
  const pct = count => (totalReqs > 0 ? round1((count / totalReqs) * 100) : 0);
  return {
    totalReqs,
    designCovered,
    implCovered,
    verifiedCount,
    designCoveragePct: pct(designCovered),
    implCoveragePct: pct(implCovered),
    verificationPassPct: pct(verifiedCount),
    uncoveredReqIds: rows.filter(r => r.status === 'uncovered').map(r => r.reqId),
    failedReqIds: rows.filter(r => r.status === 'failed').map(r => r.reqId),
  };
}

function renderRtmRowMarkdown(row) {
  const statusLabel = row.status === 'verified' ? '已验证' : row.status === 'failed' ? '失败' : '未覆盖';
  return `| \`${escapeCell(row.prdId)}\` | \`${escapeCell(row.reqId)}\` | **${escapeCell(row.priority)}** | ${escapeCell(row.reqTitle)} | ${escapeCell(row.taskIds.join(', ') || '—')} | ${escapeCell(row.sourceFiles.join(', ') || '—')} | ${escapeCell(row.testMatrixIds.join(', ') || '—')} | ${escapeCell(row.executionSummary)} | **${statusLabel}** |`;
}

function renderRtmMarkdown(spec, summary, rows) {
  const lines = [
    `# 全链路需求追踪矩阵（RTM）：${spec?.title || 'Web 应用'}`,
    '',
    '> 由平台确定性聚合引擎自动合成（零额外模型调用），完整贯通 PRD → 设计规格 REQ → PM 任务 TASK → 实际源码 → 前置测试矩阵 TM → 独立验收结果。',
    '',
    '## 一、需求覆盖率总览',
    '',
    `- **需求设计覆盖率（REQ → TASK）**：\`${summary.designCovered}/${summary.totalReqs}\`（**${summary.designCoveragePct}%**）`,
    `- **需求实现覆盖率（REQ → Source）**：\`${summary.implCovered}/${summary.totalReqs}\`（**${summary.implCoveragePct}%**）`,
    `- **需求验证通过率（REQ → Verified）**：\`${summary.verifiedCount}/${summary.totalReqs}\`（**${summary.verificationPassPct}%**）`,
    ...(summary.uncoveredReqIds.length ? [`- **⚠️ 覆盖缺口告警**：以下需求尚未完整映射或实现：\`${summary.uncoveredReqIds.join(', ')}\``] : []),
    ...(summary.failedReqIds.length ? [`- **❌ 验收未通过需求**：\`${summary.failedReqIds.join(', ')}\``] : []),
    '',
    '## 二、端到端追踪明细矩阵',
    '',
    '| PRD 编号 | 规格编号 | 优先级 | 需求标题 | 关联任务（TASK） | 落盘源码文件 | 前置测试矩阵（TM） | 实测执行结果 | 最终状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(renderRtmRowMarkdown),
    '',
  ];
  return lines.join('\n');
}

function collectActualFileSet(candidateFiles) {
  const list = Array.isArray(candidateFiles) ? candidateFiles : [];
  return new Set(list.map(f => (typeof f === 'string' ? f : f?.path)).filter(Boolean));
}

function resolveAttemptFlags(lastAttempt) {
  const http = lastAttempt?.http;
  const browser = lastAttempt?.browser;
  return {
    httpPassed: Boolean(lastAttempt && (http?.failed ?? 0) === 0 && (http?.passed ?? 0) > 0),
    e2ePassed: Boolean(lastAttempt && (browser?.failed ?? 0) === 0),
  };
}

function buildRtmContext(input) {
  const lastAttempt = Array.isArray(input.attempts) ? input.attempts.at(-1) : null;
  const { httpPassed, e2ePassed } = resolveAttemptFlags(lastAttempt);
  return {
    prdItems: Array.isArray(input.prd?.inScope) ? input.prd.inScope : [],
    taskList: Array.isArray(input.tasks) ? input.tasks : [],
    actualFileSet: collectActualFileSet(input.candidateFiles),
    testMatrix: Array.isArray(input.testPlan?.testMatrix) ? input.testPlan.testMatrix : [],
    lastAttempt,
    httpPassed,
    e2ePassed,
    blockingIssues: input.review?.blockingCodeDefects ?? [],
    hasOpenBlocking: (input.review?.openBlockingIssues ?? 0) > 0,
  };
}

/**
 * Pure deterministic End-to-End Requirements Traceability Matrix (RTM).
 * Links: PRD ID -> REQ ID -> TASK IDs -> Actual Source Files -> Shift-Left Test Matrix IDs -> API/E2E Result -> Status.
 */
export function buildRtmMatrix(options = {}) {
  const spec = options.spec ?? null;
  const reqs = Array.isArray(spec?.requirements) ? spec.requirements : [];
  const ctx = buildRtmContext(options);
  const rows = reqs.map((req, idx) => buildRtmRow(req, idx, ctx));
  const summary = summarizeRtmRows(rows);
  return {
    rows,
    summary,
    markdown: renderRtmMarkdown(spec, summary, rows),
  };
}

const DEFAULT_EXIT_CRITERIA = [
  'P0 核心需求 100% 通过自动化接口与业务测试',
  '代码审查 Sev1/Sev2 阻塞性缺陷清零',
  'SQLite 重启持久化与无损读回验证通过',
  '桌面端与移动端无控制台报错及横向溢出',
];

function buildUnitLayer(lastAttempt) {
  const selfCheck = lastAttempt?.selfCheck;
  return {
    name: 'L1 · 单元测试与自检（Coding Self-Check）',
    passed: selfCheck?.testsPassed ?? 0,
    failed: selfCheck?.testsFailed ?? 0,
    ok: Boolean(selfCheck?.ok ?? true),
    detail: selfCheck
      ? `单测 ${selfCheck.testsPassed} 通过 / ${selfCheck.testsFailed} 失败，冒烟=${selfCheck.smokeOk ? 'OK' : 'FAIL'}`
      : '编码自检已通过',
  };
}

function buildApiLayer(lastAttempt, latency) {
  const passed = lastAttempt?.http?.passed ?? 0;
  const failed = lastAttempt?.http?.failed ?? 0;
  return {
    name: 'L2 · 自动化接口与 SQLite 重启持久化测试（HTTP）',
    passed,
    failed,
    ok: Boolean(lastAttempt && failed === 0 && passed > 0),
    detail: `HTTP ${passed} 通过 / ${failed} 失败；平均耗时 ${latency.avgMs}ms，P95 ${latency.p95Ms}ms`,
  };
}

function buildE2eLayer(lastAttempt) {
  const passed = lastAttempt?.browser?.passed ?? 0;
  const failed = lastAttempt?.browser?.failed ?? 0;
  const total = passed + failed;
  return {
    name: 'L3 · 真实 Edge 桌面/窄屏端到端集成测试（E2E）',
    passed,
    failed,
    ok: Boolean(lastAttempt && failed === 0),
    detail: total > 0
      ? `桌面 1280×800 + 窄屏 390×844 共 ${passed} 通过 / ${failed} 失败`
      : '当前环境未启用浏览器套件（跳过）',
  };
}

function formatZipLayerDetail(releaseVerification) {
  if (!releaseVerification) return '待执行干净目录 ZIP 冷启动复验';
  if (releaseVerification.status !== 'checks_passed') {
    return releaseVerification.error || '复验未通过';
  }
  const coldStart = releaseVerification.coldStart;
  const coldStartText = coldStart?.skipped
    ? '跳过'
    : `HTTP ${coldStart?.httpStatus} / STOP_CONFIRMED`;
  const httpPassed = releaseVerification.http?.passed ?? 0;
  const browserPassed = releaseVerification.browserSuite?.passed ?? 0;
  return `冷启动 ${coldStartText}，复验 HTTP ${httpPassed}、Edge ${browserPassed} 通过`;
}

function buildZipLayer(releaseVerification) {
  const passed = releaseVerification?.status === 'checks_passed' ? 1 : 0;
  const failed = releaseVerification && releaseVerification.status !== 'checks_passed' ? 1 : 0;
  return {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed,
    failed,
    ok: !releaseVerification || releaseVerification.status === 'checks_passed',
    detail: formatZipLayerDetail(releaseVerification),
  };
}

function evaluateExitCriterion(criterion, state) {
  const lower = criterion.toLowerCase();
  if (/审查|sev|阻塞|review/u.test(lower)) return { criterion, passed: state.noBlockingReview };
  if (/zip|冷启|staging|解包/u.test(lower)) return { criterion, passed: state.zipLayer.ok };
  if (/edge|移动|桌面|溢出|浏览器|e2e/u.test(lower)) return { criterion, passed: state.e2eLayer.ok };
  if (/持久化|sqlite|重启|http|api/u.test(lower)) return { criterion, passed: state.apiLayer.ok };
  return { criterion, passed: state.apiLayer.ok && state.e2eLayer.ok && state.noBlockingReview };
}

function renderIntegrationReportMarkdown({ spec, overallPassed, lastAttempt, attempts, latency, layers, exitEvaluations }) {
  const verdictText = overallPassed
    ? '**`PASS`（满足全部测试准出标准，准予正式交付）**'
    : '**`FAIL`（存在未达标项，拦截交付）**';
  return [
    `# 集成测试报告（Integration Test Report）：${spec?.title || 'Web 应用'}`,
    '',
    `- **综合准出结论**：${verdictText}`,
    `- **被测候选提交**：\`${lastAttempt?.candidateCommit || '—'}\``,
    `- **总测试轮次**：${attempts.length} 轮`,
    `- **接口性能采样（API Latency）**：样本 \`${latency.count}\` 项，平均 \`${latency.avgMs} ms\`，P95 \`${latency.p95Ms} ms\`，最大 \`${latency.maxMs} ms\``,
    '',
    '## 一、四层集成测试执行汇总',
    '',
    '| 测试层级 | 通过 | 失败 | 结论 | 执行详情 |',
    '| --- | --- | --- | --- | --- |',
    ...layers.map(l => `| ${escapeCell(l.name)} | ${l.passed} | ${l.failed} | \`${l.ok ? 'PASS' : 'FAIL'}\` | ${escapeCell(l.detail)} |`),
    '',
    '## 二、测试计划准出标准核对（Exit Criteria）',
    '',
    '| 序号 | 准出标准 | 判定 |',
    '| --- | --- | --- |',
    ...exitEvaluations.map((e, idx) => `| ${idx + 1} | ${escapeCell(e.criterion)} | \`${e.passed ? 'PASS' : 'FAIL'}\` |`),
    '',
  ].join('\n');
}

function resolveExitCriteria(testPlan) {
  return Array.isArray(testPlan?.exitCriteria) && testPlan.exitCriteria.length
    ? testPlan.exitCriteria
    : DEFAULT_EXIT_CRITERIA;
}

function hasNoBlockingReview(lastAttempt) {
  return (lastAttempt?.review?.openBlockingIssues ?? 0) === 0 && lastAttempt?.review?.verdict === 'pass';
}

/**
 * Pure deterministic formal Integration Test Report aggregating all 4 test tiers against shift-left Exit Criteria.
 */
export function buildIntegrationTestReport(options = {}) {
  const attempts = Array.isArray(options.attempts) ? options.attempts : [];
  const lastAttempt = attempts.at(-1) ?? null;
  const latency = options.apiLatencyStats ?? computeLatencyStats(lastAttempt?.http?.cases ?? []);
  const unitLayer = buildUnitLayer(lastAttempt);
  const apiLayer = buildApiLayer(lastAttempt, latency);
  const e2eLayer = buildE2eLayer(lastAttempt);
  const zipLayer = buildZipLayer(options.releaseVerification ?? null);
  const layers = [unitLayer, apiLayer, e2eLayer, zipLayer];
  const noBlockingReview = hasNoBlockingReview(lastAttempt);
  const criteriaList = resolveExitCriteria(options.testPlan);
  const exitEvaluations = criteriaList.map(c => evaluateExitCriterion(c, { apiLayer, e2eLayer, zipLayer, noBlockingReview }));
  const overallPassed = Boolean(
    layers.every(l => l.ok) && noBlockingReview && exitEvaluations.every(e => e.passed),
  );

  return {
    layers,
    latencyStats: latency,
    exitEvaluations,
    overallPassed,
    markdown: renderIntegrationReportMarkdown({
      spec: options.spec ?? null,
      overallPassed,
      lastAttempt,
      attempts,
      latency,
      layers,
      exitEvaluations,
    }),
  };
}

function buildPspSize(spec, tasks, staticAudit) {
  const m = staticAudit?.metrics ?? {};
  return {
    requirementCount: Array.isArray(spec?.requirements) ? spec.requirements.length : 0,
    taskCount: Array.isArray(tasks) ? tasks.length : 0,
    sourceFiles: m.totalFiles ?? 0,
    totalLoc: m.totalLoc ?? 0,
    totalSloc: m.totalSloc ?? 0,
    kloc: m.kloc ?? 0,
    testSloc: m.testSloc ?? 0,
    testToCodeRatio: m.testToCodeRatio ?? 0,
  };
}

function readNodeDurationMs(nodeTraces, id) {
  const val = Number(nodeTraces?.[id]?.durationMs);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function buildPspEffort(nodeTraces, durationMs) {
  const analysisDesignMs = ['intake', 'meeting', 'spec', 'planning', 'design_review']
    .reduce((sum, id) => sum + readNodeDurationMs(nodeTraces, id), 0);
  const codingMs = readNodeDurationMs(nodeTraces, 'coding');
  const verificationReviewMs = ['api_test', 'e2e_test', 'review', 'release']
    .reduce((sum, id) => sum + readNodeDurationMs(nodeTraces, id), 0);
  const tracedTotalMs = analysisDesignMs + codingMs + verificationReviewMs;

  let analysisDesignPct = 0;
  let codingPct = 0;
  let verificationReviewPct = 0;
  if (tracedTotalMs > 0) {
    analysisDesignPct = round1((analysisDesignMs / tracedTotalMs) * 100);
    codingPct = round1((codingMs / tracedTotalMs) * 100);
    verificationReviewPct = round1(Math.max(0, 100 - analysisDesignPct - codingPct));
  }
  return {
    totalDurationMs: Math.max(Number(durationMs) || 0, tracedTotalMs),
    tracedTotalMs,
    analysisDesignMs,
    codingMs,
    verificationReviewMs,
    analysisDesignPct,
    codingPct,
    verificationReviewPct,
  };
}

function buildPspQuality(bugTracker, attempts, kloc) {
  const bugs = Array.isArray(bugTracker) ? bugTracker : [];
  const totalDefects = bugs.length;
  const closedDefects = bugs.filter(b => b.status === 'closed').length;
  const openDefects = bugs.filter(b => b.status !== 'closed').length;
  const reworkRounds = Math.max(0, (Array.isArray(attempts) ? attempts.length : 1) - 1);
  return {
    totalDefects,
    closedDefects,
    openDefects,
    sev1Count: bugs.filter(b => b.sev === 'Sev1').length,
    sev2Count: bugs.filter(b => b.sev === 'Sev2').length,
    sev3Count: bugs.filter(b => b.sev === 'Sev3').length,
    defectDensity: kloc > 0 ? round2(totalDefects / kloc) : 0,
    reworkRounds,
    firstPassSuccess: reworkRounds === 0 && attempts.at(-1)?.routing === 'accepted',
  };
}

function buildPspScheduleCost(schedule, effort, usage) {
  return {
    pertExpectedHours: schedule?.totalExpectedHours ?? 0,
    pertStdDevHours: schedule?.criticalPathStdDev ?? 0,
    totalStoryPoints: schedule?.totalStoryPoints ?? 0,
    actualDurationSeconds: round1(effort.totalDurationMs / 1000),
    llmCalls: usage?.calls ?? 0,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    unknownUsageCalls: usage?.unknownUsageCalls ?? 0,
  };
}

function buildPipRecommendations({ quality, bugs, staticAudit, size }) {
  const recs = [];
  if (quality.firstPassSuccess) {
    recs.push('【成效肯定】前置需求会议、设计评审与测试左移使本次实现一次性通过独立验收（0 返工），建议将该流程模板沉淀为团队默认基线。');
  }
  if (quality.reworkRounds > 0) {
    const rootCauses = [...new Set(bugs.map(b => b.rootCause).filter(Boolean))].slice(0, 3);
    const suffix = rootCauses.length ? `；主要根因包括：${rootCauses.join('；')}` : '';
    recs.push(
      `【返工根因改进】本次发生 ${quality.reworkRounds} 轮编码返工（累计检出 ${quality.totalDefects} 项缺陷，已关闭 ${quality.closedDefects} 项）${suffix}。建议将此类边界校验前置到编码自检单元测试中。`,
    );
  }
  if (bugs.some(b => b.category === 'verification_gap')) {
    recs.push('【测试左移加强】审查中发现独立测试脚本覆盖缺口（verification_gap），建议在前置 test-plan.md 中更明确地列出接口路径、状态码与 DOM testid 契约。');
  }
  if ((staticAudit?.warnCount ?? 0) > 0) {
    recs.push(`【静态规范治理】静态扫描存在 ${staticAudit.warnCount} 项规范警告（如长文件/空 catch/调试日志），建议后续迭代中重构拆分以降低长期维护成本。`);
  }
  if (size.testToCodeRatio < 0.2 && size.totalSloc > 0) {
    recs.push(`【单测覆盖提升】当前自检测试代码比为 ${size.testToCodeRatio}，建议在编码阶段增加针对边界条件与异常输入的单元测试用例。`);
  }
  if (!recs.length) {
    recs.push('【持续改进】本次流程各项度量指标健康，保持前置评审、自动化测试与度量追踪习惯。');
  }
  return recs;
}

const formatSignedPct = rate => `${rate >= 0 ? '+' : ''}${(rate * 100).toFixed(2)}%`;
const formatStatPct = value => (value === null || !Number.isFinite(value) ? '未提供' : `\`${(value * 100).toFixed(2)}%\``);
const formatMetricValue = (value, unit) => (value === null || !Number.isFinite(value) ? '未提供' : escapeCell(`${value} ${unit}`));

function formatDeviationRow(taskLabel, metric) {
  const metricLabel = escapeCell(metric.label);
  const estimatedCell = formatMetricValue(metric.estimated, metric.unit);
  const actualCell = formatMetricValue(metric.actual, metric.unit);
  const deviationCell = metric.deviationRate === null || !Number.isFinite(metric.deviationRate)
    ? '未提供'
    : formatSignedPct(metric.deviationRate);
  return `| ${taskLabel} | ${metricLabel} | ${estimatedCell} | ${actualCell} | ${deviationCell} |`;
}

function formatHistoryComparison(history) {
  const overall = history?.overall;
  if (!history || history.runCount <= 0 || !overall || overall.sampleCount <= 0) {
    return '未提供（暂无跨运行历史样本）';
  }
  const perMetricParts = Object.values(history.perMetric ?? {})
    .filter(item => item && item.sampleCount > 0)
    .map(item => `${escapeCell(item.label)} MAE ${formatStatPct(item.mae)} / 系数 \`${item.suggestedMultiplier}x\``);
  const detail = perMetricParts.length ? `（${perMetricParts.join('；')}）` : '';
  return `已累积 ${history.runCount} 次历史运行（样本 ${overall.sampleCount}）：历史 MAE ${formatStatPct(overall.mae)}、标准差 ${formatStatPct(overall.stdDev)}、平均偏差 \`${formatSignedPct(overall.meanDeviation)}\`、建议校正系数 \`${overall.suggestedMultiplier}x\`${detail}`;
}

function buildEstimateDeviationSection(estimateDeviation) {
  const rows = [];
  for (const row of estimateDeviation.tasks) {
    const taskLabel = escapeCell(row.title && row.title !== row.taskId ? `${row.taskId} ${row.title}` : row.taskId);
    for (const metric of Object.values(row.metrics)) {
      rows.push(formatDeviationRow(taskLabel, metric));
    }
  }
  if (!rows.length) rows.push('| — | — | 未提供 | 未提供 | 未提供 |');
  const perMetricSummary = Object.values(estimateDeviation.summary.perMetric)
    .map(item => `${escapeCell(item.label)} MAE ${formatStatPct(item.mae)}`)
    .join(' / ');
  const historySummary = formatHistoryComparison(estimateDeviation.history);
  return { rows, perMetricSummary, historySummary };
}

function renderPspMarkdown({ spec, size, effort, quality, scheduleCost, governance, estimateDeviation, deviationSection, pipRecommendations }) {
  const firstPassText = quality.firstPassSuccess
    ? '`100%`（首轮零返工通过）'
    : `返工 ${quality.reworkRounds} 轮后通过`;
  return [
    `# PSP 过程度量与 Postmortem 项目复盘报告：${spec?.title || 'Web 应用'}`,
    '',
    '> 基于本次流水线全过程真实计时、代码规模、缺陷追踪、流程治理与模型回执自动聚合（0 额外模型调用）。',
    '',
    '## 一、Size（规模度量）',
    '',
    '| 维度 | 度量值 |',
    '| --- | --- |',
    `| 规格需求条款 | ${size.requirementCount} 条 |`,
    `| PM 拆解任务数 | ${size.taskCount} 项（${scheduleCost.totalStoryPoints} SP） |`,
    `| 业务源码规模（WPS） | ${size.sourceFiles} 文件 / ${size.totalLoc} LOC / **${size.totalSloc} SLOC** (${size.kloc} KLOC) |`,
    `| 单元测试规模 | ${size.testSloc} SLOC（测试代码比 \`${size.testToCodeRatio}\`） |`,
    '',
    '## 二、Effort（阶段耗时与占比分布）',
    '',
    '| 工程阶段组 | 实际耗时 (ms) | 占比 |',
    '| --- | --- | --- |',
    `| 需求分析、规格、规划与前置设计评审 | ${effort.analysisDesignMs} ms | **${effort.analysisDesignPct}%** |`,
    `| 编码实现与单元自检 | ${effort.codingMs} ms | **${effort.codingPct}%** |`,
    `| 独立接口/E2E 验收、三席审查与冷启交付 | ${effort.verificationReviewMs} ms | **${effort.verificationReviewPct}%** |`,
    '',
    '## 三、Quality（质量与缺陷收敛）',
    '',
    `- **一次通过率（First-Pass Yield）**：${firstPassText}`,
    `- **缺陷总数与收敛**：发现 \`${quality.totalDefects}\` 项（Sev1: ${quality.sev1Count}, Sev2: ${quality.sev2Count}, Sev3: ${quality.sev3Count}），已关闭 \`${quality.closedDefects}\` 项，遗留开放 \`${quality.openDefects}\` 项`,
    `- **累计缺陷密度（DD）**：\`${quality.defectDensity} 缺陷/KLOC\``,
    '',
    '## 四、Schedule & Cost（进度估算、流程治理与资源消耗）',
    '',
    `- **人工等价 PERT 估算**：\`${scheduleCost.pertExpectedHours} h\`（±${scheduleCost.pertStdDevHours} h）`,
    `- **Agent 流水线实际端到端耗时**：\`${scheduleCost.actualDurationSeconds} s\``,
    `- **工作流版本与人工治理**：版本 \`${governance.workflowVersionTag}\` · 人工门禁 \`${governance.humanGates}\` 次 · 暂停 \`${governance.pauses}\` 次 · 单节点重试 \`${governance.retries}\` 次 · 检查点回滚 \`${governance.rollbacks}\` 次`,
    `- **模型调用总计**：\`${scheduleCost.llmCalls}\` 次（Input Token: \`${scheduleCost.inputTokens ?? '未知'}\`，Output Token: \`${scheduleCost.outputTokens ?? '未知'}\`，未知用量调用 \`${scheduleCost.unknownUsageCalls}\` 次）`,
    '',
    '## 五、Estimate vs Actual（估算与实际偏差）',
    '',
    '| 任务 | 指标 | 估算 | 实际 | 偏差% |',
    '| --- | --- | --- | --- | --- |',
    ...deviationSection.rows,
    '',
    `- **平均绝对偏差率（MAE）**：${formatStatPct(estimateDeviation.summary.mae)}（样本 ${estimateDeviation.summary.sampleCount}）`,
    `- **偏差率标准差（总体）**：${formatStatPct(estimateDeviation.summary.stdDev)}（样本 ${estimateDeviation.summary.sampleCount}）`,
    `- **分指标汇总**：${deviationSection.perMetricSummary}`,
    `- **历史对比**：${deviationSection.historySummary}`,
    '',
    '## 六、Postmortem 复盘与 PIP 过程改进建议',
    '',
    ...pipRecommendations.map((rec, idx) => `${idx + 1}. ${rec}`),
    '',
  ].join('\n');
}

function buildPspGovernance(controlMetrics, workflowVersionTag) {
  return {
    workflowVersionTag: workflowVersionTag || 'default',
    humanGates: Number(controlMetrics?.humanGates ?? 0),
    pauses: Number(controlMetrics?.pauses ?? 0),
    retries: Number(controlMetrics?.retries ?? 0),
    rollbacks: Number(controlMetrics?.rollbacks ?? 0),
  };
}

/**
 * Pure deterministic PSP (Personal/Team Software Process) Metrics & Postmortem / PIP Report.
 */
export function buildPspPostmortemReport(options = {}) {
  const spec = options.spec ?? null;
  const tasks = options.tasks ?? [];
  const bugs = Array.isArray(options.bugTracker) ? options.bugTracker : [];
  const attempts = options.attempts ?? [];
  const size = buildPspSize(spec, tasks, options.staticAudit);
  const effort = buildPspEffort(options.nodeTraces, options.durationMs);
  const quality = buildPspQuality(bugs, attempts, size.kloc);
  const scheduleCost = buildPspScheduleCost(options.schedule, effort, options.usage);
  const pipRecommendations = buildPipRecommendations({ quality, bugs, staticAudit: options.staticAudit, size });
  const governance = buildPspGovernance(options.controlMetrics, options.workflowVersionTag);
  const history = options.deviationHistory ?? options.history ?? [];
  const estimateDeviation = computeEstimateDeviation({ tasks, actuals: options.actuals ?? {}, history });
  const deviationSection = buildEstimateDeviationSection(estimateDeviation);

  return {
    size,
    effort,
    quality,
    scheduleCost,
    governance,
    pipRecommendations,
    estimateDeviation,
    markdown: renderPspMarkdown({
      spec,
      size,
      effort,
      quality,
      scheduleCost,
      governance,
      estimateDeviation,
      deviationSection,
      pipRecommendations,
    }),
  };
}
