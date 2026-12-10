const round1 = value => Number(Number(value).toFixed(1));
const round2 = value => Number(Number(value).toFixed(2));
const escapeCell = value => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
const asArray = value => (Array.isArray(value) ? value : []);
const toNonNegNumber = value => {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
};

export function computeLatencyStats(cases = []) {
  const durations = asArray(cases)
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

export function extractReqIdsFromTestName(name) {
  const text = String(name ?? '');
  const matches = text.match(/REQ-\d+/giu) ?? [];
  return [...new Set(matches.map(id => id.toUpperCase()))];
}

function isCasePassing(testCase) {
  if (typeof testCase?.ok === 'boolean') return testCase.ok;
  if (typeof testCase?.passed === 'boolean') return testCase.passed;
  const status = String(testCase?.status ?? '').toLowerCase();
  if (status === 'passed' || status === 'pass') return true;
  if (status === 'failed' || status === 'fail') return false;
  return !testCase?.error;
}

export function aggregateRequirementTestResults(cases = []) {
  const byReqId = {};
  let taggedCaseCount = 0;
  let untaggedCaseCount = 0;

  for (const testCase of asArray(cases)) {
    const reqIds = extractReqIdsFromTestName(testCase?.name ?? testCase?.title);
    if (!reqIds.length) {
      untaggedCaseCount += 1;
      continue;
    }
    taggedCaseCount += 1;
    const passed = isCasePassing(testCase);
    for (const reqId of reqIds) {
      if (!byReqId[reqId]) byReqId[reqId] = { passed: 0, failed: 0, total: 0, caseNames: [] };
      byReqId[reqId].total += 1;
      if (passed) byReqId[reqId].passed += 1;
      else byReqId[reqId].failed += 1;
      byReqId[reqId].caseNames.push(String(testCase?.name ?? testCase?.title ?? ''));
    }
  }
  return { byReqId, taggedCaseCount, untaggedCaseCount };
}

function collectAttemptCases(lastAttempt) {
  const httpCases = asArray(lastAttempt?.http?.cases);
  const browserCases = asArray(lastAttempt?.browser?.cases);
  const combined = [...httpCases, ...browserCases];
  const hasExplicitCases = Array.isArray(lastAttempt?.http?.cases) || Array.isArray(lastAttempt?.browser?.cases);
  const aggregated = aggregateRequirementTestResults(combined);
  return { hasExplicitCases, ...aggregated };
}

function formatAttemptExecutionSummary(http, browser, browserExecuted, browserTotal) {
  const apiText = http ? `HTTP ${toNonNegNumber(http.passed)}/${toNonNegNumber(http.passed) + toNonNegNumber(http.failed)}` : '未执行';
  let e2eText = '未执行';
  if (browser) e2eText = browserExecuted ? `Edge ${toNonNegNumber(browser.passed)}/${browserTotal}` : 'Edge skipped';
  return `${apiText} · ${e2eText}`;
}

function getAttemptExecutionFlags(lastAttempt) {
  const http = lastAttempt?.http;
  const browser = lastAttempt?.browser;
  const httpPassed = Boolean(http && toNonNegNumber(http.failed) === 0 && toNonNegNumber(http.passed) > 0);
  const browserTotal = toNonNegNumber(browser?.passed) + toNonNegNumber(browser?.failed);
  const browserExecuted = Boolean(browser && !browser.skipped && browserTotal > 0);
  const e2ePassed = Boolean(browserExecuted && toNonNegNumber(browser?.failed) === 0 && toNonNegNumber(browser?.passed) > 0);
  return {
    httpPassed,
    browserExecuted,
    e2ePassed,
    executionSummary: formatAttemptExecutionSummary(http, browser, browserExecuted, browserTotal),
  };
}

function matchPrdItem(req, prdItems) {
  return prdItems.find(p => {
    if (req.prdId && p.id === req.prdId) return true;
    return Boolean(p.title && req.title && (req.title.includes(p.title) || p.title.includes(req.title)));
  }) ?? null;
}

function resolveRtmRowStatus({ taskIds, implementedFiles, mentionedInBlocking, flags, hasOpenBlocking, reqTestStats, hasExplicitCases }) {
  if (taskIds.length === 0 || implementedFiles.length === 0) return 'uncovered';
  if (hasExplicitCases) {
    if (!reqTestStats || reqTestStats.total === 0) return 'untested';
    if (reqTestStats.failed > 0 || mentionedInBlocking || hasOpenBlocking) return 'failed';
    return 'verified';
  }
  if (mentionedInBlocking || !flags.httpPassed || !flags.e2ePassed || hasOpenBlocking) return 'failed';
  return 'verified';
}

function formatRowExecutionSummary(baseSummary, reqTestStats, hasExplicitCases) {
  if (!hasExplicitCases) return baseSummary;
  if (!reqTestStats || reqTestStats.total === 0) return `REQ 用例 0/0（untested） · ${baseSummary}`;
  return `REQ 用例 ${reqTestStats.passed}/${reqTestStats.total} · ${baseSummary}`;
}

function buildRtmRow(req, ctx) {
  const matchedPrd = matchPrdItem(req, ctx.prdItems);
  const linkedTasks = ctx.taskList.filter(t => asArray(t.requirementIds).includes(req.id));
  const taskIds = linkedTasks.map(t => t.id);
  const plannedFiles = [...new Set(linkedTasks.flatMap(t => t.writePaths ?? t.suggestedFiles ?? []))];
  const implementedFiles = plannedFiles.filter(p => ctx.actualFileSet.has(p));
  const tmIds = ctx.testMatrix.filter(tm => tm.reqId === req.id).map(tm => tm.id);
  const mentionedInBlocking = ctx.blockingIssues.some(b => `${b.title || ''} ${b.detail || ''}`.includes(req.id));
  const reqTestStats = ctx.caseTracking.byReqId[String(req.id || '').toUpperCase()] ?? null;
  const status = resolveRtmRowStatus({
    taskIds,
    implementedFiles,
    mentionedInBlocking,
    flags: ctx.flags,
    hasOpenBlocking: ctx.hasOpenBlocking,
    reqTestStats,
    hasExplicitCases: ctx.caseTracking.hasExplicitCases,
  });

  return {
    prdId: matchedPrd?.id || '—',
    reqId: req.id,
    reqTitle: req.title,
    priority: matchedPrd?.priority || req.priority || 'P0',
    taskIds,
    sourceFiles: implementedFiles,
    sourceLinkStatus: implementedFiles.length > 0 ? 'linked' : 'unlinked',
    testMatrixIds: tmIds,
    matchedTestCases: reqTestStats ? reqTestStats.caseNames : [],
    executionSummary: formatRowExecutionSummary(ctx.flags.executionSummary, reqTestStats, ctx.caseTracking.hasExplicitCases),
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
    untestedReqIds: rows.filter(r => r.status === 'untested').map(r => r.reqId),
    failedReqIds: rows.filter(r => r.status === 'failed').map(r => r.reqId),
  };
}

function rtmStatusLabel(status) {
  if (status === 'verified') return '已验证';
  if (status === 'failed') return '失败';
  if (status === 'untested') return '未测试';
  return '未覆盖';
}

function renderRtmMarkdown(spec, rows, summary) {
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
    ...(summary.untestedReqIds.length ? [`- **⚠️ 未测需求告警**：以下需求缺少带编号的对应测试用例：\`${summary.untestedReqIds.join(', ')}\``] : []),
    ...(summary.failedReqIds.length ? [`- **❌ 验收未通过需求**：\`${summary.failedReqIds.join(', ')}\``] : []),
    '',
    '## 二、端到端追踪明细矩阵',
    '',
    '| PRD 编号 | 规格编号 | 优先级 | 需求标题 | 关联任务（TASK） | 落盘源码文件 | 前置测试矩阵（TM） | 实测执行结果 | 最终状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(r =>
      `| \`${escapeCell(r.prdId)}\` | \`${escapeCell(r.reqId)}\` | **${escapeCell(r.priority)}** | ${escapeCell(r.reqTitle)} | ${escapeCell(r.taskIds.join(', ') || '—')} | ${escapeCell(r.sourceFiles.join(', ') || 'unlinked')} | ${escapeCell(r.testMatrixIds.join(', ') || '—')} | ${escapeCell(r.executionSummary)} | **${rtmStatusLabel(r.status)}** |`,
    ),
    '',
  ];
  return lines.join('\n');
}

/**
 * Pure deterministic End-to-End Requirements Traceability Matrix (RTM).
 * Links: PRD ID -> REQ ID -> TASK IDs -> Actual Source Files -> Shift-Left Test Matrix IDs -> API/E2E Result -> Status.
 */
export function buildRtmMatrix(options = {}) {
  const reqs = asArray(options.spec?.requirements);
  const actualFileSet = new Set(
    asArray(options.candidateFiles)
      .map(f => (typeof f === 'string' ? f : f?.path))
      .filter(Boolean),
  );
  const lastAttempt = asArray(options.attempts).at(-1);
  const ctx = {
    prdItems: asArray(options.prd?.inScope),
    taskList: asArray(options.tasks),
    actualFileSet,
    testMatrix: asArray(options.testPlan?.testMatrix),
    flags: getAttemptExecutionFlags(lastAttempt),
    caseTracking: collectAttemptCases(lastAttempt),
    blockingIssues: asArray(options.review?.blockingCodeDefects),
    hasOpenBlocking: toNonNegNumber(options.review?.openBlockingIssues) > 0,
  };

  const rows = reqs.map(req => buildRtmRow(req, ctx));
  const summary = summarizeRtmRows(rows);
  return { rows, summary, markdown: renderRtmMarkdown(options.spec, rows, summary) };
}

function buildUnitLayer(lastAttempt) {
  const selfCheck = lastAttempt?.selfCheck;
  const hasSelfCheck = Boolean(selfCheck && typeof selfCheck === 'object');
  if (!hasSelfCheck) {
    return {
      name: 'L1 · 单元测试与自检（Coding Self-Check）',
      passed: 0,
      failed: 0,
      status: 'no_data',
      ok: false,
      detail: '无数据',
    };
  }
  const passed = toNonNegNumber(selfCheck.testsPassed);
  const failed = toNonNegNumber(selfCheck.testsFailed);
  return {
    name: 'L1 · 单元测试与自检（Coding Self-Check）',
    passed,
    failed,
    status: selfCheck.ok ? 'passed' : 'failed',
    ok: Boolean(selfCheck.ok),
    detail: `单测 ${passed} 通过 / ${failed} 失败，冒烟=${selfCheck.smokeOk ? 'OK' : 'FAIL'}`,
  };
}

function buildApiLayer(lastAttempt, latency) {
  const passed = toNonNegNumber(lastAttempt?.http?.passed);
  const failed = toNonNegNumber(lastAttempt?.http?.failed);
  const total = passed + failed;
  const ok = Boolean(lastAttempt && failed === 0 && passed > 0);
  return {
    name: 'L2 · 自动化接口与 SQLite 重启持久化测试（HTTP）',
    passed,
    failed,
    status: total === 0 ? 'skipped' : (ok ? 'passed' : 'failed'),
    ok,
    detail: total > 0
      ? `HTTP ${passed} 通过 / ${failed} 失败；平均耗时 ${latency.avgMs}ms，P95 ${latency.p95Ms}ms`
      : '无数据',
  };
}

function buildE2eLayer(lastAttempt) {
  const browser = lastAttempt?.browser;
  const passed = toNonNegNumber(browser?.passed);
  const failed = toNonNegNumber(browser?.failed);
  const skipped = !browser || Boolean(browser.skipped) || (passed + failed) === 0;
  const ok = !skipped && failed === 0 && passed > 0;
  return {
    name: 'L3 · 真实 Edge 桌面/窄屏端到端集成测试（E2E）',
    passed: skipped ? 0 : passed,
    failed: skipped ? 0 : failed,
    status: skipped ? 'skipped' : (ok ? 'passed' : 'failed'),
    ok,
    detail: skipped
      ? '浏览器测试已跳过（不计入通过）'
      : `桌面 1280×800 + 窄屏 390×844 共 ${passed} 通过 / ${failed} 失败`,
  };
}

function buildZipLayer(releaseVerification) {
  if (!releaseVerification) {
    return {
      name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
      passed: 0,
      failed: 0,
      status: 'pending',
      ok: false,
      detail: '待执行干净目录 ZIP 冷启动复验',
    };
  }
  const ok = releaseVerification.status === 'checks_passed';
  const coldStartText = releaseVerification.coldStart?.skipped
    ? '跳过'
    : `HTTP ${releaseVerification.coldStart?.httpStatus} / STOP_CONFIRMED`;
  return {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    status: ok ? 'passed' : 'failed',
    ok,
    detail: ok
      ? `冷启动 ${coldStartText}，复验 HTTP ${toNonNegNumber(releaseVerification.http?.passed)}、Edge ${toNonNegNumber(releaseVerification.browserSuite?.passed)} 通过`
      : (releaseVerification.error || '复验未通过'),
  };
}

const DEFAULT_STRUCTURED_CRITERIA = [
  { id: 'p0_verified', key: 'p0_verified', criterion: '所有 P0 核心需求为 verified（通过验证）' },
  { id: 'no_blocking_review', key: 'no_blocking_review', criterion: '代码审查开放阻塞问题为 0 且结论为 pass' },
  { id: 'e2e_not_skipped', key: 'e2e_not_skipped', criterion: 'E2E 浏览器测试不允许跳过且全部通过' },
  { id: 'api_passed', key: 'api_passed', criterion: '自动化接口与持久化测试全部通过' },
  { id: 'zip_verified', key: 'zip_verified', criterion: '干净目录 ZIP 冷启动复验通过' },
];

function evaluateStructuredExitCriteria({ layers, noBlockingReview, rtm, testPlan }) {
  const [unitLayer, apiLayer, e2eLayer, zipLayer] = layers;
  const p0Rows = asArray(rtm?.rows).filter(r => r.priority === 'P0');
  const allP0Verified = p0Rows.length > 0 ? p0Rows.every(r => r.status === 'verified') : apiLayer.ok;

  const gateChecks = {
    p0_verified: allP0Verified,
    unit_passed: unitLayer.status === 'passed' && unitLayer.ok,
    api_passed: apiLayer.status === 'passed' && apiLayer.ok,
    e2e_not_skipped: e2eLayer.status === 'passed' && e2eLayer.ok,
    no_blocking_review: noBlockingReview,
    zip_verified: zipLayer.status === 'passed' && zipLayer.ok,
  };

  const customCriteria = asArray(testPlan?.exitCriteria);
  const useCustom = customCriteria.length > 0 && customCriteria.every(item => item && typeof item === 'object' && typeof item.key === 'string');
  const activeCriteria = useCustom ? customCriteria : DEFAULT_STRUCTURED_CRITERIA;

  const exitEvaluations = activeCriteria.map(item => {
    const key = String(item.key);
    const hasGate = Object.prototype.hasOwnProperty.call(gateChecks, key);
    return {
      id: item.id || key,
      key,
      criterion: String(item.criterion || item.label || key),
      passed: hasGate ? Boolean(gateChecks[key]) : false,
    };
  });

  return { gateChecks, exitEvaluations };
}

function layerStatusTag(layer) {
  if (layer.status === 'skipped') return 'SKIPPED';
  if (layer.status === 'no_data') return 'NO_DATA';
  if (layer.status === 'pending') return 'PENDING';
  return layer.ok ? 'PASS' : 'FAIL';
}

export const DEFAULT_ENVIRONMENT_FACTORS = Object.freeze([
  { name: '视口', values: ['桌面 1280×800', '平板 768×1024', '移动 390×844'] },
  { name: '数据状态', values: ['空数据', '常规数据', '边界数据'] },
  { name: '登录角色', values: ['访客', '普通用户', '管理员'] },
]);

function normalizeFactors(rawFactors) {
  if (Array.isArray(rawFactors) && rawFactors.length) {
    return rawFactors
      .filter(f => f && f.name && Array.isArray(f.values) && f.values.length)
      .map(f => ({ name: String(f.name), values: f.values.map(String) }));
  }
  if (rawFactors && typeof rawFactors === 'object') {
    return Object.entries(rawFactors)
      .filter(([, vals]) => Array.isArray(vals) && vals.length)
      .map(([name, vals]) => ({ name, values: vals.map(String) }));
  }
  return DEFAULT_ENVIRONMENT_FACTORS.map(f => ({ name: f.name, values: [...f.values] }));
}

function buildCartesianTuples(factors) {
  return factors.reduce(
    (acc, factor) => acc.flatMap(prefix => factor.values.map(val => [...prefix, val])),
    [[]],
  );
}

function tuplePairKeys(tuple) {
  const keys = [];
  for (let i = 0; i < tuple.length; i += 1) {
    for (let j = i + 1; j < tuple.length; j += 1) {
      keys.push(`${i}=${tuple[i]}|${j}=${tuple[j]}`);
    }
  }
  return keys;
}

function selectNextPairwiseTuple(candidates, uncovered) {
  let bestTuple = null;
  let bestGain = -1;
  for (const tuple of candidates) {
    let gain = 0;
    for (const key of tuplePairKeys(tuple)) {
      if (uncovered.has(key)) gain += 1;
    }
    if (gain > bestGain) {
      bestGain = gain;
      bestTuple = tuple;
    }
  }
  return bestGain > 0 ? bestTuple : null;
}

export function generatePairwiseMatrix(rawFactors = DEFAULT_ENVIRONMENT_FACTORS) {
  const factors = normalizeFactors(rawFactors);
  const fullCombinationCount = factors.reduce((prod, f) => prod * f.values.length, factors.length ? 1 : 0);
  if (factors.length < 2) {
    const rows = buildCartesianTuples(factors).map((tuple, idx) => ({
      id: `ENV-${String(idx + 1).padStart(2, '0')}`,
      values: Object.fromEntries(factors.map((f, i) => [f.name, tuple[i]])),
    }));
    return { factors, fullCombinationCount, reducedCombinationCount: rows.length, reductionPct: 0, totalPairs: 0, coveredPairs: 0, allPairsCovered: true, rows };
  }

  const candidates = buildCartesianTuples(factors);
  const uncovered = new Set(candidates.flatMap(tuplePairKeys));
  const totalPairs = uncovered.size;
  const selected = [];

  while (uncovered.size > 0) {
    const chosen = selectNextPairwiseTuple(candidates, uncovered);
    if (!chosen) break;
    selected.push(chosen);
    for (const key of tuplePairKeys(chosen)) uncovered.delete(key);
  }

  const rows = selected.map((tuple, idx) => ({
    id: `ENV-${String(idx + 1).padStart(2, '0')}`,
    values: Object.fromEntries(factors.map((f, i) => [f.name, tuple[i]])),
  }));
  const coveredPairs = totalPairs - uncovered.size;
  const reductionPct = fullCombinationCount > 0 ? round1(((fullCombinationCount - rows.length) / fullCombinationCount) * 100) : 0;
  return {
    factors,
    fullCombinationCount,
    reducedCombinationCount: rows.length,
    reductionPct,
    totalPairs,
    coveredPairs,
    allPairsCovered: uncovered.size === 0,
    rows,
  };
}

function renderEnvironmentMatrixSection(environmentMatrix) {
  if (!environmentMatrix || !environmentMatrix.factors.length) return [];
  const headerCols = environmentMatrix.factors.map(f => escapeCell(f.name));
  const dividerCols = environmentMatrix.factors.map(() => '---');
  const bodyRows = environmentMatrix.rows.map(row => {
    const vals = environmentMatrix.factors.map(f => escapeCell(row.values[f.name] ?? '—'));
    return `| \`${escapeCell(row.id)}\` | ${vals.join(' | ')} |`;
  });
  return [
    '## 三、环境测试矩阵（Pairwise 削减）',
    '',
    `- **组合削减效果**：全组合 \`${environmentMatrix.fullCombinationCount}\` 组 → Pairwise 削减后 \`${environmentMatrix.reducedCombinationCount}\` 组（削减 **${environmentMatrix.reductionPct}%**，两两组合覆盖 \`${environmentMatrix.coveredPairs}/${environmentMatrix.totalPairs}\`）`,
    '',
    `| 组合编号 | ${headerCols.join(' | ')} |`,
    `| --- | ${dividerCols.join(' | ')} |`,
    ...bodyRows,
    '',
  ];
}

function renderIntegrationReportMarkdown({ spec, lastAttempt, attemptsCount, latency, layers, exitEvaluations, overallPassed, environmentMatrix }) {
  const lines = [
    `# 集成测试报告（Integration Test Report）：${spec?.title || 'Web 应用'}`,
    '',
    `- **综合准出结论**：${overallPassed ? '**`PASS`（满足全部测试准出标准，准予正式交付）**' : '**`FAIL`（存在未达标项，拦截交付）**'}`,
    `- **被测候选提交**：\`${lastAttempt?.candidateCommit || '—'}\``,
    `- **总测试轮次**：${attemptsCount} 轮`,
    `- **接口性能采样（API Latency）**：样本 \`${latency.count}\` 项，平均 \`${latency.avgMs} ms\`，P95 \`${latency.p95Ms} ms\`，最大 \`${latency.maxMs} ms\``,
    '',
    '## 一、四层集成测试执行汇总',
    '',
    '| 测试层级 | 通过 | 失败 | 结论 | 执行详情 |',
    '| --- | --- | --- | --- | --- |',
    ...layers.map(l => `| ${escapeCell(l.name)} | ${l.passed} | ${l.failed} | \`${layerStatusTag(l)}\` | ${escapeCell(l.detail)} |`),
    '',
    '## 二、测试计划准出标准核对（Exit Criteria）',
    '',
    '| 序号 | 准出项 ID | 准出标准 | 判定 |',
    '| --- | --- | --- | --- |',
    ...exitEvaluations.map((e, idx) => `| ${idx + 1} | \`${escapeCell(e.id)}\` | ${escapeCell(e.criterion)} | \`${e.passed ? 'PASS' : 'FAIL'}\` |`),
    '',
    ...renderEnvironmentMatrixSection(environmentMatrix),
  ];
  return lines.join('\n');
}

function isReviewGateClear(lastAttempt) {
  const review = lastAttempt?.review;
  return Boolean(review && toNonNegNumber(review.openBlockingIssues) === 0 && review.verdict === 'pass');
}

/**
 * Pure deterministic formal Integration Test Report aggregating all 4 test tiers against shift-left Exit Criteria.
 */
export function buildIntegrationTestReport(options = {}) {
  const attemptList = asArray(options.attempts);
  const lastAttempt = attemptList.at(-1) ?? null;
  const latency = options.apiLatencyStats ?? computeLatencyStats(lastAttempt?.http?.cases ?? []);
  const layers = [
    buildUnitLayer(lastAttempt),
    buildApiLayer(lastAttempt, latency),
    buildE2eLayer(lastAttempt),
    buildZipLayer(options.releaseVerification ?? null),
  ];
  const noBlockingReview = isReviewGateClear(lastAttempt);
  const { gateChecks, exitEvaluations } = evaluateStructuredExitCriteria({
    layers,
    noBlockingReview,
    rtm: options.rtm ?? null,
    testPlan: options.testPlan ?? null,
  });
  const overallPassed = Boolean(
    layers.every(layer => layer.ok) && noBlockingReview && exitEvaluations.every(e => e.passed),
  );
  const environmentMatrix = generatePairwiseMatrix(options.environmentFactors ?? options.testPlan?.environmentFactors);

  return {
    layers,
    latencyStats: latency,
    exitCriteria: gateChecks,
    exitEvaluations,
    environmentMatrix,
    overallPassed,
    markdown: renderIntegrationReportMarkdown({
      spec: options.spec ?? null,
      lastAttempt,
      attemptsCount: attemptList.length,
      latency,
      layers,
      exitEvaluations,
      overallPassed,
      environmentMatrix,
    }),
  };
}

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
  const totalDefects = bugs.length;
  const closedDefects = bugs.filter(b => b.status === 'closed').length;
  const reworkRounds = Math.max(0, (attemptList.length || 1) - 1);
  return {
    totalDefects,
    closedDefects,
    openDefects: totalDefects - closedDefects,
    sev1Count: bugs.filter(b => b.sev === 'Sev1').length,
    sev2Count: bugs.filter(b => b.sev === 'Sev2').length,
    sev3Count: bugs.filter(b => b.sev === 'Sev3').length,
    defectDensity: kloc > 0 ? round2(totalDefects / kloc) : 0,
    reworkRounds,
    firstPassSuccess: reworkRounds === 0 && attemptList.at(-1)?.routing === 'accepted',
  };
}

function buildFactualPipRecommendations({ bugs, quality, staticAudit, size }) {
  const rootCauseCounts = new Map();
  for (const bug of bugs) {
    const cause = String(bug?.rootCause || '').trim();
    if (cause) rootCauseCounts.set(cause, (rootCauseCounts.get(cause) ?? 0) + 1);
  }
  const topRootCause = [...rootCauseCounts.entries()].sort((a, b) => b[1] - a[1])[0] ?? null;
  const recommendations = [];

  if (quality.reworkRounds > 0) {
    const causeSuffix = topRootCause ? `；最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议将该类检查加入编码自检单测` : '';
    recommendations.push(
      `【返工根因改进】实际返工轮次：${quality.reworkRounds} 轮（记录缺陷 ${quality.totalDefects} 项，已关闭 ${quality.closedDefects} 项，开放 ${quality.openDefects} 项）${causeSuffix}。`,
    );
  } else {
    recommendations.push(
      `【返工统计】实际返工轮次：0 轮（记录缺陷 ${quality.totalDefects} 项，已关闭 ${quality.closedDefects} 项，开放 ${quality.openDefects} 项）。`,
    );
    if (topRootCause) {
      recommendations.push(`【高频根因】记录缺陷最高频根因：「${topRootCause[0]}」（${topRootCause[1]} 次），建议纳入后续检查清单。`);
    }
  }

  if (toNonNegNumber(staticAudit?.warnCount) > 0) {
    recommendations.push(`【静态检查指标】静态扫描记录 ${staticAudit.warnCount} 项警告，建议按扫描明细逐项清理。`);
  }
  if (size.totalSloc > 0) {
    const ratioHint = size.testToCodeRatio < 0.2 ? '，低于 0.2 阈值，建议补充边界与异常单测' : '';
    recommendations.push(`【测试规模指标】单元测试 ${size.testSloc} SLOC / 业务源码 ${size.totalSloc} SLOC（测试代码比 ${size.testToCodeRatio}）${ratioHint}。`);
  }
  return recommendations;
}

function renderPspMarkdown({ spec, size, effort, quality, scheduleCost, governance, pipRecommendations }) {
  const lines = [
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
    `- **一次通过率（First-Pass Yield）**：${quality.firstPassSuccess ? '`100%`（首轮零返工通过）' : `返工 ${quality.reworkRounds} 轮后通过`}`,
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
    '## 五、Postmortem 复盘与 PIP 过程改进建议',
    '',
    ...pipRecommendations.map((rec, idx) => `${idx + 1}. ${rec}`),
    '',
  ];
  return lines.join('\n');
}

function computePspScheduleCost(schedule, effort, usage) {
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
  const staticAudit = options.staticAudit ?? null;
  const size = computePspSize(spec, options.tasks, staticAudit);
  const effort = computePspEffort(options.nodeTraces, options.durationMs);
  const quality = computePspQuality(options.bugTracker, options.attempts, size.kloc);
  const scheduleCost = computePspScheduleCost(options.schedule, effort, options.usage);
  const governance = computePspGovernance(options.controlMetrics, options.workflowVersionTag);
  const pipRecommendations = buildFactualPipRecommendations({ bugs: asArray(options.bugTracker), quality, staticAudit, size });
  const markdown = renderPspMarkdown({ spec, size, effort, quality, scheduleCost, governance, pipRecommendations });

  return { size, effort, quality, scheduleCost, governance, pipRecommendations, markdown };
}
