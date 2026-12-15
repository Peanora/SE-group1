const DEFAULT_THRESHOLDS = Object.freeze({
  maxSuccessRateDropPct: 0.1,
  maxRtmDropPct: 5,
  maxPspMaeIncreasePct: 10,
  maxDreDropPct: 10,
  maxDurationRegressionPct: 35,
  maxTokenRegressionPct: 35,
  consecutiveFileWriteLimit: 4,
  totalFileWriteLimit: 5,
});

export const PROJECTEVAL_CASES = Object.freeze([
  {
    id: 'projecteval-01-bmi',
    source: 'RyanLoil/ProjectEval#1',
    name: 'ProjectEval #1 · BMI Calculator',
    complexity: 'light',
    requirement: 'Create a web page for a BMI calculator.',
  },
  {
    id: 'projecteval-06-todo',
    source: 'RyanLoil/ProjectEval#6',
    name: 'ProjectEval #6 · Todo Application',
    complexity: 'medium',
    requirement: 'Create a website for a Todo application, additional chart for analysis will be better.',
  },
  {
    id: 'projecteval-07-budget',
    source: 'RyanLoil/ProjectEval#7',
    name: 'ProjectEval #7 · Budget Control',
    complexity: 'medium',
    requirement: 'Create a website for a budget control application with a chart for tracing the changing of the balance.',
  },
]);

export const BUILTIN_CASES = Object.freeze([
  {
    id: 'builtin-todo',
    source: 'Taskflow/builtin#todo',
    name: '标准样例 · 待办清单 (Todo)',
    complexity: 'light',
    requirement: '做一个全栈待办清单 Web 应用，支持新增待办、标记完成、按全部/未完成/已完成筛选、删除待办，数据持久化到 SQLite，页面简洁清晰。',
  },
  {
    id: 'builtin-ledger',
    source: 'Taskflow/builtin#ledger',
    name: '标准样例 · 个人记账系统',
    complexity: 'medium',
    requirement: '做一个个人记账全栈 Web 应用，支持新增收入/支出记录、按分类筛选、删除记录、统计总收入/总支出/结余并展示分类汇总，数据持久化到 SQLite。',
  },
  {
    id: 'builtin-event',
    source: 'Taskflow/builtin#event',
    name: '标准样例 · 活动报名系统',
    complexity: 'medium',
    requirement: '做一个活动报名管理全栈 Web 应用，支持创建活动、查看剩余名额、用户报名与取消报名（名额联动且不超卖）、查询报名名单，数据持久化到 SQLite。',
  },
]);

export function resolveBenchmarkCases(suite = 'projecteval', filterIds = []) {
  const catalog = suite === 'builtin'
    ? BUILTIN_CASES
    : suite === 'all'
      ? [...PROJECTEVAL_CASES, ...BUILTIN_CASES]
      : PROJECTEVAL_CASES;
  if (!filterIds.length) return [...catalog];
  const wanted = new Set(filterIds.map(id => String(id).trim().toLowerCase()).filter(Boolean));
  return catalog.filter(item => wanted.has(item.id.toLowerCase()));
}

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function averageNullable(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!valid.length) return null;
  return round1(valid.reduce((sum, v) => sum + v, 0) / valid.length);
}

function extractWritePath(event) {
  if (!event || typeof event !== 'object') return null;
  const tool = String(event.tool || event.toolName || '').toLowerCase();
  if (/write_file|edit_file|create_file/.test(tool)) {
    const raw = event.filePath || event.path || (event.args && event.args.path) || '';
    return String(raw).trim() || null;
  }
  const message = String(event.message || event.detail || '');
  const match = message.match(/(?:write_file|edit_file)\s*\(([^)]+)\)/i);
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

function isPassingTestEvent(event) {
  const tool = String(event?.tool || event?.toolName || '').toLowerCase();
  const text = `${tool} ${String(event?.message || '')} ${String(event?.detail || '')}`.toLowerCase();
  if (/run_self_check|probe_browser|run_tests/.test(text) && /pass|成功|ok|通过/.test(text)) {
    return !/fail|失败|error/.test(text);
  }
  return false;
}

function inspectWriteEvents(progressEvents, thresholds) {
  const totalCounts = new Map();
  const consecutiveCounts = new Map();
  let lastPath = null;
  let maxConsecutive = 0;

  for (const event of progressEvents) {
    if (isPassingTestEvent(event)) {
      consecutiveCounts.clear();
      lastPath = null;
      continue;
    }
    const targetPath = extractWritePath(event);
    if (!targetPath) continue;
    totalCounts.set(targetPath, (totalCounts.get(targetPath) || 0) + 1);
    const nextConsecutive = targetPath === lastPath ? (consecutiveCounts.get(targetPath) || 0) + 1 : 1;
    consecutiveCounts.set(targetPath, nextConsecutive);
    lastPath = targetPath;
    if (nextConsecutive > maxConsecutive) maxConsecutive = nextConsecutive;
  }

  const repeatedFiles = [...totalCounts.entries()]
    .filter(([, count]) => count >= thresholds.totalFileWriteLimit)
    .map(([file, count]) => ({ file, count }));
  const maxTotal = repeatedFiles.reduce((acc, item) => Math.max(acc, item.count), 0);
  const loopByWrites = maxConsecutive >= thresholds.consecutiveFileWriteLimit || repeatedFiles.length > 0;
  return { loopByWrites, repeatedFiles, maxConsecutive, maxTotal };
}

export function detectCodingLoop(result = {}, progressEvents = [], customThresholds = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...customThresholds };
  const writeStats = inspectWriteEvents(Array.isArray(progressEvents) ? progressEvents : [], thresholds);
  const errorBlob = [
    result?.error,
    result?.summary?.headline,
    ...(Array.isArray(result?.attempts) ? result.attempts.map(a => a?.error || a?.coderError || '') : []),
  ].filter(Boolean).join(' | ');
  const stallMatch = /no-tool|stall|dead\s*loop|死循环|max\s*turns|exceeded.*turns|连续.*未调用工具/i.test(errorBlob);

  const reasons = [];
  if (writeStats.maxConsecutive >= thresholds.consecutiveFileWriteLimit) {
    reasons.push(`同一文件连续覆写 ${writeStats.maxConsecutive} 次未触发有效自检`);
  }
  if (writeStats.repeatedFiles.length > 0) {
    const brief = writeStats.repeatedFiles.map(f => `${f.file}(${f.count}次)`).join(', ');
    reasons.push(`高频重复改写文件：${brief}`);
  }
  if (stallMatch) {
    reasons.push('触发编码循环停滞/轮次耗尽告警');
  }

  return {
    detected: writeStats.loopByWrites || stallMatch,
    maxConsecutiveWrites: writeStats.maxConsecutive,
    maxTotalWrites: writeStats.maxTotal,
    repeatedFiles: writeStats.repeatedFiles,
    stallMatched: stallMatch,
    reason: reasons.join('；') || null,
  };
}

function computeOverallDrePct(pspReport) {
  const phases = pspReport?.defectAmplification?.phases;
  if (!Array.isArray(phases) || !pspReport?.defectAmplification?.hasEvidence) return null;
  let totalFound = 0;
  let totalEscaped = 0;
  for (const phase of phases) {
    if (phase.id === 'post_release') continue;
    totalFound += Number(phase.found || 0);
    totalEscaped += Number(phase.escapedToLater || 0);
  }
  const denom = totalFound + totalEscaped;
  if (denom <= 0) return null;
  return round1((totalFound / denom) * 100);
}

function extractRtmCoveragePct(result) {
  const summary = result?.rtm?.summary || result?.rtmReport?.summary || null;
  if (!summary) return null;
  const direct = finiteOrNull(summary.verificationPassPct);
  if (direct !== null) return round1(direct);
  const total = Number(summary.totalRequirements ?? summary.total ?? 0);
  const verified = Number(summary.verifiedCount ?? 0);
  return total > 0 ? round1((verified / total) * 100) : null;
}

function extractUsageStats(result, psp) {
  const usage = result.usage || {};
  const inputTokens = finiteOrNull(usage.inputTokens);
  const outputTokens = finiteOrNull(usage.outputTokens);
  const hasSplit = inputTokens !== null || outputTokens !== null;
  const totalTokens = hasSplit ? (inputTokens || 0) + (outputTokens || 0) : finiteOrNull(usage.totalTokens);
  const pspCalls = psp && psp.scheduleCost ? psp.scheduleCost.llmCalls : 0;
  return {
    llmCalls: Number(usage.calls ?? pspCalls ?? 0),
    inputTokens,
    outputTokens,
    totalTokens,
  };
}

function extractQualityStats(psp) {
  const maeRaw = psp && psp.estimateDeviation && psp.estimateDeviation.summary
    ? finiteOrNull(psp.estimateDeviation.summary.mae)
    : null;
  const quality = (psp && psp.quality) || {};
  const split = (psp && psp.errorDefectSplit) || {};
  return {
    pspDeviationMaePct: maeRaw !== null ? round2(maeRaw) : null,
    drePct: computeOverallDrePct(psp),
    totalDefects: Number(quality.totalDefects || 0),
    errorCount: Number(split.errorCount || 0),
    defectCount: Number(split.defectCount || 0),
  };
}

function resolveFailureReason(delivered, result) {
  if (delivered) return null;
  const headline = result.summary ? result.summary.headline : '';
  return String(result.error || headline || '未通过交付门禁').slice(0, 240);
}

function isDeliveredResult(res) {
  return Boolean(res.ok === true || res.status === 'delivered' || res.delivered === true);
}

export function extractCaseMetrics(caseDef, result = {}, progressEvents = []) {
  const safeResult = result || {};
  const delivered = isDeliveredResult(safeResult);
  const durationMs = Number(safeResult.durationMs || 0);
  const psp = safeResult.pspReport || safeResult.psp || null;
  const attempts = Array.isArray(safeResult.attempts)
    ? safeResult.attempts.length
    : Number(safeResult.attemptCount || 0);

  return {
    id: caseDef.id,
    source: caseDef.source || caseDef.id,
    name: caseDef.name || caseDef.id,
    complexity: caseDef.complexity || 'medium',
    delivered,
    status: safeResult.status || (delivered ? 'delivered' : 'failed'),
    durationMs,
    durationSec: round1(durationMs / 1000) ?? 0,
    ...extractUsageStats(safeResult, psp),
    rtmCoveragePct: extractRtmCoveragePct(safeResult),
    ...extractQualityStats(psp),
    attempts,
    codingLoop: detectCodingLoop(safeResult, progressEvents),
    failureReason: resolveFailureReason(delivered, safeResult),
  };
}

export function summarizeBenchmarkRun(meta = {}, cases = []) {
  const totalCases = cases.length;
  const passedCases = cases.filter(c => c.delivered).length;
  const deliverySuccessRatePct = totalCases > 0 ? round1((passedCases / totalCases) * 100) : 0;
  const totalTokens = cases.reduce((sum, c) => sum + (c.totalTokens || 0), 0);
  const totalCalls = cases.reduce((sum, c) => sum + (c.llmCalls || 0), 0);
  const codingLoopCases = cases.filter(c => c.codingLoop?.detected).map(c => c.id);

  return {
    runId: meta.runId || `bench-${Date.now()}`,
    timestamp: meta.timestamp || new Date().toISOString(),
    commitSha: meta.commitSha || 'unknown',
    branch: meta.branch || 'unknown',
    model: meta.model || 'unknown',
    suite: meta.suite || 'projecteval',
    mode: meta.mode || 'live',
    totalCases,
    passedCases,
    deliverySuccessRatePct,
    avgDurationSec: averageNullable(cases.map(c => c.durationSec)) ?? 0,
    totalCalls,
    totalTokens,
    avgRtmCoveragePct: averageNullable(cases.map(c => c.rtmCoveragePct)),
    avgPspDeviationMaePct: averageNullable(cases.map(c => c.pspDeviationMaePct)),
    avgDrePct: averageNullable(cases.map(c => c.drePct)),
    codingLoopCases,
    cases,
  };
}

function pushMetricDropAlert(alerts, { metric, label, prev, curr, maxDrop, unit }) {
  if (prev === null || curr === null) return;
  const drop = round1(prev - curr);
  if (drop >= maxDrop) {
    alerts.push({
      severity: 'warning',
      metric,
      message: `${label} 下降 ${drop}${unit}（${prev}${unit} → ${curr}${unit}）`,
    });
  }
}

function pushRelativeRegressionAlert(alerts, { metric, label, prev, curr, maxPct, unit }) {
  if (!prev || prev <= 0 || curr === null) return;
  const pct = round1(((curr - prev) / prev) * 100);
  if (pct >= maxPct) {
    alerts.push({
      severity: 'warning',
      metric,
      message: `${label} 上升 ${pct}%（${prev}${unit} → ${curr}${unit}）`,
    });
  }
}

export function detectQualityDegradation(currentRun, previousRun = null, customThresholds = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...customThresholds };
  const alerts = [];

  if (currentRun.codingLoopCases?.length > 0) {
    alerts.push({
      severity: 'critical',
      metric: 'codingLoop',
      message: `检测到编码死循环/重复覆写风险（${currentRun.codingLoopCases.join(', ')}）`,
    });
  }

  if (previousRun) {
    const successDrop = round1(previousRun.deliverySuccessRatePct - currentRun.deliverySuccessRatePct);
    if (successDrop >= thresholds.maxSuccessRateDropPct) {
      alerts.push({
        severity: 'critical',
        metric: 'deliverySuccessRatePct',
        message: `交付成功率下降 ${successDrop}%（${previousRun.deliverySuccessRatePct}% → ${currentRun.deliverySuccessRatePct}%）`,
      });
    }
    pushMetricDropAlert(alerts, {
      metric: 'avgRtmCoveragePct',
      label: '平均 RTM 覆盖率',
      prev: previousRun.avgRtmCoveragePct,
      curr: currentRun.avgRtmCoveragePct,
      maxDrop: thresholds.maxRtmDropPct,
      unit: '%',
    });
    pushMetricDropAlert(alerts, {
      metric: 'avgDrePct',
      label: '平均 DRE 缺陷清除率',
      prev: previousRun.avgDrePct,
      curr: currentRun.avgDrePct,
      maxDrop: thresholds.maxDreDropPct,
      unit: '%',
    });
    if (previousRun.avgPspDeviationMaePct !== null && currentRun.avgPspDeviationMaePct !== null) {
      const maeIncrease = round1(currentRun.avgPspDeviationMaePct - previousRun.avgPspDeviationMaePct);
      if (maeIncrease >= thresholds.maxPspMaeIncreasePct) {
        alerts.push({
          severity: 'warning',
          metric: 'avgPspDeviationMaePct',
          message: `PSP 估算偏差 MAE 恶化 +${maeIncrease}%（${previousRun.avgPspDeviationMaePct}% → ${currentRun.avgPspDeviationMaePct}%）`,
        });
      }
    }
    pushRelativeRegressionAlert(alerts, {
      metric: 'avgDurationSec',
      label: '平均交付耗时',
      prev: previousRun.avgDurationSec,
      curr: currentRun.avgDurationSec,
      maxPct: thresholds.maxDurationRegressionPct,
      unit: 's',
    });
    pushRelativeRegressionAlert(alerts, {
      metric: 'totalTokens',
      label: '总 Token 消耗',
      prev: previousRun.totalTokens,
      curr: currentRun.totalTokens,
      maxPct: thresholds.maxTokenRegressionPct,
      unit: '',
    });
  }

  const hasCritical = alerts.some(a => a.severity === 'critical');
  const severity = hasCritical ? 'critical' : alerts.length > 0 ? 'warning' : 'ok';
  return { degraded: alerts.length > 0, severity, alerts, baselineCommit: previousRun?.commitSha || null };
}

function fmtPct(value) {
  return value === null || value === undefined ? '未提供' : `${value}%`;
}

function fmtDelta(curr, prev, suffix = '', lowerIsBetter = false) {
  if (curr === null || curr === undefined || prev === null || prev === undefined) return '—';
  const diff = round1(curr - prev);
  if (diff === 0) return '0';
  const sign = diff > 0 ? '+' : '';
  const good = lowerIsBetter ? diff < 0 : diff > 0;
  return `${good ? '▲' : '▼'} ${sign}${diff}${suffix}`;
}

export function renderTrendSvg(history = []) {
  const recent = history.slice(-12);
  const width = 760;
  const height = 300;
  const pad = { top: 44, right: 32, bottom: 52, left: 54 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const xPos = idx => (recent.length <= 1 ? pad.left + plotW / 2 : pad.left + (idx / (recent.length - 1)) * plotW);
  const yPos = pct => pad.top + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const gridLines = [0, 25, 50, 75, 100].map(v => {
    const y = yPos(v).toFixed(1);
    return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#e2e8f0" stroke-dasharray="4 4" />`
      + `<text x="${pad.left - 8}" y="${Number(y) + 4}" text-anchor="end" font-size="11" fill="#64748b">${v}%</text>`;
  }).join('\n  ');

  const successPts = recent.map((r, i) => `${xPos(i).toFixed(1)},${yPos(r.deliverySuccessRatePct).toFixed(1)}`).join(' ');
  const rtmValid = recent.map((r, i) => ({ x: xPos(i), v: r.avgRtmCoveragePct })).filter(p => p.v !== null);
  const rtmPts = rtmValid.map(p => `${p.x.toFixed(1)},${yPos(p.v).toFixed(1)}`).join(' ');

  const xLabels = recent.map((r, i) => {
    const x = xPos(i).toFixed(1);
    const label = String(r.commitSha || '').slice(0, 7) || `#${i + 1}`;
    return `<text x="${x}" y="${height - 18}" text-anchor="middle" font-size="11" fill="#475569">${label}</text>`;
  }).join('\n  ');

  const dots = recent.map((r, i) => {
    const cx = xPos(i).toFixed(1);
    const cy = yPos(r.deliverySuccessRatePct).toFixed(1);
    const rtmDot = r.avgRtmCoveragePct !== null
      ? `<circle cx="${cx}" cy="${yPos(r.avgRtmCoveragePct).toFixed(1)}" r="4" fill="#10b981" />`
      : '';
    return `<circle cx="${cx}" cy="${cy}" r="4.5" fill="#2563eb" /><text x="${cx}" y="${Number(cy) - 9}" text-anchor="middle" font-size="10" fill="#1e3a8a">${r.deliverySuccessRatePct}%</text>${rtmDot}`;
  }).join('\n  ');

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #ffffff;">`,
    `  <text x="${pad.left}" y="24" font-size="15" font-weight="600" fill="#0f172a">Taskflow Benchmark 质量趋势（交付成功率 &amp; RTM 覆盖率）</text>`,
    `  <rect x="${width - 250}" y="12" width="10" height="10" rx="2" fill="#2563eb" /><text x="${width - 235}" y="21" font-size="11" fill="#334155">交付成功率</text>`,
    `  <rect x="${width - 155}" y="12" width="10" height="10" rx="2" fill="#10b981" /><text x="${width - 140}" y="21" font-size="11" fill="#334155">RTM 覆盖率</text>`,
    `  ${gridLines}`,
    recent.length > 1 ? `  <polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="${successPts}" />` : '',
    rtmValid.length > 1 ? `  <polyline fill="none" stroke="#10b981" stroke-width="2" stroke-dasharray="6 3" points="${rtmPts}" />` : '',
    `  ${dots}`,
    `  ${xLabels}`,
    '</svg>',
    '',
  ].filter(Boolean).join('\n');
}

function resolveStatusBadge(severity) {
  if (severity === 'critical') return '🚨 严重质量退化（CRITICAL）';
  if (severity === 'warning') return '⚠️ 指标波动告警（WARNING）';
  return '✅ 巡检通过（OK）';
}

function buildKpiTableLines(currentRun, prev) {
  const prevSuccess = prev ? `${prev.deliverySuccessRatePct}%` : '—';
  const prevDuration = prev ? `${prev.avgDurationSec}s` : '—';
  const prevTokens = prev ? `${prev.totalTokens}` : '—';
  const prevRtm = prev ? fmtPct(prev.avgRtmCoveragePct) : '—';
  const prevMae = prev ? fmtPct(prev.avgPspDeviationMaePct) : '—';
  const prevDre = prev ? fmtPct(prev.avgDrePct) : '—';
  const prevLoops = prev ? prev.codingLoopCases.length : '—';
  const loopStatus = currentRun.codingLoopCases.length > 0 ? '🚨 异常' : '✅ 正常';
  return [
    '## 一、核心 KPI 汇总（对比上一基线）',
    '',
    '| 指标 | 本次结果 | 上次基线 | 变化 |',
    '| --- | --- | --- | --- |',
    `| 交付成功率 | **${currentRun.deliverySuccessRatePct}%** (${currentRun.passedCases}/${currentRun.totalCases}) | ${prevSuccess} | ${fmtDelta(currentRun.deliverySuccessRatePct, prev?.deliverySuccessRatePct, '%')} |`,
    `| 平均端到端耗时 | ${currentRun.avgDurationSec}s | ${prevDuration} | ${fmtDelta(currentRun.avgDurationSec, prev?.avgDurationSec, 's', true)} |`,
    `| 总 Token 消耗（调用数） | ${currentRun.totalTokens} (${currentRun.totalCalls} calls) | ${prevTokens} | ${fmtDelta(currentRun.totalTokens, prev?.totalTokens, '', true)} |`,
    `| 平均 RTM 需求覆盖率 | ${fmtPct(currentRun.avgRtmCoveragePct)} | ${prevRtm} | ${fmtDelta(currentRun.avgRtmCoveragePct, prev?.avgRtmCoveragePct, '%')} |`,
    `| 平均 PSP 估算偏差 MAE | ${fmtPct(currentRun.avgPspDeviationMaePct)} | ${prevMae} | ${fmtDelta(currentRun.avgPspDeviationMaePct, prev?.avgPspDeviationMaePct, '%', true)} |`,
    `| 平均 DRE 缺陷清除率 | ${fmtPct(currentRun.avgDrePct)} | ${prevDre} | ${fmtDelta(currentRun.avgDrePct, prev?.avgDrePct, '%')} |`,
    `| 编码死循环命中数 | ${currentRun.codingLoopCases.length} | ${prevLoops} | ${loopStatus} |`,
    '',
  ];
}

function formatCaseRow(item) {
  const loopCell = item.codingLoop && item.codingLoop.detected ? `🚨 ${item.codingLoop.reason}` : '✅ 正常';
  const noteRaw = item.delivered ? `通过（${item.attempts} 轮）` : (item.failureReason || '失败');
  const tokensCell = item.totalTokens ?? '未知';
  return `| ${item.name} (\`${item.source}\`) | ${item.delivered ? '✅' : '❌'} | ${item.durationSec}s | ${item.llmCalls} / ${tokensCell} | ${fmtPct(item.rtmCoveragePct)} | ${fmtPct(item.pspDeviationMaePct)} | ${fmtPct(item.drePct)} | ${loopCell} | ${noteRaw.replace(/\|/g, '/')} |`;
}

export function renderBenchmarkReport(currentRun, history = [], degradation = { degraded: false, severity: 'ok', alerts: [] }) {
  const prev = history.length >= 2 ? history[history.length - 2] : null;
  const lines = [
    '# Taskflow 定时 Benchmark & 质量巡检报告',
    '',
    `- **巡检结论**：${resolveStatusBadge(degradation.severity)}`,
    `- **被测版本**：\`${currentRun.commitSha}\`（分支 \`${currentRun.branch}\`）`,
    `- **执行时间**：${currentRun.timestamp}`,
    `- **测试套件 / 模型 / 模式**：\`${currentRun.suite}\` · \`${currentRun.model}\` · \`${currentRun.mode}\``,
    '',
  ];

  if (degradation.degraded) {
    lines.push('## 质量退化告警', '');
    for (const alert of degradation.alerts) {
      lines.push(`- **[${alert.severity.toUpperCase()}]** ${alert.message}`);
    }
    lines.push('');
  }

  lines.push(
    ...buildKpiTableLines(currentRun, prev),
    '## 二、逐题实测明细',
    '',
    '| 题源 / 样例 | 交付 | 耗时 | 调用 / Token | RTM 覆盖率 | PSP MAE | DRE | 编码循环检测 | 备注 / 失败原因 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...currentRun.cases.map(formatCaseRow),
    '',
    '## 三、连续版本趋势图',
    '',
    '![Benchmark 质量趋势图](./trend.svg)',
    '',
    '| 版本 Commit | 时间 | 套件 | 成功率 | 平均耗时 | 总 Token | RTM 覆盖率 | 编码死循环 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  );

  for (const run of history.slice(-10)) {
    lines.push(
      `| \`${run.commitSha}\` | ${String(run.timestamp).slice(0, 16).replace('T', ' ')} | ${run.suite} | ${run.deliverySuccessRatePct}% (${run.passedCases}/${run.totalCases}) | ${run.avgDurationSec}s | ${run.totalTokens} | ${fmtPct(run.avgRtmCoveragePct)} | ${run.codingLoopCases.length} |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}
