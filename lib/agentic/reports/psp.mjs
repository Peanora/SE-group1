import { computeEstimateDeviation } from '../schedule.mjs';
import { asArray, escapeCell, round1, round2, toNonNegNumber } from './shared.mjs';

function computePspSize(spec, tasks, staticAudit) {
  const m = staticAudit?.metrics ?? {};
  return {
    requirementCount: asArray(spec?.requirements).length,
    taskCount: asArray(tasks).length,
    sourceFiles: m.totalFiles ?? 0,
    totalLoc: m.totalLoc ?? 0,
    totalSloc: m.totalSloc ?? 0,
    kloc: m.kloc ?? 0,
    testSloc: m.testSloc ?? 0,
    testToCodeRatio: m.testToCodeRatio ?? 0,
  };
}

function computePspEffort(nodeTraces, durationMs) {
  const nodeMs = id => toNonNegNumber(nodeTraces?.[id]?.durationMs);
  const analysisDesignMs = nodeMs('intake') + nodeMs('meeting') + nodeMs('spec') + nodeMs('planning') + nodeMs('design_review');
  const codingMs = nodeMs('coding');
  const verificationReviewMs = nodeMs('api_test') + nodeMs('e2e_test') + nodeMs('review') + nodeMs('release');
  const tracedTotalMs = analysisDesignMs + codingMs + verificationReviewMs;
  const analysisDesignPct = tracedTotalMs > 0 ? round1((analysisDesignMs / tracedTotalMs) * 100) : 0;
  const codingPct = tracedTotalMs > 0 ? round1((codingMs / tracedTotalMs) * 100) : 0;
  const verificationReviewPct = tracedTotalMs > 0 ? round1(Math.max(0, 100 - analysisDesignPct - codingPct)) : 0;
  return {
    totalDurationMs: Math.max(toNonNegNumber(durationMs), tracedTotalMs),
    tracedTotalMs,
    analysisDesignMs,
    codingMs,
    verificationReviewMs,
    analysisDesignPct,
    codingPct,
    verificationReviewPct,
  };
}

function computePspQuality(bugTracker, attempts, kloc) {
  const bugs = asArray(bugTracker);
  const attemptList = asArray(attempts);
  const hasAttemptEvidence = attemptList.length > 0;
  const totalDefects = bugs.length;
  const closedDefects = bugs.filter(b => b.status === 'closed').length;
  const reworkRounds = hasAttemptEvidence ? Math.max(0, attemptList.length - 1) : 0;
  return {
    hasAttemptEvidence,
    totalDefects,
    closedDefects,
    openDefects: totalDefects - closedDefects,
    sev1Count: bugs.filter(b => b.sev === 'Sev1').length,
    sev2Count: bugs.filter(b => b.sev === 'Sev2').length,
    sev3Count: bugs.filter(b => b.sev === 'Sev3').length,
    defectDensity: kloc > 0 ? round2(totalDefects / kloc) : 0,
    reworkRounds,
    firstPassSuccess: hasAttemptEvidence && reworkRounds === 0 && attemptList.at(-1)?.routing === 'accepted',
  };
}

function findTopRootCause(bugs) {
  const counts = new Map();
  for (const bug of bugs) {
    const cause = String(bug?.rootCause || '').trim();
    if (cause) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
}

function buildReworkPipItems(quality, topRootCause) {
  if (!quality.hasAttemptEvidence) return [];
  if (quality.reworkRounds > 0) {
    const causeSuffix = topRootCause ? `；最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议将该类检查加入编码自检单测` : '';
    return [`【返工根因改进】实际返工轮次：${quality.reworkRounds} 轮（记录缺陷 ${quality.totalDefects} 项，已关闭 ${quality.closedDefects} 项，开放 ${quality.openDefects} 项）${causeSuffix}。`];
  }
  const items = [`【返工统计】实际返工轮次：0 轮（记录缺陷 ${quality.totalDefects} 项，已关闭 ${quality.closedDefects} 项，开放 ${quality.openDefects} 项）。`];
  if (topRootCause) {
    items.push(`【高频根因】记录缺陷最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议纳入后续检查清单。`);
  }
  return items;
}

function buildFactualPipRecommendations({ bugs, quality, staticAudit, size }) {
  const topRootCause = findTopRootCause(bugs);
  const recommendations = [...buildReworkPipItems(quality, topRootCause)];
  if (!quality.hasAttemptEvidence && topRootCause) {
    recommendations.push(`【高频根因】记录缺陷最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议纳入后续检查清单。`);
  }
  if (toNonNegNumber(staticAudit?.warnCount) > 0) {
    recommendations.push(`【静态检查指标】静态扫描记录 ${staticAudit.warnCount} 项警告，建议按扫描明细逐项清理。`);
  }
  if (size.totalSloc > 0) {
    const ratioHint = size.testToCodeRatio < 0.2 ? '，低于 0.2 阈值，建议补充边界与异常单测' : '';
    recommendations.push(`【测试规模指标】单元测试 ${size.testSloc} SLOC / 业务源码 ${size.totalSloc} SLOC（测试代码比 ${size.testToCodeRatio}）${ratioHint}。`);
  }
  if (!recommendations.length) {
    recommendations.push('【数据缺失】暂无执行轮次、缺陷与代码规模证据，未生成过程改进建议（未提供）。');
  }
  return recommendations;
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

function formatFirstPassYield(quality) {
  if (!quality.hasAttemptEvidence) return '未提供（无执行记录）';
  return quality.firstPassSuccess ? '`100%`（首轮零返工通过）' : `返工 ${quality.reworkRounds} 轮后通过`;
}

export const DEFECT_AMPLIFICATION_PHASES = Object.freeze([
  { id: 'requirements', label: '需求会议' },
  { id: 'design_review', label: '设计评审' },
  { id: 'self_check', label: '编码自检' },
  { id: 'api_test', label: '接口测试' },
  { id: 'e2e_test', label: 'E2E 测试' },
  { id: 'code_review', label: '代码审查' },
]);

const PHASE_INDEX_BY_ID = new Map(DEFECT_AMPLIFICATION_PHASES.map((phase, idx) => [phase.id, idx]));

const PHASE_ALIASES = Object.freeze({
  requirements: 'requirements',
  meeting: 'requirements',
  prd: 'requirements',
  spec: 'requirements',
  design_review: 'design_review',
  design: 'design_review',
  architecture: 'design_review',
  planning: 'design_review',
  self_check: 'self_check',
  coding: 'self_check',
  implementation: 'self_check',
  unit: 'self_check',
  api_test: 'api_test',
  api: 'api_test',
  http: 'api_test',
  e2e_test: 'e2e_test',
  e2e: 'e2e_test',
  browser: 'e2e_test',
  code_review: 'code_review',
  review: 'code_review',
});

function normalizePhaseId(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return PHASE_ALIASES[key] ?? null;
}

function inferOriginPhaseFromText(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return 'unknown';
  if (/需求|规格|\b(?:prd|requirements?)\b/iu.test(raw)) return 'requirements';
  if (/设计|架构|契约|\b(?:design|schema)\b/iu.test(raw)) return 'design_review';
  if (/编码|实现|校验|逻辑|代码|\b(?:coding|impl(?:ementation)?)\b/iu.test(raw)) return 'self_check';
  if (/接口|持久化|\b(?:http|api|sqlite)\b/iu.test(raw)) return 'api_test';
  if (/浏览器|界面|前端|\b(?:e2e|ui|dom)\b/iu.test(raw)) return 'e2e_test';
  return 'unknown';
}

export function resolveDefectOriginPhase(bug) {
  const explicit = normalizePhaseId(
    bug?.sourceStage ?? bug?.originPhase ?? bug?.sourcePhase ?? bug?.injectedPhase,
  );
  if (explicit) return explicit;
  return inferOriginPhaseFromText(bug?.rootCause);
}

function countAttemptFailures(attempts, readCount) {
  return asArray(attempts).reduce((sum, att) => sum + toNonNegNumber(readCount(att)), 0);
}

function collectPhaseDetectedCounts({ meetingResult, designReview, attempts, bugs, phaseFindings }) {
  const explicit = phaseFindings && typeof phaseFindings === 'object' ? phaseFindings : {};
  const meetingIssues = asArray(meetingResult?.prd?.openIssues ?? meetingResult?.openIssues);
  const designCount = asArray(designReview?.blockingFindings).length || asArray(designReview?.findings).length;
  return {
    requirements: meetingIssues.length + toNonNegNumber(explicit.requirements),
    design_review: designCount + toNonNegNumber(explicit.design_review),
    self_check: countAttemptFailures(attempts, att => att?.selfCheck?.testsFailed) + toNonNegNumber(explicit.self_check),
    api_test: countAttemptFailures(attempts, att => att?.http?.failed) + toNonNegNumber(explicit.api_test),
    e2e_test: countAttemptFailures(attempts, att => att?.browser?.failed) + toNonNegNumber(explicit.e2e_test),
    code_review: bugs.length + toNonNegNumber(explicit.code_review),
  };
}

function collectDefectOriginBuckets(bugs) {
  const injectedByPhase = Object.fromEntries(DEFECT_AMPLIFICATION_PHASES.map(p => [p.id, 0]));
  const escapedFromPhase = Object.fromEntries(DEFECT_AMPLIFICATION_PHASES.map(p => [p.id, 0]));
  let unknownOriginCount = 0;

  for (const bug of bugs) {
    const origin = resolveDefectOriginPhase(bug);
    const detected = normalizePhaseId(bug?.detectedPhase) ?? 'code_review';
    const originIdx = PHASE_INDEX_BY_ID.get(origin);
    const detectedIdx = PHASE_INDEX_BY_ID.get(detected) ?? PHASE_INDEX_BY_ID.get('code_review');
    if (originIdx === undefined) {
      unknownOriginCount += 1;
      continue;
    }
    injectedByPhase[origin] += 1;
    for (let idx = originIdx; idx < detectedIdx; idx += 1) {
      const phaseId = DEFECT_AMPLIFICATION_PHASES[idx].id;
      escapedFromPhase[phaseId] += 1;
    }
  }
  return { injectedByPhase, escapedFromPhase, unknownOriginCount };
}

/**
 * E4 (Lecture 7): Defect Amplification Table & Per-Phase Detection Efficiency (DRE).
 */
export function buildDefectAmplificationStats(options = {}) {
  const bugs = asArray(options.bugTracker);
  const attempts = asArray(options.attempts);
  const foundByPhase = collectPhaseDetectedCounts({
    meetingResult: options.meetingResult ?? null,
    designReview: options.designReview ?? null,
    attempts,
    bugs,
    phaseFindings: options.phaseFindings ?? null,
  });
  const { injectedByPhase, escapedFromPhase, unknownOriginCount } = collectDefectOriginBuckets(bugs);

  const phases = DEFECT_AMPLIFICATION_PHASES.map(phase => {
    const found = foundByPhase[phase.id];
    const injected = injectedByPhase[phase.id];
    const escapedToLater = escapedFromPhase[phase.id];
    const totalPresent = found + escapedToLater;
    const detectionEfficiencyPct = totalPresent > 0 ? round1((found / totalPresent) * 100) : null;
    return {
      phaseId: phase.id,
      label: phase.label,
      found,
      injected,
      escapedToLater,
      detectionEfficiencyPct,
    };
  });

  const totalDetected = phases.reduce((sum, p) => sum + p.found, 0);
  const totalAttributedOrigins = phases.reduce((sum, p) => sum + p.injected, 0);
  return {
    hasEvidence: totalDetected > 0 || bugs.length > 0,
    totalDetected,
    totalAttributedOrigins,
    unknownOriginCount,
    phases,
  };
}

const PRIOR_RELEASE_FLAG_KEYS = ['foundInRelease', 'fromPreviousRelease', 'affectedRelease', 'introducedInRelease'];

function hasPriorReleaseMatch(bug, context) {
  if (!bug || typeof bug !== 'object') return false;
  if (bug.discoveredAfterDelivery === true) return true;
  if (PRIOR_RELEASE_FLAG_KEYS.some(key => Boolean(bug[key]))) return true;
  if (context.previousDeliveryCommit
      && (bug.originCommit === context.previousDeliveryCommit || bug.firstSeenCommit === context.previousDeliveryCommit)) {
    return true;
  }
  return Boolean(context.parentRunId && bug.firstSeenRunId === context.parentRunId);
}

function isPostDeliveryDefect(bug, context) {
  const explicit = String(bug?.classification ?? '').trim().toLowerCase();
  if (explicit === 'defect') return true;
  if (explicit === 'error') return false;
  const stage = String(bug?.stage ?? '').trim().toLowerCase();
  if (stage === 'post_delivery') return true;
  if (stage === 'pre_delivery') return false;
  return hasPriorReleaseMatch(bug, context);
}

/**
 * E6: Separate pre-delivery Errors from post-delivery Defects using per-issue delivery evidence.
 */
export function classifyErrorsAndDefects(options = {}) {
  const bugs = asArray(options.bugTracker);
  const attempts = asArray(options.attempts);
  const isIteration = Boolean(options.isIteration || options.parentRunId || options.previousDeliveryCommit);
  const context = {
    isIteration,
    parentRunId: options.parentRunId ?? null,
    previousDeliveryCommit: options.previousDeliveryCommit ?? null,
  };
  const hasEvidence = bugs.length > 0 || attempts.length > 0;
  const errors = [];
  const defects = [];

  for (const bug of bugs) {
    if (isPostDeliveryDefect(bug, context)) defects.push(bug);
    else errors.push(bug);
  }
  return {
    hasEvidence,
    isIteration,
    errorCount: errors.length,
    defectCount: defects.length,
    errors,
    defects,
  };
}

function renderDefectAmplificationSection(defectAmplification) {
  const lines = [
    '## 七、Defect Amplification（缺陷放大统计与各阶段检出效率）',
    '',
  ];
  if (!defectAmplification?.hasEvidence) {
    lines.push('- **统计状态**：未提供（本次运行暂无各阶段检出与根因归因证据）', '');
    return lines;
  }
  lines.push(
    '| 工程阶段 | 本阶段发现数 | 源头归因于本阶段 | 逃逸至下游数 | 阶段检出效率（DRE） |',
    '| --- | --- | --- | --- | --- |',
    ...defectAmplification.phases.map(p => {
      const dre = p.detectionEfficiencyPct === null ? '未提供' : `\`${p.detectionEfficiencyPct}%\``;
      return `| ${escapeCell(p.label)} | ${p.found} | ${p.injected} | ${p.escapedToLater} | ${dre} |`;
    }),
    '',
    `- **汇总**：各阶段累计发现 \`${defectAmplification.totalDetected}\` 项，可归因源头 \`${defectAmplification.totalAttributedOrigins}\` 项，未归因源头 \`${defectAmplification.unknownOriginCount}\` 项。`,
    '',
  );
  return lines;
}

function formatErrorDefectLine(errorDefectSplit) {
  if (!errorDefectSplit?.hasEvidence) return '未提供（无执行与缺陷记录）';
  const modeNote = errorDefectSplit.isIteration ? '（迭代运行：按每条问题的交付前后证据区分）' : '（首次交付前：按每条问题的交付前后证据区分）';
  return `交付前 Error \`${errorDefectSplit.errorCount}\` 项 / 交付后 Defect \`${errorDefectSplit.defectCount}\` 项${modeNote}`;
}

function renderPspMarkdown({ spec, size, effort, quality, scheduleCost, governance, estimateDeviation, deviationSection, pipRecommendations, defectAmplification, errorDefectSplit }) {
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
    `| 独立接口/E2E 验收、代码审查与冷启交付 | ${effort.verificationReviewMs} ms | **${effort.verificationReviewPct}%** |`,
    '',
    '## 三、Quality（质量与缺陷收敛）',
    '',
    `- **一次通过率（First-Pass Yield）**：${formatFirstPassYield(quality)}`,
    `- **缺陷总数与收敛**：发现 \`${quality.totalDefects}\` 项（Sev1: ${quality.sev1Count}, Sev2: ${quality.sev2Count}, Sev3: ${quality.sev3Count}），已关闭 \`${quality.closedDefects}\` 项，遗留开放 \`${quality.openDefects}\` 项`,
    `- **Error / Defect 区分**：${formatErrorDefectLine(errorDefectSplit)}`,
    `- **累计缺陷密度（DD）**：\`${quality.defectDensity} 缺陷/KLOC\``,
    '',
    '## 四、Schedule & Cost（进度估算、流程治理与资源消耗）',
    '',
    `- **人工等价 PERT 估算**：\`${scheduleCost.pertExpectedHours} h\`（±${scheduleCost.pertStdDevHours} h）`,
    `- **Agent 流水线实际端到端耗时**：\`${scheduleCost.actualDurationSeconds} s\``,
    `- **工作流版本与人工治理**：版本 \`${governance.workflowVersionTag}\` · 人工门禁 \`${governance.humanGates}\` 次 · 暂停 \`${governance.pauses}\` 次 · 单节点重试 \`${governance.retries}\` 次 · 检查点回滚 \`${governance.rollbacks}\` 次`,
    `- **模型调用总计**：\`${scheduleCost.llmCalls}\` 次（Input Token: \`${scheduleCost.inputTokens ?? '未知'}\`，Output Token: \`${scheduleCost.outputTokens ?? '未知'}\`，未知用量调用 \`${scheduleCost.unknownUsageCalls}\` 次）`,
    '',
    ...(scheduleCost.byStage.length ? [
      '### 各阶段模型用量（占比仅按已知输入与输出 Token 计算）',
      '',
      '| 阶段 | 调用 | 输入 | 输出 | 占比 | 未知用量调用 |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...scheduleCost.byStage.map(row => '| ' + [row.label, row.calls, row.inputTokens ?? '未知', row.outputTokens ?? '未知',
        row.sharePct == null ? '—' : row.sharePct + '%', row.unknownUsageCalls].join(' | ') + ' |'),
      '',
    ] : []),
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
    ...renderDefectAmplificationSection(defectAmplification),
  ].join('\n');
}

function computePspScheduleCost(schedule, effort, usage) {
  const recorded = usage ?? {};
  return {
    pertExpectedHours: schedule?.totalExpectedHours ?? 0,
    pertStdDevHours: schedule?.criticalPathStdDev ?? 0,
    totalStoryPoints: schedule?.totalStoryPoints ?? 0,
    actualDurationSeconds: round1(effort.totalDurationMs / 1000),
    byStage: asArray(recorded.byStage),
    llmCalls: recorded.calls ?? 0,
    inputTokens: recorded.inputTokens ?? null,
    outputTokens: recorded.outputTokens ?? null,
    unknownUsageCalls: recorded.unknownUsageCalls ?? 0,
  };
}

function computePspGovernance(controlMetrics, workflowVersionTag) {
  return {
    workflowVersionTag: workflowVersionTag || 'default',
    humanGates: toNonNegNumber(controlMetrics?.humanGates),
    pauses: toNonNegNumber(controlMetrics?.pauses),
    retries: toNonNegNumber(controlMetrics?.retries),
    rollbacks: toNonNegNumber(controlMetrics?.rollbacks),
  };
}

/**
 * Pure deterministic PSP (Personal/Team Software Process) Metrics & Postmortem / PIP Report.
 */
export function buildPspPostmortemReport(options = {}) {
  const spec = options.spec ?? null;
  const tasks = asArray(options.tasks);
  const staticAudit = options.staticAudit ?? null;
  const size = computePspSize(spec, tasks, staticAudit);
  const effort = computePspEffort(options.nodeTraces, options.durationMs);
  const quality = computePspQuality(options.bugTracker, options.attempts, size.kloc);
  const scheduleCost = computePspScheduleCost(options.schedule, effort, options.usage);
  const governance = computePspGovernance(options.controlMetrics, options.workflowVersionTag);
  const pipRecommendations = buildFactualPipRecommendations({ bugs: asArray(options.bugTracker), quality, staticAudit, size });
  const history = options.deviationHistory ?? options.history ?? [];
  const estimateDeviation = computeEstimateDeviation({ tasks, actuals: options.actuals ?? {}, history });
  const deviationSection = buildEstimateDeviationSection(estimateDeviation);
  const defectAmplification = buildDefectAmplificationStats(options);
  const errorDefectSplit = classifyErrorsAndDefects(options);
  const markdown = renderPspMarkdown({
    spec,
    size,
    effort,
    quality,
    scheduleCost,
    governance,
    estimateDeviation,
    deviationSection,
    pipRecommendations,
    defectAmplification,
    errorDefectSplit,
  });

  return {
    size,
    effort,
    quality,
    scheduleCost,
    governance,
    pipRecommendations,
    estimateDeviation,
    defectAmplification,
    errorDefectSplit,
    markdown,
  };
}

