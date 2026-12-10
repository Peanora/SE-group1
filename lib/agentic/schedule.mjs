const EPS = 1e-6;
const MEASURABLE_METRICS = [
  { key: 'modelCalls', label: '模型调用次数', unit: '次' },
  { key: 'codingRounds', label: '编码轮次', unit: '轮' },
  { key: 'changedLoc', label: '改动行数', unit: '行' },
];

const round2 = value => Number(Number(value).toFixed(2));
const round4 = value => Number(Number(value).toFixed(4));

// null / 空串 / undefined 是“未提供”，不能经 Number() 变成 0。
const finiteOrNaN = value => {
  if (value === null || value === undefined || value === '') return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
};

function createMeasurableTotals() {
  return Object.fromEntries(MEASURABLE_METRICS.map(({ key }) => [key, 0]));
}

function createMeasurableCounts() {
  return Object.fromEntries(MEASURABLE_METRICS.map(({ key }) => [key, 0]));
}

function computeMetricPert({ optimistic: o, mostLikely: m, pessimistic: p }) {
  return {
    expected: round2((o + 4 * m + p) / 6),
    stdDev: round2((p - o) / 6),
  };
}

function normalizeMeasurableMetric(rawMetric) {
  const candidate = rawMetric && typeof rawMetric === 'object' ? rawMetric : null;
  if (!candidate) {
    return {
      source: 'omitted',
      optimistic: undefined,
      mostLikely: undefined,
      pessimistic: undefined,
      expected: undefined,
      stdDev: undefined,
    };
  }

  const parsedO = finiteOrNaN(candidate.optimistic ?? candidate.o);
  const parsedM = finiteOrNaN(candidate.mostLikely ?? candidate.m);
  const parsedP = finiteOrNaN(candidate.pessimistic ?? candidate.p);
  if (![parsedO, parsedM, parsedP].every(Number.isFinite)) {
    return {
      source: 'omitted',
      optimistic: undefined,
      mostLikely: undefined,
      pessimistic: undefined,
      expected: undefined,
      stdDev: undefined,
    };
  }

  let o = Math.max(0, round2(parsedO));
  let m = Math.max(0, round2(parsedM));
  let p = Math.max(0, round2(parsedP));
  if (o > m) [o, m] = [m, o];
  if (m > p) [m, p] = [p, m];
  if (o > m) [o, m] = [m, o];

  return {
    source: 'provided',
    optimistic: o,
    mostLikely: m,
    pessimistic: p,
    ...computeMetricPert({ optimistic: o, mostLikely: m, pessimistic: p }),
  };
}

function sumMeasurableMetrics(tasks) {
  const totals = createMeasurableTotals();
  const sampleCounts = createMeasurableCounts();
  for (const task of tasks) {
    for (const { key } of MEASURABLE_METRICS) {
      const metric = task?.estimate?.metrics?.[key];
      if (metric?.source === 'provided' && Number.isFinite(metric.expected)) {
        totals[key] += metric.expected;
        sampleCounts[key] += 1;
      }
    }
  }
  for (const key of Object.keys(totals)) totals[key] = round2(totals[key]);
  return { totals, sampleCounts };
}

function formatMeasurableCell(metric, unit) {
  if (!metric || metric.source !== 'provided') return '未提供';
  return `${metric.optimistic}/${metric.mostLikely}/${metric.pessimistic} (E:${metric.expected}${unit}, σ:${metric.stdDev})`;
}

function formatHoursCell(estimate) {
  // fallback 是引擎补出来的占位值，不是团队给的数；报表上不能显示成估出来的工时。
  if (estimate?.hoursSource === 'fallback') return '未提供';
  return `${estimate.optimisticHours ?? '—'}/${estimate.mostLikelyHours ?? '—'}/${estimate.pessimisticHours ?? '—'} (${estimate.hoursSource ?? '未提供'})`;
}

function resolveHourInputs(raw, task) {
  const fileCount = Math.max(1, Array.isArray(task.writePaths) ? task.writePaths.length : 1);
  const reqCount = Math.max(1, Array.isArray(task.requirementIds) ? task.requirementIds.length : 1);
  const defaultM = round2(Math.min(16, Math.max(2, fileCount * 1.5 + Math.min(4, reqCount * 0.5))));
  const defaultO = round2(Math.max(0.5, defaultM * 0.65));
  const defaultP = round2(Math.max(defaultM + 0.5, defaultM * 1.6));
  const hasProvidedHours = ['optimisticHours', 'mostLikelyHours', 'pessimisticHours'].some(key => {
    const value = Number(raw[key]);
    return Number.isFinite(value) && value > 0;
  });
  const hasDurationOnly = !hasProvidedHours && Number.isFinite(Number(task.duration)) && Number(task.duration) > 0;
  return {
    defaultO,
    defaultM,
    defaultP,
    hasProvidedHours,
    hasDurationOnly,
    parsedO: Number(raw.optimisticHours ?? (hasDurationOnly ? task.duration : NaN)),
    parsedM: Number(raw.mostLikelyHours ?? (hasDurationOnly ? task.duration : NaN)),
    parsedP: Number(raw.pessimisticHours ?? (hasDurationOnly ? task.duration : NaN)),
  };
}

function enforceHourBounds(o, m, p) {
  if (o > m) [o, m] = [m, o];
  if (m > p) [m, p] = [p, m];
  if (o > m) [o, m] = [m, o];
  o = Math.max(0.1, round2(o));
  m = Math.max(o, round2(m));
  p = Math.max(m, round2(p));
  return { o, m, p };
}

function normalizeHours(raw, task) {
  const inputs = resolveHourInputs(raw, task);
  let m = Number.isFinite(inputs.parsedM) && inputs.parsedM > 0 ? round2(inputs.parsedM) : inputs.defaultM;
  let o = Number.isFinite(inputs.parsedO) && inputs.parsedO > 0
    ? round2(inputs.parsedO)
    : round2(Math.max(0.5, Math.min(m, inputs.defaultO)));
  let p = Number.isFinite(inputs.parsedP) && inputs.parsedP > 0
    ? round2(inputs.parsedP)
    : round2(Math.max(m, inputs.defaultP));
  ({ o, m, p } = enforceHourBounds(o, m, p));
  return {
    o,
    m,
    p,
    hoursSource: inputs.hasProvidedHours ? 'provided' : (inputs.hasDurationOnly ? 'duration' : 'fallback'),
  };
}

function normalizeStoryPoints(raw) {
  const parsedSp = Number(raw.storyPoints);
  const storyPointsProvided = Number.isFinite(parsedSp) && parsedSp >= 1;
  return {
    storyPoints: storyPointsProvided ? Math.min(21, Math.round(parsedSp)) : undefined,
    storyPointsProvided,
  };
}

function normalizeMeasurableMetrics(raw) {
  const metrics = {};
  for (const { key } of MEASURABLE_METRICS) {
    metrics[key] = normalizeMeasurableMetric(raw.metrics?.[key] ?? raw[key]);
  }
  return metrics;
}

/**
 * Normalize PERT 3-point estimate (`0 < O <= M <= P`) and measurable D1 metrics.
 * Human-equivalent hours are scheduling reference only; story points are kept only when explicitly provided.
 */
export function normalizeTaskEstimate(rawEstimate, task = {}) {
  const raw = rawEstimate && typeof rawEstimate === 'object' ? rawEstimate : {};
  const { o, m, p, hoursSource } = normalizeHours(raw, task);
  const { storyPoints, storyPointsProvided } = normalizeStoryPoints(raw);
  const metrics = normalizeMeasurableMetrics(raw);

  return {
    optimisticHours: o,
    mostLikelyHours: m,
    pessimisticHours: p,
    hoursSource,
    storyPoints,
    storyPointsProvided,
    metrics,
  };
}

export function computePertMetrics(estimate) {
  const { optimisticHours: o, mostLikelyHours: m, pessimisticHours: p } = estimate;
  const expectedHours = round2((o + 4 * m + p) / 6);
  const stdDevHours = round2((p - o) / 6);
  const variance = round4(stdDevHours * stdDevHours);
  return { expectedHours, stdDevHours, variance };
}

function emptySchedule() {
  return {
    tasks: [],
    layers: [],
    totalExpectedHours: 0,
    totalStoryPoints: 0,
    measurableTotals: createMeasurableTotals(),
    measurableSampleCounts: createMeasurableCounts(),
    criticalPaths: [],
    criticalTaskIds: [],
    criticalEdges: [],
    criticalPathStdDev: 0,
    confidence95Range: [0, 0],
  };
}

function buildScheduleGraph(list) {
  const byId = new Map();
  const inDegree = new Map();
  const preds = new Map();
  const succs = new Map();

  for (const task of list) {
    if (!task || typeof task.id !== 'string' || !task.id.trim()) {
      throw new Error('Every scheduled task must have a non-empty string id.');
    }
    const id = task.id.trim();
    if (byId.has(id)) {
      throw new Error(`Duplicate task id in schedule: ${id}`);
    }
    const estimate = normalizeTaskEstimate(task.estimate, task);
    const pert = computePertMetrics(estimate);
    byId.set(id, {
      id,
      title: String(task.title || id).trim(),
      phase: String(task.phase || '工程任务').trim(),
      owner: String(task.owner || '全栈工程师').trim(),
      dependsOn: [],
      estimate,
      ...pert,
      layer: 0,
      es: 0,
      ef: pert.expectedHours,
      ls: 0,
      lf: pert.expectedHours,
      totalFloat: 0,
      freeFloat: 0,
      isCritical: false,
    });
    inDegree.set(id, 0);
    preds.set(id, []);
    succs.set(id, []);
  }

  for (const task of list) {
    const id = task.id.trim();
    const deps = [...new Set((Array.isArray(task.dependsOn) ? task.dependsOn : []).map(d => String(d).trim()))];
    for (const dep of deps) {
      if (!dep) continue;
      if (dep === id) {
        throw new Error(`Task DAG cycle detected: ${id} depends on itself.`);
      }
      if (!byId.has(dep)) continue;
      byId.get(id).dependsOn.push(dep);
      preds.get(id).push(dep);
      succs.get(dep).push(id);
      inDegree.set(id, inDegree.get(id) + 1);
    }
  }

  return { byId, inDegree, preds, succs };
}

function topologicalOrder(byId, inDegree, succs) {
  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const topo = [];
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i];
    topo.push(id);
    for (const next of succs.get(id)) {
      const rem = inDegree.get(next) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  if (topo.length !== byId.size) {
    const cycleNodes = [...byId.keys()].filter(id => !topo.includes(id));
    throw new Error(`Task DAG contains a dependency cycle involving: ${cycleNodes.join(', ')}`);
  }
  return topo;
}

function applyForwardPass(topo, byId, preds) {
  let totalExpectedHours = 0;
  for (const id of topo) {
    const node = byId.get(id);
    const parentIds = preds.get(id);
    if (parentIds.length === 0) {
      node.layer = 0;
      node.es = 0;
    } else {
      node.layer = Math.max(...parentIds.map(pid => byId.get(pid).layer)) + 1;
      node.es = round2(Math.max(...parentIds.map(pid => byId.get(pid).ef)));
    }
    node.ef = round2(node.es + node.expectedHours);
    if (node.ef > totalExpectedHours) totalExpectedHours = node.ef;
  }
  return round2(totalExpectedHours);
}

function applyBackwardPass(topo, byId, succs, totalExpectedHours) {
  for (let i = topo.length - 1; i >= 0; i -= 1) {
    const node = byId.get(topo[i]);
    const childIds = succs.get(topo[i]);
    node.lf = childIds.length === 0
      ? totalExpectedHours
      : round2(Math.min(...childIds.map(cid => byId.get(cid).ls)));
    node.ls = round2(node.lf - node.expectedHours);
  }
}

function applyFloatAndCriticalFlags(topo, byId, succs, totalExpectedHours) {
  for (const id of topo) {
    const node = byId.get(id);
    const rawTf = node.ls - node.es;
    node.totalFloat = Math.abs(rawTf) < EPS ? 0 : round2(Math.max(0, rawTf));
    const childIds = succs.get(id);
    const nextStart = childIds.length ? Math.min(...childIds.map(cid => byId.get(cid).es)) : totalExpectedHours;
    const rawFf = nextStart - node.ef;
    node.freeFloat = Math.abs(rawFf) < EPS ? 0 : round2(Math.max(0, rawFf));
    node.isCritical = node.totalFloat === 0;
  }
}

function extractCriticalPaths(topo, byId, succs, totalExpectedHours) {
  const criticalPaths = [];
  const criticalEdgeSet = new Set();
  const startNodes = topo.filter(id => byId.get(id).isCritical && Math.abs(byId.get(id).es) < EPS);

  const dfs = (curId, trail) => {
    if (criticalPaths.length >= 16) return;
    const cur = byId.get(curId);
    const critChildren = succs.get(curId).filter(cid => {
      const child = byId.get(cid);
      return child.isCritical && Math.abs(child.es - cur.ef) < EPS;
    });
    if (critChildren.length === 0) {
      if (Math.abs(cur.ef - totalExpectedHours) < EPS) {
        criticalPaths.push([...trail]);
        for (let idx = 0; idx < trail.length - 1; idx += 1) {
          criticalEdgeSet.add(`${trail[idx]}->${trail[idx + 1]}`);
        }
      }
      return;
    }
    for (const nextId of critChildren) {
      trail.push(nextId);
      dfs(nextId, trail);
      trail.pop();
    }
  };
  for (const startId of startNodes) {
    dfs(startId, [startId]);
  }
  return { criticalPaths, criticalEdgeSet };
}

function buildScheduleLayers(topo, byId) {
  const layerMap = new Map();
  for (const id of topo) {
    const node = byId.get(id);
    if (!layerMap.has(node.layer)) layerMap.set(node.layer, []);
    layerMap.get(node.layer).push(id);
  }
  return [...layerMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([layer, taskIds]) => ({ layer, taskIds }));
}

/**
 * Pure deterministic PERT + CPM scheduler over an acyclic task DAG.
 * Throws explicitly if a dependency cycle is detected.
 */
export function computeCpmSchedule(rawTasks = []) {
  const list = Array.isArray(rawTasks) ? rawTasks : [];
  if (!list.length) return emptySchedule();

  const { byId, inDegree, preds, succs } = buildScheduleGraph(list);
  const topo = topologicalOrder(byId, inDegree, succs);
  const totalExpectedHours = applyForwardPass(topo, byId, preds);
  applyBackwardPass(topo, byId, succs, totalExpectedHours);
  applyFloatAndCriticalFlags(topo, byId, succs, totalExpectedHours);
  const { criticalPaths, criticalEdgeSet } = extractCriticalPaths(topo, byId, succs, totalExpectedHours);

  const criticalTaskIds = topo.filter(id => byId.get(id).isCritical);
  const primaryPath = criticalPaths[0] ?? criticalTaskIds;
  const primaryVariance = primaryPath.reduce((sum, id) => sum + (byId.get(id)?.variance ?? 0), 0);
  const criticalPathStdDev = round2(Math.sqrt(primaryVariance));
  const totalStoryPoints = topo.reduce((sum, id) => sum + (byId.get(id)?.estimate?.storyPoints ?? 0), 0);
  const layers = buildScheduleLayers(topo, byId);

  const orderedTasks = list.map(t => byId.get(t.id.trim()));
  const { totals: measurableTotals, sampleCounts: measurableSampleCounts } = sumMeasurableMetrics(orderedTasks);
  const low95 = round2(Math.max(0, totalExpectedHours - 2 * criticalPathStdDev));
  const high95 = round2(totalExpectedHours + 2 * criticalPathStdDev);

  return {
    tasks: orderedTasks,
    layers,
    totalExpectedHours,
    totalStoryPoints,
    measurableTotals,
    measurableSampleCounts,
    criticalPaths,
    criticalTaskIds,
    criticalEdges: [...criticalEdgeSet],
    criticalPathStdDev,
    confidence95Range: [low95, high95],
  };
}

function formatMeasurableSummary(schedule) {
  const totals = schedule?.measurableTotals ?? createMeasurableTotals();
  const sampleCounts = schedule?.measurableSampleCounts ?? createMeasurableCounts();
  return MEASURABLE_METRICS
    .map(({ key, label, unit }) => `${label} \`${(sampleCounts[key] ?? 0) > 0 ? `${totals[key]} ${unit}` : '未提供'}\``)
    .join('、');
}

function formatCriticalPaths(schedule) {
  const criticalPaths = schedule?.criticalPaths ?? [];
  return criticalPaths.length ? criticalPaths.map(p => `\`${p.join(' → ')}\``).join('；') : '—';
}

function scheduleTitle(spec) {
  return spec?.title || 'Web 应用';
}

function scheduleLayerCount(schedule) {
  return schedule?.layers?.length ?? 0;
}

function buildScheduleOverview(schedule, spec) {
  const tasks = schedule?.tasks ?? [];
  const totalH = schedule?.totalExpectedHours ?? 0;
  const stdDev = schedule?.criticalPathStdDev ?? 0;
  const [low95, high95] = schedule?.confidence95Range ?? [totalH, totalH];

  return [
    `# 项目估算（PERT）与关键路径进度计划（CPM）：${scheduleTitle(spec)}`,
    '',
    '> 本计划由平台确定性 PERT / CPM 调度引擎自动计算生成（零模型幻觉，公式：`E = (O + 4M + P) / 6`，`σ = (P - O) / 6`，`TF = LS - ES`）。',
    '',
    '## 一、项目工期与关键路径总览',
    '',
    `- **项目总期望工期（PERT E）**：\`${totalH} h\``,
    `- **关键路径工期标准差（σ）**：\`±${stdDev} h\`（95% 置信区间：\`${low95} h ~ ${high95} h\`）`,
    `- **可度量估算合计**：${formatMeasurableSummary(schedule)}（未提供项跳过，不计 0）`,
    `- **故事点**：\`${schedule?.totalStoryPoints ?? 0} SP\`（仅在任务显式提供时计入；共 ${tasks.length} 项任务，${scheduleLayerCount(schedule)} 个拓扑分层）`,
    '- **人工等价工时**：仅作进度计算参考，不用于折算故事点；未提供时显示“未提供”。',
    `- **主关键路径（CP，TF = 0）**：${formatCriticalPaths(schedule)}`,
    '',
    '## 二、WBS 任务三点估算与 CPM 参数全表',
    '',
    '| 任务 | 名称 | 层级 | SP（如提供） | 模型调用次数 O/M/P (E, σ) | 编码轮次 O/M/P (E, σ) | 改动行数 O/M/P (E, σ) | 人工等价工时 O/M/P (h, 参考) | PERT E (h) | σ (h) | ES | EF | LS | LF | TF | FF | 关键路径 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
}

function buildScheduleTaskRows(tasks) {
  return tasks.map(t => {
    const est = t.estimate || {};
    return `| ${t.id} | ${t.title} | L${t.layer} | ${est.storyPoints ?? '—'} | ${formatMeasurableCell(est.metrics?.modelCalls, '次')} | ${formatMeasurableCell(est.metrics?.codingRounds, '轮')} | ${formatMeasurableCell(est.metrics?.changedLoc, '行')} | ${formatHoursCell(est)} | ${t.expectedHours} | ${t.stdDevHours} | ${t.es} | ${t.ef} | ${t.ls} | ${t.lf} | ${t.totalFloat} | ${t.freeFloat} | ${t.isCritical ? '**是**' : '否'} |`;
  });
}

function buildGanttLines(tasks, totalH) {
  const lines = ['', '## 三、文本甘特图（Gantt Timeline）', '', '```text'];
  const barWidth = 40;
  const scale = totalH > 0 ? barWidth / totalH : 1;
  lines.push(`Timeline: 0h ${' '.repeat(Math.max(1, barWidth - 10))} ${totalH}h`);
  for (const t of tasks) {
    const startCol = Math.min(barWidth - 1, Math.floor(t.es * scale));
    const endCol = Math.min(barWidth, Math.max(startCol + 1, Math.ceil(t.ef * scale)));
    const lfCol = Math.min(barWidth, Math.ceil(t.lf * scale));
    const chars = Array.from({ length: barWidth }, () => ' ');
    for (let c = startCol; c < endCol; c += 1) chars[c] = t.isCritical ? '#' : '=';
    for (let c = endCol; c < lfCol; c += 1) chars[c] = '.';
    const label = `${t.id.padEnd(9)} [${chars.join('')}] ${t.es}h-${t.ef}h (TF:${t.totalFloat}h${t.isCritical ? ', CP' : ''})`;
    lines.push(label);
  }
  lines.push('Legend: [#] 关键路径任务  [=] 非关键任务  [.] 总浮动时间 (TF)');
  lines.push('```', '');
  return lines;
}

export function renderSchedulePlanMarkdown(schedule, spec = {}) {
  const tasks = schedule?.tasks ?? [];
  const totalH = schedule?.totalExpectedHours ?? 0;
  return [
    ...buildScheduleOverview(schedule, spec),
    ...buildScheduleTaskRows(tasks),
    ...buildGanttLines(tasks, totalH),
  ].join('\n');
}

const toMetricNumber = value => {
  if (value === null || value === undefined || value === '') return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
};

function summarizeDeviationRates(rates) {
  const list = rates.filter(Number.isFinite);
  if (!list.length) {
    return { sampleCount: 0, mae: null, stdDev: null, meanDeviation: null };
  }
  const mean = list.reduce((sum, value) => sum + value, 0) / list.length;
  const mae = list.reduce((sum, value) => sum + Math.abs(value), 0) / list.length;
  const variance = list.reduce((sum, value) => sum + (value - mean) ** 2, 0) / list.length;
  return {
    sampleCount: list.length,
    mae: round4(mae),
    stdDev: round4(Math.sqrt(variance)),
    meanDeviation: round4(mean),
  };
}

function readHistorySample(stats) {
  const sampleCount = Number(stats?.sampleCount);
  const mae = Number(stats?.mae);
  const meanDeviation = Number(stats?.meanDeviation);
  const stdDev = Number(stats?.stdDev);
  if (!Number.isFinite(sampleCount) || sampleCount <= 0
    || !Number.isFinite(mae) || !Number.isFinite(meanDeviation) || !Number.isFinite(stdDev)) return null;
  return { sampleCount, mae, meanDeviation, stdDev };
}

function collectHistorySamples(history) {
  const buckets = new Map();
  const all = [];
  let runCount = 0;
  const runIds = [];

  for (const entry of Array.isArray(history) ? history : []) {
    const perMetric = entry?.summary?.perMetric;
    if (!perMetric || typeof perMetric !== 'object') continue;
    let used = false;
    for (const { key } of MEASURABLE_METRICS) {
      const sample = readHistorySample(perMetric[key]);
      if (!sample) continue;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(sample);
      all.push(sample);
      used = true;
    }
    if (used) {
      runCount += 1;
      if (entry.id !== undefined && entry.id !== null) runIds.push(String(entry.id));
    }
  }
  return { buckets, all, runCount, runIds };
}

function foldDeviationSamples(samples) {
  if (!samples.length) {
    return {
      runCount: 0,
      sampleCount: 0,
      mae: null,
      stdDev: null,
      meanDeviation: null,
      suggestedMultiplier: null,
      status: '未提供',
      reason: 'no_history',
    };
  }
  const count = samples.reduce((sum, sample) => sum + sample.sampleCount, 0);
  const mean = samples.reduce((sum, sample) => sum + sample.sampleCount * sample.meanDeviation, 0) / count;
  const mae = samples.reduce((sum, sample) => sum + sample.sampleCount * sample.mae, 0) / count;
  const variance = Math.max(0, samples.reduce(
    (sum, sample) => sum + sample.sampleCount * (sample.stdDev ** 2 + sample.meanDeviation ** 2),
    0,
  ) / count - mean ** 2);
  return {
    runCount: samples.length,
    sampleCount: count,
    mae: round4(mae),
    stdDev: round4(Math.sqrt(variance)),
    meanDeviation: round4(mean),
    suggestedMultiplier: round4(Math.min(3, Math.max(0.2, 1 + mean))),
    status: 'provided',
    reason: null,
  };
}

/**
 * Accumulate deviation summaries from previous runs for PIP calibration.
 * Each history entry is a previous computeEstimateDeviation() result (or anything with
 * summary.perMetric). Malformed or missing values are skipped, never treated as zero.
 */
function accumulateDeviationHistory(history) {
  const { buckets, all, runCount, runIds } = collectHistorySamples(history);
  const perMetric = {};
  for (const { key, label, unit } of MEASURABLE_METRICS) {
    perMetric[key] = { label, unit, ...foldDeviationSamples(buckets.get(key) ?? []) };
  }
  return { runCount, runIds, perMetric, overall: foldDeviationSamples(all) };
}

function readActualMetrics(actuals, taskId) {
  const raw = actuals instanceof Map ? actuals.get(taskId) : actuals?.[taskId];
  if (!raw || typeof raw !== 'object') return {};
  return raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : raw;
}

function computeMetricDeviation({ label, unit, estimatedRaw, actualValue }) {
  const estimated = Number.isFinite(estimatedRaw) ? estimatedRaw : null;
  const hasActual = Number.isFinite(actualValue);
  let deviationRate = null;
  let reason = null;
  if (estimated === null) reason = 'estimate_missing';
  else if (!hasActual) reason = 'actual_missing';
  else if (estimated === 0) {
    if (actualValue === 0) deviationRate = 0;
    else reason = 'estimate_zero';
  } else {
    deviationRate = round4((actualValue - estimated) / estimated);
  }
  return {
    label,
    unit,
    estimated,
    actual: hasActual ? actualValue : null,
    deviationRate,
    absDeviationRate: deviationRate === null ? null : Math.abs(deviationRate),
    status: deviationRate === null ? '未提供' : 'provided',
    reason,
  };
}

function buildDeviationRows(tasks, actuals) {
  const rows = [];
  for (const task of (Array.isArray(tasks) ? tasks : [])) {
    const taskId = String(task?.id || '').trim();
    if (!taskId) continue;
    const actualMetrics = readActualMetrics(actuals, taskId);
    const metrics = {};
    for (const { key, label, unit } of MEASURABLE_METRICS) {
      metrics[key] = computeMetricDeviation({
        label,
        unit,
        estimatedRaw: task?.estimate?.metrics?.[key]?.expected,
        actualValue: toMetricNumber(actualMetrics?.[key]),
      });
    }
    rows.push({ taskId, title: String(task?.title || taskId), metrics });
  }
  return rows;
}

function summarizeDeviationByMetric(rows) {
  const perMetric = {};
  for (const { key, label, unit } of MEASURABLE_METRICS) {
    perMetric[key] = {
      label,
      unit,
      ...summarizeDeviationRates(rows.map(row => row.metrics[key].deviationRate)),
    };
  }
  return perMetric;
}

/**
 * Compare per-task PERT estimates with measured actuals.
 * Missing estimates or actuals are reported as 未提供 with a reason; they never count as zero.
 * Standard deviation is the population standard deviation of deviation rates.
 */
export function computeEstimateDeviation({ tasks = [], actuals = {}, history = [] } = {}) {
  const rows = buildDeviationRows(tasks, actuals);
  const perMetric = summarizeDeviationByMetric(rows);
  const allRates = rows.flatMap(row => MEASURABLE_METRICS.map(({ key }) => row.metrics[key].deviationRate));

  return {
    tasks: rows,
    summary: {
      perMetric,
      ...summarizeDeviationRates(allRates),
    },
    // PIP 闭环：历史运行的累积偏差只来自传入的往期结果，不含本次；没有就留空不补数。
    history: accumulateDeviationHistory(history),
  };
}
