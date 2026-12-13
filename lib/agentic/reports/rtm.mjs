import { asArray, computeLatencyStats, escapeCell, round1, toNonNegNumber } from './shared.mjs';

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

function hasZeroRecordedHttpRequests(testCase) {
  if (testCase?.recordedRequests === 0) return true;
  return Array.isArray(testCase?.requestLog) && testCase.requestLog.length === 0 && testCase.recordedRequests == null;
}

function recordReqCase(byReqId, reqId, testCase, skipped, passed, channel) {
  if (!byReqId[reqId]) {
    byReqId[reqId] = { passed: 0, failed: 0, skipped: 0, total: 0, httpPassed: 0, browserPassed: 0, emptyHttpRequests: 0, caseNames: [] };
  }
  if (skipped) {
    byReqId[reqId].skipped += 1;
    return;
  }
  if (channel === 'http' && passed && hasZeroRecordedHttpRequests(testCase)) {
    byReqId[reqId].emptyHttpRequests += 1;
    return;
  }
  byReqId[reqId].total += 1;
  if (passed) {
    byReqId[reqId].passed += 1;
    if (channel === 'http') byReqId[reqId].httpPassed += 1;
    if (channel === 'browser') byReqId[reqId].browserPassed += 1;
  } else {
    byReqId[reqId].failed += 1;
  }
  byReqId[reqId].caseNames.push(String(testCase?.name ?? testCase?.title ?? ''));
}

export function aggregateRequirementTestResults(cases = [], defaultChannel = 'unknown') {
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
    const channel = testCase?._channel || defaultChannel;
    for (const reqId of reqIds) {
      recordReqCase(byReqId, reqId, testCase, skipped, passed, channel);
    }
  }
  return { byReqId, taggedCaseCount, untaggedCaseCount, skippedCaseCount };
}

function collectAttemptCases(lastAttempt) {
  const httpCases = asArray(lastAttempt?.http?.cases).map(c => ({ ...c, _channel: 'http' }));
  const browserCases = asArray(lastAttempt?.browser?.cases).map(c => ({ ...c, _channel: 'browser' }));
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
    return prdItems.find(p => p?.id === req.prdId) ?? null;
  }
  const norm = value => String(value || '').trim().toLowerCase();
  const target = norm(req.title);
  if (!target) return null;
  return prdItems.find(p => norm(p?.title) === target) ?? null;
}

function resolveRtmRowStatus({ taskIds, implementedFiles, mentionedInBlocking, reqTestStats }) {
  if (taskIds.length === 0 || implementedFiles.length === 0) return 'uncovered';
  if (!reqTestStats || reqTestStats.total === 0) return 'untested';
  if (reqTestStats.failed > 0 || mentionedInBlocking) return 'failed';
  return 'verified';
}

function formatRowExecutionSummary(reqTestStats) {
  if (!reqTestStats || reqTestStats.total === 0) {
    if (reqTestStats?.emptyHttpRequests > 0) return 'REQ 用例 0/0（无真实 HTTP 请求记录）';
    const skipNote = reqTestStats?.skipped > 0 ? `，跳过 ${reqTestStats.skipped}` : '';
    return `REQ 用例 0/0（untested${skipNote}）`;
  }
  const channels = [];
  if (reqTestStats.httpPassed > 0) channels.push(`API ${reqTestStats.httpPassed}`);
  if (reqTestStats.browserPassed > 0) channels.push(`UI ${reqTestStats.browserPassed}`);
  const channelSuffix = channels.length ? ` · ${channels.join(' / ')}` : '';
  return `REQ 用例 ${reqTestStats.passed}/${reqTestStats.total}${channelSuffix}`;
}

function buildUnmappedPrdRow(prdItem) {
  return {
    prdId: prdItem.id || '—',
    reqId: 'UNMAPPED',
    reqTitle: prdItem.title || prdItem.requirement || prdItem.id,
    priority: prdItem.priority || 'P0',
    taskIds: [],
    sourceFiles: [],
    sourceLinkStatus: 'unlinked',
    testMatrixIds: [],
    matchedTestCases: [],
    executionSummary: '未进入设计规格（PRD 漏项）',
    status: 'unmapped_in_spec',
  };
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
    executionSummary: formatRowExecutionSummary(reqTestStats),
    status,
  };
}

function summarizeRtmRows(rows) {
  const totalReqs = rows.length;
  const designCovered = rows.filter(r => r.status !== 'unmapped_in_spec' && r.taskIds.length > 0).length;
  const implCovered = rows.filter(r => r.status !== 'unmapped_in_spec' && r.sourceFiles.length > 0).length;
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
    unmappedPrdIds: rows.filter(r => r.status === 'unmapped_in_spec').map(r => r.prdId),
    uncoveredReqIds: rows.filter(r => r.status === 'uncovered').map(r => r.reqId),
    untestedReqIds: rows.filter(r => r.status === 'untested').map(r => r.reqId),
    failedReqIds: rows.filter(r => r.status === 'failed').map(r => r.reqId),
  };
}

function rtmStatusLabel(status) {
  if (status === 'verified') return '已验证';
  if (status === 'failed') return '失败';
  if (status === 'untested') return '未测试';
  if (status === 'unmapped_in_spec') return '未入设计';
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
  const specRows = reqs.map(req => buildRtmRow(req, ctx));
  const coveredPrdIds = new Set(specRows.map(r => r.prdId).filter(id => id && id !== '—' && id !== 'EXTRA'));
  const unmappedRows = ctx.prdItems
    .filter(item => item?.id && !coveredPrdIds.has(item.id))
    .map(buildUnmappedPrdRow);
  const rows = [...specRows, ...unmappedRows];
  const summary = summarizeRtmRows(rows);
  return { rows, summary, suiteSummary: ctx.flags.executionSummary, markdown: renderRtmMarkdown(spec, rows, summary) };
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
  const ok = Boolean(selfCheck.ok && selfCheck.smokeOk !== false && failed === 0 && passed > 0);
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

function hasIncompleteCases(suite) {
  return Boolean(suite?.skipped || suite?.notRun || suite?.ok === false
    || asArray(suite?.cases).some(item => isCaseSkipped(item) || !isCasePassing(item)));
}

function buildApiLayer(lastAttempt, latency) {
  const passed = toNonNegNumber(lastAttempt?.http?.passed);
  const failed = toNonNegNumber(lastAttempt?.http?.failed);
  const total = passed + failed;
  const ok = Boolean(lastAttempt && failed === 0 && passed > 0 && !hasIncompleteCases(lastAttempt.http));
  return {
    name: 'L2 · 自动化接口与 SQLite 重启持久化测试（HTTP）',
    passed,
    failed,
    status: total === 0 ? 'skipped' : (ok ? 'passed' : 'failed'),
    ok,
    detail: total > 0
      ? `HTTP ${passed} 通过 / ${failed} 失败，${latency.count ? "平均耗时 " + latency.avgMs + "ms，P95 " + latency.p95Ms + "ms" : "无请求计时样本"}`
      : '无数据',
  };
}

function buildE2eLayer(lastAttempt) {
  const browser = lastAttempt?.browser;
  const passed = toNonNegNumber(browser?.passed);
  const failed = toNonNegNumber(browser?.failed);
  const skipped = !browser || Boolean(browser.skipped) || (passed + failed) === 0;
  const ok = !skipped && failed === 0 && passed > 0 && !hasIncompleteCases(browser);
  return {
    name: 'L3 · 真实 Edge 桌面端到端集成测试（E2E）',
    passed: skipped ? 0 : passed,
    failed: skipped ? 0 : failed,
    status: skipped ? 'skipped' : (ok ? 'passed' : 'failed'),
    ok,
    detail: skipped
      ? '浏览器测试已跳过（不计入通过）'
      : `桌面 1280×800 共 ${passed} 通过 / ${failed} 失败 / ${browser.notRun ?? 0} 未执行`,
  };
}

function isCompleteArchiveRun(releaseVerification) {
  return releaseVerification.coldStart?.httpStatus === 200
    && releaseVerification.coldStart.passed !== false && releaseVerification.terminationConfirmed !== false
    && releaseVerification.sourceUnchanged !== false
    && [releaseVerification.http, releaseVerification.browserSuite].every(s => s?.passed > 0 && !s.failed && !hasIncompleteCases(s));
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
  const checksPassed = releaseVerification.status === 'checks_passed';
  const archiveOk = checksPassed && isCompleteArchiveRun(releaseVerification);
  const coldStartSkipped = Boolean(releaseVerification.coldStart?.skipped);
  const httpPassed = toNonNegNumber(releaseVerification.http?.passed);
  const browserPassed = toNonNegNumber(releaseVerification.browserSuite?.passed);
  if (checksPassed && coldStartSkipped) {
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
  const coldStartText = 'HTTP 200 / STOP_CONFIRMED';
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
  const targetRows = p0Rows.length > 0 ? p0Rows : rows.filter(row => !row.isNfr);
  if (!targetRows.length) return { passed: false, status: 'unverified' };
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
  const scopeComplete = asArray(rtm?.rows).every(r => r.status !== 'unmapped_in_spec');
  const gateChecks = {
    p0_verified: p0.passed && scopeComplete,
    scope_complete: scopeComplete,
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
  { name: '视口', values: ['桌面 1280×800'] },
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
    latency.count ? `- **${asArray(lastAttempt?.http?.cases).some(c => c.requestDurationsMs) ? "HTTP 请求耗时" : "历史用例耗时"}** 共 ${latency.count} 个样本，平均 ${latency.avgMs} ms，P95 ${latency.p95Ms} ms，最大 ${latency.maxMs} ms` : '- 未采集到接口请求耗时。',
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
