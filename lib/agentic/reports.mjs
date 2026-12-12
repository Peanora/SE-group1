import { deliveryCounts, failureBrief } from './acceptance/outcomes.mjs';
import { computeEstimateDeviation } from './schedule.mjs';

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
  const ids = [];
  for (const match of text.matchAll(/\[(REQ-\d+)\]/giu)) {
    ids.push(match[1].toUpperCase());
  }
  return [...new Set(ids)];
}

function isCaseSkipped(testCase) {
  if (testCase?.skipped === true || testCase?.skip === true || testCase?.todo === true) return true;
  const status = String(testCase?.status ?? '').toLowerCase();
  return status === 'skipped' || status === 'skip' || status === 'todo';
}

function isCasePassing(testCase) {
  if (isCaseSkipped(testCase)) return false;
  if (typeof testCase?.ok === 'boolean') return testCase.ok;
  if (typeof testCase?.passed === 'boolean') return testCase.passed;
  const status = String(testCase?.status ?? '').toLowerCase();
  if (status === 'passed' || status === 'pass') return true;
  if (status === 'failed' || status === 'fail') return false;
  return !testCase?.error;
}

function recordReqCase(byReqId, reqId, testCase, skipped, passed) {
  if (!byReqId[reqId]) byReqId[reqId] = { passed: 0, failed: 0, skipped: 0, total: 0, caseNames: [] };
  if (skipped) {
    byReqId[reqId].skipped += 1;
    return;
  }
  byReqId[reqId].total += 1;
  if (passed) byReqId[reqId].passed += 1;
  else byReqId[reqId].failed += 1;
  byReqId[reqId].caseNames.push(String(testCase?.name ?? testCase?.title ?? ''));
}

export function aggregateRequirementTestResults(cases = []) {
  const byReqId = {};
  let taggedCaseCount = 0;
  let untaggedCaseCount = 0;
  let skippedCaseCount = 0;

  for (const testCase of asArray(cases)) {
    const reqIds = extractReqIdsFromTestName(testCase?.name ?? testCase?.title);
    if (!reqIds.length) {
      untaggedCaseCount += 1;
      continue;
    }
    const skipped = isCaseSkipped(testCase);
    if (skipped) skippedCaseCount += 1;
    else taggedCaseCount += 1;
    const passed = !skipped && isCasePassing(testCase);
    for (const reqId of reqIds) {
      recordReqCase(byReqId, reqId, testCase, skipped, passed);
    }
  }
  return { byReqId, taggedCaseCount, untaggedCaseCount, skippedCaseCount };
}

function collectAttemptCases(lastAttempt) {
  const httpCases = asArray(lastAttempt?.http?.cases);
  const browserCases = asArray(lastAttempt?.browser?.cases);
  const combined = [...httpCases, ...browserCases];
  return aggregateRequirementTestResults(combined);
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
  const e2eFailed = Boolean(browserExecuted && toNonNegNumber(browser?.failed) > 0);
  return {
    httpPassed,
    browserExecuted,
    e2eFailed,
    executionSummary: formatAttemptExecutionSummary(http, browser, browserExecuted, browserTotal),
  };
}

function matchPrdItem(req, prdItems) {
  if (req.prdId) {
    const exact = prdItems.find(p => p?.id === req.prdId);
    if (exact) return exact;
  }
  return prdItems.find(p => Boolean(p?.title && req.title && (req.title.includes(p.title) || p.title.includes(req.title)))) ?? null;
}

function resolveRtmRowStatus({ taskIds, implementedFiles, mentionedInBlocking, reqTestStats }) {
  if (taskIds.length === 0 || implementedFiles.length === 0) return 'uncovered';
  if (!reqTestStats || reqTestStats.total === 0) return 'untested';
  if (reqTestStats.failed > 0 || mentionedInBlocking) return 'failed';
  return 'verified';
}

function formatRowExecutionSummary(baseSummary, reqTestStats) {
  if (!reqTestStats || reqTestStats.total === 0) {
    const skipNote = reqTestStats?.skipped > 0 ? `，跳过 ${reqTestStats.skipped}` : '';
    return `REQ 用例 0/0（untested${skipNote}） · ${baseSummary}`;
  }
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
    reqTestStats,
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
    executionSummary: formatRowExecutionSummary(ctx.flags.executionSummary, reqTestStats),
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

function renderRtmRowMarkdown(row) {
  return `| \`${escapeCell(row.prdId)}\` | \`${escapeCell(row.reqId)}\` | **${escapeCell(row.priority)}** | ${escapeCell(row.reqTitle)} | ${escapeCell(row.taskIds.join(', ') || '—')} | ${escapeCell(row.sourceFiles.join(', ') || 'unlinked')} | ${escapeCell(row.testMatrixIds.join(', ') || '—')} | ${escapeCell(row.executionSummary)} | **${rtmStatusLabel(row.status)}** |`;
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
    ...rows.map(renderRtmRowMarkdown),
    '',
  ];
  return lines.join('\n');
}

function buildRtmContext(options) {
  const actualFileSet = new Set(
    asArray(options.candidateFiles)
      .map(f => (typeof f === 'string' ? f : f?.path))
      .filter(Boolean),
  );
  const lastAttempt = asArray(options.attempts).at(-1);
  return {
    prdItems: asArray(options.prd?.inScope),
    taskList: asArray(options.tasks),
    actualFileSet,
    testMatrix: asArray(options.testPlan?.testMatrix),
    flags: getAttemptExecutionFlags(lastAttempt),
    caseTracking: collectAttemptCases(lastAttempt),
    blockingIssues: asArray(options.review?.blockingCodeDefects),
    hasOpenBlocking: toNonNegNumber(options.review?.openBlockingIssues) > 0,
  };
}

/**
 * Pure deterministic End-to-End Requirements Traceability Matrix (RTM).
 * Links: PRD ID -> REQ ID -> TASK IDs -> Actual Source Files -> Shift-Left Test Matrix IDs -> API/E2E Result -> Status.
 */
export function buildRtmMatrix(options = {}) {
  const spec = options.spec ?? null;
  const reqs = asArray(spec?.requirements);
  const ctx = buildRtmContext(options);
  const rows = reqs.map(req => buildRtmRow(req, ctx));
  const summary = summarizeRtmRows(rows);
  return { rows, summary, untestedReqIds: summary.untestedReqIds, markdown: renderRtmMarkdown(spec, rows, summary) };
}

function buildUnitLayer(lastAttempt) {
  const selfCheck = lastAttempt?.selfCheck;
  if (!selfCheck || typeof selfCheck !== 'object') {
    return {
      name: 'L1 · 单元测试与自检（Coding Self-Check）',
      passed: 0,
      failed: 0,
      status: 'no_data',
      ok: false,
      smokeStatus: 'no_data',
      detail: '无数据',
    };
  }
  const passed = toNonNegNumber(selfCheck.testsPassed);
  const failed = toNonNegNumber(selfCheck.testsFailed);
  const total = passed + failed;
  const smokeStatus = selfCheck.smokeOk ? 'passed' : 'failed';
  const smokeText = selfCheck.smokeOk ? 'OK' : 'FAIL';
  if (total === 0) {
    return {
      name: 'L1 · 单元测试与自检（Coding Self-Check）',
      passed: 0,
      failed: 0,
      status: 'skipped',
      ok: false,
      smokeStatus,
      detail: `单测未运行（跳过），冒烟=${smokeText}`,
    };
  }
  const ok = Boolean(selfCheck.ok && failed === 0 && passed > 0);
  return {
    name: 'L1 · 单元测试与自检（Coding Self-Check）',
    passed,
    failed,
    status: ok ? 'passed' : 'failed',
    ok,
    smokeStatus,
    detail: `单测 ${passed} 通过 / ${failed} 失败，冒烟=${smokeText}`,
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
      coldStartStatus: 'pending',
      archiveOk: false,
      detail: '待执行干净目录 ZIP 冷启动复验',
    };
  }
  const archiveOk = ['checks_passed', 'checks_passed_cold_start_skipped'].includes(releaseVerification.status);
  const coldStartSkipped = Boolean(releaseVerification.coldStart?.skipped);
  const httpPassed = toNonNegNumber(releaseVerification.http?.passed);
  const browserPassed = toNonNegNumber(releaseVerification.browserSuite?.passed);
  if (archiveOk && coldStartSkipped) {
    return {
      name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
      passed: 0,
      failed: 0,
      status: 'skipped',
      ok: false,
      coldStartStatus: 'skipped',
      archiveOk: true,
      detail: `冷启动已跳过（不计入通过），包内复验 HTTP ${httpPassed}、Edge ${browserPassed} 通过`,
    };
  }
  const coldStartText = `HTTP ${releaseVerification.coldStart?.httpStatus} / STOP_CONFIRMED`;
  return {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed: archiveOk ? 1 : 0,
    failed: archiveOk ? 0 : 1,
    status: archiveOk ? 'passed' : 'failed',
    ok: archiveOk,
    coldStartStatus: archiveOk ? 'passed' : (coldStartSkipped ? 'skipped' : 'failed'),
    archiveOk,
    detail: archiveOk
      ? `冷启动 ${coldStartText}，复验 HTTP ${httpPassed}、Edge ${browserPassed} 通过`
      : (releaseVerification.error || '复验未通过'),
  };
}

const P0_FIXED_CRITERION = {
  id: 'p0_verified',
  key: 'p0_verified',
  criterion: '所有 P0 核心需求为 verified（通过验证）',
};

const DEFAULT_STRUCTURED_CRITERIA = [
  P0_FIXED_CRITERION,
  { id: 'unit_passed', key: 'unit_passed', criterion: '单元测试已运行且全部通过' },
  { id: 'no_blocking_review', key: 'no_blocking_review', criterion: '代码审查开放阻塞问题为 0 且结论为 pass' },
  { id: 'e2e_not_skipped', key: 'e2e_not_skipped', criterion: 'E2E 浏览器测试不允许跳过且全部通过' },
  { id: 'api_passed', key: 'api_passed', criterion: '自动化接口与持久化测试全部通过' },
  { id: 'zip_verified', key: 'zip_verified', criterion: '干净目录 ZIP 冷启动复验通过' },
];

function evaluateP0Verified(rtm) {
  const rows = asArray(rtm?.rows);
  if (!rtm || rows.length === 0) return { passed: false, status: 'unverified' };
  const p0Rows = rows.filter(r => r.priority === 'P0');
  const targetRows = p0Rows.length > 0 ? p0Rows : rows;
  const passed = targetRows.every(r => r.status === 'verified');
  return { passed, status: passed ? 'passed' : 'failed' };
}

function normalizeExitCriteriaList(rawCriteria) {
  const list = asArray(rawCriteria).filter(item => item !== null && item !== undefined && item !== '');
  if (!list.length) return DEFAULT_STRUCTURED_CRITERIA;
  const normalized = list.map((item, idx) => {
    if (typeof item === 'object' && typeof item.key === 'string' && item.key.trim()) {
      return {
        id: String(item.id || item.key).trim(),
        key: item.key.trim(),
        criterion: String(item.criterion || item.label || item.key).trim(),
      };
    }
    return {
      id: `unstructured_${idx + 1}`,
      key: 'unstructured',
      criterion: String(item).trim(),
    };
  });
  const hasP0Gate = normalized.some(item => item.key === 'p0_verified');
  return hasP0Gate ? normalized : [P0_FIXED_CRITERION, ...normalized];
}

function evaluateSingleCriterion(item, gateChecks, { p0Status, zipStatus }) {
  if (item.key === 'unstructured') {
    return { id: item.id, key: item.key, criterion: item.criterion, status: 'unverified', passed: false };
  }
  const hasGate = Object.prototype.hasOwnProperty.call(gateChecks, item.key);
  if (!hasGate) {
    return { id: item.id, key: item.key, criterion: item.criterion, status: 'unverified', passed: false };
  }
  const passed = Boolean(gateChecks[item.key]);
  let status = passed ? 'passed' : 'failed';
  if (item.key === 'p0_verified' && p0Status === 'unverified') status = 'unverified';
  if (item.key === 'zip_verified' && zipStatus === 'pending') status = 'pending';
  return { id: item.id, key: item.key, criterion: item.criterion, status, passed };
}

function evaluateStructuredExitCriteria({ layers, noBlockingReview, rtm, testPlan }) {
  const [unitLayer, apiLayer, e2eLayer, zipLayer] = layers;
  const p0 = evaluateP0Verified(rtm);
  const gateChecks = {
    p0_verified: p0.passed,
    unit_passed: unitLayer.status === 'passed' && unitLayer.ok,
    api_passed: apiLayer.status === 'passed' && apiLayer.ok,
    e2e_not_skipped: e2eLayer.status === 'passed' && e2eLayer.ok,
    no_blocking_review: noBlockingReview,
    zip_verified: zipLayer.status === 'passed' && zipLayer.ok,
  };
  const activeCriteria = normalizeExitCriteriaList(testPlan?.exitCriteria);
  const exitEvaluations = activeCriteria.map(item => evaluateSingleCriterion(item, gateChecks, {
    p0Status: p0.status,
    zipStatus: zipLayer.status,
  }));
  return { gateChecks, exitEvaluations };
}

function layerStatusTag(layer) {
  if (layer.status === 'skipped') return 'SKIPPED';
  if (layer.status === 'no_data') return 'NO_DATA';
  if (layer.status === 'pending') return 'PENDING';
  return layer.ok ? 'PASS' : 'FAIL';
}

function evaluationStatusTag(entry) {
  if (entry.status === 'unverified') return 'UNVERIFIED';
  if (entry.status === 'pending') return 'PENDING';
  return entry.passed ? 'PASS' : 'FAIL';
}

function formatIntegrationVerdict(overallStatus) {
  if (overallStatus === 'passed') {
    return '**`PASS`（满足全部测试准出标准，准予正式交付）**';
  }
  if (overallStatus === 'pending') {
    return '**`PENDING`（封包前报告：L1–L3 与 P0 准出项已通过，L4 干净目录 ZIP 冷启动待复验）**';
  }
  return '**`FAIL`（存在未达标项，拦截交付）**';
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

function renderIntegrationReportMarkdown({ spec, lastAttempt, attemptsCount, latency, layers, exitEvaluations, overallStatus, environmentMatrix }) {
  const verdict = formatIntegrationVerdict(overallStatus);
  return [
    `# 集成测试报告（Integration Test Report）：${spec?.title || 'Web 应用'}`,
    '',
    `- **综合准出结论**：${verdict}`,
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
    ...exitEvaluations.map((e, idx) => `| ${idx + 1} | \`${escapeCell(e.id)}\` | ${escapeCell(e.criterion)} | \`${evaluationStatusTag(e)}\` |`),
    '',
    ...renderEnvironmentMatrixSection(environmentMatrix),
  ].join('\n');
}

function isReviewGateClear(lastAttempt) {
  const review = lastAttempt?.review;
  return Boolean(review && toNonNegNumber(review.openBlockingIssues) === 0 && review.verdict === 'pass');
}

function resolveOverallStatus({ layers, gateChecks, noBlockingReview, exitEvaluations }) {
  const overallPassed = Boolean(
    gateChecks.p0_verified
    && layers.every(layer => layer.ok)
    && noBlockingReview
    && exitEvaluations.every(e => e.passed),
  );
  if (overallPassed) return { overallPassed: true, overallStatus: 'passed' };
  const zipLayer = layers[3];
  const preSealPassed = Boolean(
    zipLayer?.status === 'pending'
    && gateChecks.p0_verified
    && layers.every(layer => layer === zipLayer || layer.ok)
    && noBlockingReview
    && exitEvaluations.filter(e => e.key !== 'zip_verified').every(e => e.passed),
  );
  return { overallPassed: false, overallStatus: preSealPassed ? 'pending' : 'failed' };
}

/**
 * Pure deterministic formal Integration Test Report aggregating all 4 test tiers against shift-left Exit Criteria.
 */
export function buildIntegrationTestReport(options = {}) {
  const attemptList = deliveryCounts(asArray(options.attempts)).candidates;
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
  const { overallPassed, overallStatus } = resolveOverallStatus({
    layers,
    gateChecks,
    noBlockingReview,
    exitEvaluations,
  });
  const environmentMatrix = generatePairwiseMatrix(options.environmentFactors ?? options.testPlan?.environmentFactors);

  return {
    layers,
    latencyStats: latency,
    exitCriteria: gateChecks,
    exitEvaluations,
    environmentMatrix,
    overallPassed,
    overallStatus,
    markdown: renderIntegrationReportMarkdown({
      spec: options.spec ?? null,
      lastAttempt,
      attemptsCount: attemptList.length,
      latency,
      layers,
      exitEvaluations,
      overallStatus,
      environmentMatrix,
    }),
  };
}

const BRIEF_LAYER_NAMES = ['单元测试', 'API', 'E2E', 'ZIP 冷启'];
const BRIEF_VERDICTS = { passed: 'Passed', conditional_passed: 'Conditional Passed', failed: 'Failed', cancelled: 'Cancelled' };

function briefText(value) {
  return escapeCell(value).replace(/[\r\n]+/gu, ' ').slice(0, 250);
}

function briefList(values, moreIn) {
  const list = [...new Set(values.filter(Boolean).map(briefText))];
  const lines = list.slice(0, 8).map(value => `- ${value}`);
  if (list.length > lines.length) lines.push(`- 另有 ${list.length - lines.length} 项，详见 ${moreIn}。`);
  return lines;
}

function briefVerdict(status, releaseGate) {
  if (['cancelled', 'aborted', 'stopped'].includes(status)) return 'Cancelled';
  if (status === 'completed') return BRIEF_VERDICTS[releaseGate?.status] ?? 'Conditional Passed';
  return BRIEF_VERDICTS[status] ?? 'Failed';
}

function briefRtmCoverage(summary) {
  if (!summary) return '未生成 RTM';
  const { designCoveragePct = '—', implCoveragePct = '—', verificationPassPct = '—', verifiedCount = '—', totalReqs = '—' } = summary;
  return `设计 ${designCoveragePct}%，实现 ${implCoveragePct}%，验证 ${verificationPassPct}%（${verifiedCount}/${totalReqs}）`;
}

function briefRtm(rtmReport, releaseGate) {
  const summary = rtmReport?.summary;
  const untested = summary?.untestedReqIds ?? releaseGate?.untestedReqIds;
  const uncovered = summary?.uncoveredReqIds ?? [];
  const failed = summary?.failedReqIds ?? [];
  const ids = values => briefText(values?.join(', ') || (summary ? '无' : '未统计'));
  return [`- RTM 覆盖率：${briefRtmCoverage(summary)}`, `- 未测需求（${untested?.length ?? '—'}）：${ids(untested)}`,
    `- 未覆盖/验证失败需求：${ids([...uncovered, ...failed])}`];
}

function briefTestRows(integrationReport, lastAttempt) {
  const layers = integrationReport?.layers ?? [
    buildUnitLayer(lastAttempt), buildApiLayer(lastAttempt, computeLatencyStats()),
    buildE2eLayer(lastAttempt), buildZipLayer(null),
  ];
  const cases = [lastAttempt?.selfCheck?.cases, lastAttempt?.http?.cases, lastAttempt?.browser?.cases, []];
  const explicitSkips = [lastAttempt?.selfCheck?.testsSkipped, lastAttempt?.http?.skippedCount, lastAttempt?.browser?.skippedCount];
  return BRIEF_LAYER_NAMES.map((name, index) => {
    const layer = layers[index] ?? {};
    const skippedCases = asArray(cases[index]).filter(isCaseSkipped).length;
    const skipped = layer.skipped ?? explicitSkips[index] ?? (skippedCases || Number(layer.status === 'skipped'));
    const status = layer.status || 'no_data';
    const coldStartNote = index === 3 && layer.coldStartStatus === 'skipped' && status !== 'skipped' ? '（冷启动跳过）' : '';
    return `| ${name} | ${layer.passed ?? 0} | ${layer.failed ?? 0} | ${Number(skipped) || 0} | ${status}${coldStartNote} |`;
  });
}

function briefQuality(attempts, bugTracker, pspReport, nodeTraces) {
  const bugs = asArray(bugTracker);
  const blocking = bugs.filter(bug => bug.status !== 'closed' && bug.severity === 'blocking').length;
  const lastAttempt = attempts.at(-1);
  const closed = pspReport?.quality?.closedDefects ?? bugs.filter(bug => bug.status === 'closed').length;
  const shortCircuits = attempts.filter(attempt => attempt.shortCircuited === true
    || ['api_test', 'e2e_test'].includes(attempt.routedBy) && attempt.routing !== 'accepted').length;
  const recorded = attempts.length || nodeTraces?.coding?.attempt || 1;
  const rounds = Math.max(pspReport?.quality?.reworkRounds ?? recorded - 1, 0);
  return `- 开放阻塞缺陷 ${Math.max(blocking, lastAttempt?.review?.openBlockingIssues ?? 0)} 项，已关闭 ${closed} 项，返工 ${rounds} 轮，短路 ${shortCircuits} 次。`;
}

function briefExecutionTrack(assessment, budgetLimits, usage, actualCodingMode) {
  if (!assessment) return [];
  const mode = assessment.mode === 'manual_override' ? '人工覆盖' : '自动判别';
  const coding = actualCodingMode === 'vertical_slices' ? '单 Dev 增量切片' : assessment.useLayeredCoding ? '多 Dev 并行子工作流' : '单 Dev 直连编码';
  return [`- 执行轨道 ${assessment.label}（${mode}，复杂度 ${assessment.score}/100） · 编码模式 ${coding} · 模型调用 ${toNonNegNumber(usage?.calls)} / ${budgetLimits?.maxTotalCalls ?? assessment.budget.maxTotalCalls}（上限）`];
}

export function buildExecutiveSummaryReport({
  runId, status, phase, releaseGate, rtmReport, integrationReport, pspReport,
  attempts = [], bugTracker = [], usage, durationMs, nodeTraces, error, risks = [],
  complexityAssessment, budgetLimits, actualCodingMode,
}) {
  const skippedNodes = Object.entries(nodeTraces ?? {}).flatMap(([id, node]) => (
    node.status === 'skipped' ? [`${id} 已跳过：${node.summary ?? ''}`] : []
  ));
  const unresolved = asArray(integrationReport?.exitEvaluations)
    .filter(item => item.status !== 'passed').map(item => `${item.key} · ${item.status} · ${item.criterion}`);
  const openRisks = risks.filter(risk => risk.state !== 'closed').map(risk => `${risk.id} ${risk.description}`);
  const concerns = briefList([...unresolved, ...skippedNodes, ...openRisks], '集成测试报告、节点日志和风险登记册');
  const warnings = briefList([error, ...asArray(releaseGate?.warnings)], '准出门禁与运行错误记录');
  return [
    '# 交付执行摘要', '',
    '## 交付结论与准出状态',
    `- **${briefVerdict(status, releaseGate)}** · 运行 ${briefText(runId || '—')} · 阶段 ${briefText(phase || '—')}`,
    ...failureBrief(attempts),
    ...(warnings.length ? warnings : ['- 无准出告警记录。']), '',
    '## 需求覆盖与验证矩阵', ...briefRtm(rtmReport, releaseGate), '',
    '| 验证层 | 通过 | 失败 | 跳过 | 状态 |', '| --- | ---: | ---: | ---: | --- |',
    ...briefTestRows(integrationReport, attempts.at(-1)), '',
    '## 缺陷拦截与返工收敛', briefQuality(deliveryCounts(attempts).candidates, bugTracker, pspReport, nodeTraces), '',
    '## 成本与过程度量',
    ...briefExecutionTrack(complexityAssessment, budgetLimits, usage, actualCodingMode),
    `- 总耗时 ${toNonNegNumber(durationMs)} ms，模型调用 ${toNonNegNumber(usage?.calls)} 次，未知用量（unknownUsageCalls）${toNonNegNumber(usage?.unknownUsageCalls)} 次。`, '',
    '## 未验证 / 跳过项与待决风险',
    ...(concerns.length ? concerns : ['- 详见验证矩阵。无额外待决项记录。']), '',
  ].join('\n');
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
  const attemptList = deliveryCounts(asArray(attempts)).candidates;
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
  if (/需求|规格|prd|requirement/iu.test(raw)) return 'requirements';
  if (/设计|架构|契约|design|schema/iu.test(raw)) return 'design_review';
  if (/编码|实现|校验|逻辑|代码|coding|impl/iu.test(raw)) return 'self_check';
  if (/接口|http|api|持久化|sqlite/iu.test(raw)) return 'api_test';
  if (/浏览器|界面|前端|e2e|ui|dom/iu.test(raw)) return 'e2e_test';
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
    `| 独立接口/E2E 验收、三席审查与冷启交付 | ${effort.verificationReviewMs} ms | **${effort.verificationReviewPct}%** |`,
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
