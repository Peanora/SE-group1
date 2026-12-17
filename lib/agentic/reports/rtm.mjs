import { sourceLinks } from '../spec/source-links.mjs';
import { asArray, computeLatencyStats, escapeCell, round1, toNonNegNumber } from './shared.mjs';
import { resolveProjectProfile } from '../../stacks/registry.mjs';
import { evaluateVerificationLevel, formatVerificationLevelMarkdown } from '../workflow/verification-level.mjs';
import {
  collectLatestCandidateCases,
  evaluateRequirementMatrixRows,
  extractReqIdsFromTestName,
  extractReviewBlockingIssues,
  formatMatrixItemBrief,
  hasZeroRecordedHttpRequests,
  isCasePassing,
  isCaseSkipped,
  isVersionMismatched,
} from './matrix-verification.mjs';

export { extractReqIdsFromTestName };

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

function resolveLinkProvenance(reqId, linkedTasks) {
  if (!linkedTasks.length) return 'unlinked';
  const sources = linkedTasks.map(t => {
    if (t.requirementSources?.[reqId]) return t.requirementSources[reqId];
    if (asArray(t.inferredRequirementIds).includes(reqId)) return 'system_inferred';
    return 'explicit_plan';
  });
  for (const preferred of ['user_specified', 'explicit_plan', 'agent_revised']) {
    if (sources.includes(preferred)) return preferred;
  }
  return sources.includes('system_inferred') ? 'system_inferred' : 'explicit_plan';
}

function isUnverifiedInferredLink(linkProvenance, reqTestStats, matrixEval) {
  if (linkProvenance !== 'system_inferred') return false;
  return !(reqTestStats?.passed > 0) && !(matrixEval?.verifiedMatrixIds?.length > 0);
}

function resolveMatrixRtmStatus(matrixEval, reqTestStats, mentionedInBlocking) {
  if (mentionedInBlocking || matrixEval.failedMatrixIds.length > 0 || reqTestStats?.failed > 0) return 'failed';
  return matrixEval.missingMatrixIds.length > 0 ? 'untested' : 'verified';
}

function resolveRtmRowStatus({ taskIds, implementedFiles, mentionedInBlocking, reqTestStats, matrixEval, linkProvenance }) {
  if (!taskIds.length || !implementedFiles.length) return 'uncovered';
  if (isUnverifiedInferredLink(linkProvenance, reqTestStats, matrixEval)) return 'untested';
  if (matrixEval?.results?.length > 0) return resolveMatrixRtmStatus(matrixEval, reqTestStats, mentionedInBlocking);
  if (!reqTestStats || reqTestStats.total === 0) return 'untested';
  if (reqTestStats.failed > 0 || mentionedInBlocking) return 'failed';
  return reqTestStats.skipped > 0 ? 'untested' : 'verified';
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
  const skipSuffix = reqTestStats.skipped > 0 ? ` · 跳过 ${reqTestStats.skipped}` : '';
  return `REQ 用例 ${reqTestStats.passed}/${reqTestStats.total}${channelSuffix}${skipSuffix}`;
}

function formatMatrixRowExecutionSummary(matrixEval, reqTestStats) {
  if (!matrixEval || !matrixEval.results.length) return formatRowExecutionSummary(reqTestStats);
  const total = matrixEval.results.length;
  const verified = matrixEval.verifiedMatrixIds.length;
  const notes = [];
  if (matrixEval.failedMatrixItems.length) {
    notes.push(`失败：${matrixEval.failedMatrixItems.map(formatMatrixItemBrief).join('、')}`);
  }
  if (matrixEval.missingMatrixItems.length) {
    notes.push(`缺项：${matrixEval.missingMatrixItems.map(formatMatrixItemBrief).join('、')}`);
  }
  if (notes.length) return `矩阵 ${verified}/${total} 通过（${notes.join('；')}）`;
  if (reqTestStats && reqTestStats.total > 0) {
    return `矩阵 ${verified}/${total} 通过 · ${formatRowExecutionSummary(reqTestStats)}`;
  }
  return `矩阵 ${verified}/${total} 通过`;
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
    matrixResults: [],
    verifiedMatrixIds: [],
    missingMatrixIds: [],
    failedMatrixIds: [],
    missingMatrixItems: [],
    matchedTestCases: [],
    executionSummary: '未进入设计规格（PRD 漏项）',
    status: 'unmapped_in_spec',
  };
}

function buildMatrixRowFields(matrixEval) {
  return {
    matrixResults: matrixEval ? matrixEval.results : [],
    verifiedMatrixIds: matrixEval ? matrixEval.verifiedMatrixIds : [],
    missingMatrixIds: matrixEval ? matrixEval.missingMatrixIds : [],
    failedMatrixIds: matrixEval ? matrixEval.failedMatrixIds : [],
    missingMatrixItems: matrixEval ? matrixEval.missingMatrixItems : [],
  };
}

function collectRtmMatchedCases(matrixEval, reqTestStats) {
  return [...new Set([
    ...(matrixEval ? matrixEval.results.flatMap(item => item.matchedCases) : []),
    ...(reqTestStats ? reqTestStats.caseNames : []),
  ])];
}

function normId(value) {
  return String(value || '').trim().toUpperCase();
}

function httpSourceReceipt(options) {
  if (options.stackProfile?.runtimeAdapter !== 'http-process') return null;
  const tests = new RegExp(options.stackProfile.filePolicy.testPattern);
  const source = p => !tests.test(p) && !/^(?:tests?|docs|scripts)\//iu.test(p)
    && /^(?:src|server|client|public|migrations)\/.*\.(?:[mc]?[jt]sx?|py|go|java|vue|html|css|sql)$/iu.test(p);
  // Only a single-task candidate can attribute all its written paths to one
  // requirement owner. A multi-task plan still needs explicit file ownership.
  const tasks = asArray(options.tasks);
  const task = tasks.length === 1 ? tasks[0] : null;
  const record = task && options.taskStatuses?.[task.id];
  const matched = record?.status === 'passed' && options.candidateCommit && record.commitSha === options.candidateCommit;
  return { source, actual: matched ? asArray(record.writtenFiles) : [] };
}

function linkedImplementationFiles(linkedTasks, ctx) {
  const paths = linkedTasks.flatMap(t => t.writePaths ?? t.suggestedFiles ?? []);
  if (linkedTasks.length && ctx.httpReceipt) paths.push(...ctx.httpReceipt.actual);
  return [...new Set(paths)].filter(p => ctx.actualFileSet.has(p) && (!ctx.httpReceipt || ctx.httpReceipt.source(p)));
}

function buildRtmRow(req, ctx) {
  const matchedPrd = ctx.sourceLinks
    ? ctx.prdItems.find(p => p.id === ctx.sourceLinks.get(req.id))
    : matchPrdItem(req, ctx.prdItems);
  const reqIdNorm = normId(req.id);
  const linkedTasks = ctx.taskList.filter(t => asArray(t.requirementIds).includes(req.id));
  const taskIds = linkedTasks.map(t => t.id);
  const implementedFiles = linkedImplementationFiles(linkedTasks, ctx);
  const matrixRows = ctx.testMatrix.filter(tm => normId(tm.reqId || tm.requirementId) === reqIdNorm);
  const mentionedInBlocking = ctx.blockingIssues.some(b => `${b.title || ''} ${b.detail || ''}`.includes(req.id));
  const reqTestStats = ctx.caseTracking.byReqId[reqIdNorm] ?? null;
  const matrixEval = matrixRows.length > 0
    ? evaluateRequirementMatrixRows(req.id, matrixRows, ctx.candidateEvidence)
    : null;
  const linkProvenance = resolveLinkProvenance(req.id, linkedTasks);
  const status = resolveRtmRowStatus({ taskIds, implementedFiles, mentionedInBlocking, reqTestStats, matrixEval, linkProvenance });
  const baseSummary = formatMatrixRowExecutionSummary(matrixEval, reqTestStats);
  const executionSummary = linkProvenance === 'system_inferred' ? `${baseSummary} · 来源：系统推断` : baseSummary;

  return {
    prdId: matchedPrd?.id || '—',
    reqId: req.id,
    reqTitle: req.title,
    priority: matchedPrd?.priority || req.priority || 'P0',
    taskIds,
    linkProvenance,
    sourceFiles: implementedFiles,
    sourceLinkStatus: implementedFiles.length > 0 ? 'linked' : 'unlinked',
    testMatrixIds: matrixRows.map(tm => tm.id),
    ...buildMatrixRowFields(matrixEval),
    matchedTestCases: collectRtmMatchedCases(matrixEval, reqTestStats),
    executionSummary,
    status,
  };
}

function summarizeRtmRows(rows) {
  const totalReqs = rows.length;
  const designCovered = rows.filter(r => r.status !== 'unmapped_in_spec' && r.taskIds.length > 0).length;
  const implCovered = rows.filter(r => r.status !== 'unmapped_in_spec' && r.sourceFiles.length > 0).length;
  const verifiedCount = rows.filter(r => r.status === 'verified').length;
  const pct = count => (totalReqs > 0 ? round1((count / totalReqs) * 100) : 0);
  const allMatrixResults = rows.flatMap(r => asArray(r.matrixResults));
  const missingMatrixItems = rows.flatMap(r => asArray(r.missingMatrixItems));
  const failedMatrixIds = rows.flatMap(r => asArray(r.failedMatrixIds));
  return {
    totalReqs,
    designCovered,
    implCovered,
    verifiedCount,
    designCoveragePct: pct(designCovered),
    implCoveragePct: pct(implCovered),
    verificationPassPct: pct(verifiedCount),
    totalMatrixItems: allMatrixResults.length,
    verifiedMatrixCount: allMatrixResults.filter(item => item.status === 'verified').length,
    missingMatrixIds: missingMatrixItems.map(item => item.id),
    failedMatrixIds,
    missingMatrixItems: missingMatrixItems.map(item => ({
      id: item.id,
      reqId: item.reqId,
      inputType: item.inputType,
      viewport: item.viewport,
      expectedChannel: item.expectedChannel,
      scenario: item.scenario,
      reason: item.reason,
    })),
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

function renderDecisionsSection(decisions) {
  const list = asArray(decisions);
  if (!list.length) return [];
  return [
    '## 零、关键决策追踪（Decision → PRD/REQ）',
    '',
    '| 编号 | 议题 | 裁决 | 依据 | 责任人 |',
    '| --- | --- | --- | --- | --- |',
    ...list.map(d => `| \`${escapeCell(d.id || 'D-?')}\` | ${escapeCell(d.topic || d.action || '—')} | ${escapeCell(d.ruling || d.reason || '—')} | ${escapeCell(d.rationale || d.detail || '—')} | ${escapeCell(d.owner || '主 Agent')} |`),
    '',
  ];
}

function renderRtmMarkdown(spec, rows, summary, decisions = []) {
  const lines = [
    `# 全链路需求追踪矩阵（RTM）：${spec?.title || 'Web 应用'}`,
    '',
    '> 由平台确定性聚合引擎自动合成（零额外模型调用），完整贯通 决策 → PRD → 设计规格 REQ → PM 任务 TASK → 实际源码 → 前置测试矩阵 TM → 独立验收结果。',
    '',
    ...renderDecisionsSection(decisions),
    '## 一、需求覆盖率总览',
    '',
    `- **需求设计覆盖率（REQ → TASK）**：\`${summary.designCovered}/${summary.totalReqs}\`（**${summary.designCoveragePct}%**）`,
    `- **需求实现覆盖率（REQ → Source）**：\`${summary.implCovered}/${summary.totalReqs}\`（**${summary.implCoveragePct}%**）`,
    `- **需求验证通过率（REQ → Verified）**：\`${summary.verifiedCount}/${summary.totalReqs}\`（**${summary.verificationPassPct}%**）`,
    ...(summary.totalMatrixItems > 0 ? [`- **测试矩阵逐项通过率（TM → Verified）**：\`${summary.verifiedMatrixCount}/${summary.totalMatrixItems}\``] : []),
    ...(summary.uncoveredReqIds.length ? [`- **⚠️ 覆盖缺口告警**：以下需求尚未完整映射或实现：\`${summary.uncoveredReqIds.join(', ')}\``] : []),
    ...(summary.untestedReqIds.length ? [`- **⚠️ 未测需求告警**：以下需求缺少带编号的对应测试用例：\`${summary.untestedReqIds.join(', ')}\``] : []),
    ...(summary.missingMatrixItems?.length ? [`- **⚠️ 必测矩阵缺项告警**：${summary.missingMatrixItems.map(item => `\`${escapeCell(item.id)}\`（${escapeCell(item.reqId)}${item.inputType ? ` · ${escapeCell(item.inputType)}` : ''}${item.viewport ? `/${escapeCell(item.viewport)}` : ''}${item.scenario ? ` · ${escapeCell(item.scenario)}` : ''}：${escapeCell(item.reason)}）`).join('；')}`] : []),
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
  const candidateEvidence = collectLatestCandidateCases(options.attempts, {
    candidateCommit: options.candidateCommit ?? null,
    sourceHash: options.sourceHash ?? null,
  });
  const lastAttempt = candidateEvidence.attempt;
  const activeReview = options.review ?? lastAttempt?.review ?? null;
  const reviewIssues = extractReviewBlockingIssues(activeReview, {
    routing: lastAttempt?.routing ?? null,
    status: lastAttempt?.status ?? null,
  });
  return {
    prdItems: asArray(options.prd?.inScope),
    taskList: asArray(options.tasks),
    httpReceipt: httpSourceReceipt(options),
    actualFileSet,
    testMatrix: asArray(options.testPlan?.testMatrix),
    flags: getAttemptExecutionFlags(lastAttempt),
    candidateEvidence,
    caseTracking: aggregateRequirementTestResults(candidateEvidence.cases),
    blockingIssues: reviewIssues.codeDefects,
    hasOpenBlocking: toNonNegNumber(activeReview?.openBlockingIssues) > 0 || reviewIssues.all.length > 0,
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
  if (options.meetingMode === 'source') {
    const verified = ctx.prdItems.filter(item => item.evidenceVerified === true && item.sourceBasis === item.requirement);
    ctx.sourceLinks = sourceLinks(verified, reqs);
    for (const item of verified) {
      if (item.originalReqId) ctx.sourceLinks.set(item.originalReqId, item.id);
    }
  }
  const specRows = reqs.map(req => buildRtmRow(req, ctx));
  const coveredPrdIds = new Set(specRows.map(r => r.prdId).filter(id => id && id !== '—' && id !== 'EXTRA'));
  const unmappedRows = ctx.prdItems
    .filter(item => item?.id && !coveredPrdIds.has(item.id))
    .map(buildUnmappedPrdRow);
  const rows = [...specRows, ...unmappedRows];
  const summary = summarizeRtmRows(rows);
  const decisions = asArray(options.decisions);
  return {
    rows,
    summary,
    decisions,
    suiteSummary: ctx.flags.executionSummary,
    candidateCommit: ctx.candidateEvidence.activeCommit ?? null,
    sourceHash: ctx.candidateEvidence.activeHash ?? null,
    markdown: renderRtmMarkdown(spec, rows, summary, decisions),
  };
}

function buildUnitLayer(lastAttempt, unitStale = false) {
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
  const ok = Boolean(selfCheck.ok && selfCheck.smokeOk !== false && failed === 0 && passed > 0 && !unitStale);
  const staleSuffix = unitStale ? '（包含旧候选版本自检结果，不可放行）' : '';
  return {
    name: 'L1 · 单元测试与自检（Coding Self-Check）',
    passed,
    failed,
    status: ok ? 'passed' : 'failed',
    ok,
    smokeStatus,
    detail: `单测 ${passed} 通过 / ${failed} 失败，冒烟=${smokeText}${staleSuffix}`,
  };
}

function isTimingSample(item) {
  // Older aggregate reports stored unlabelled latency samples in "cases".
  // These samples have timing data only and never verify a matrix item.
  return Number.isFinite(item?.durationMs) && Object.keys(item).length === 1;
}

function hasIncompleteCases(suite) {
  return Boolean(suite?.skipped || suite?.notRun || suite?.ok === false
    || asArray(suite?.cases).some(item => !isTimingSample(item) && !isCasePassing(item)));
}

function buildApiLayer(lastAttempt, latency, httpStale = false) {
  const passed = toNonNegNumber(lastAttempt?.http?.passed);
  const failed = toNonNegNumber(lastAttempt?.http?.failed);
  const total = passed + failed;
  const ok = Boolean(lastAttempt && failed === 0 && passed > 0 && !httpStale && !hasIncompleteCases(lastAttempt.http));
  const staleSuffix = httpStale ? '（包含旧候选版本跨版用例，不可放行）' : '';
  return {
    name: 'L2 · 自动化接口与 SQLite 重启持久化测试（HTTP）',
    passed,
    failed,
    status: total === 0 ? 'skipped' : (ok ? 'passed' : 'failed'),
    ok,
    detail: total > 0
      ? `HTTP ${passed} 通过 / ${failed} 失败，${latency.count ? '平均耗时 ' + latency.avgMs + 'ms，P95 ' + latency.p95Ms + 'ms' : '无请求计时样本'}${staleSuffix}`
      : '无数据',
  };
}

function buildSmokeBrowserLayer(browser, passed, failed, ok, staleSuffix) {
  const isMv3 = browser.runner === 'browser-extension-mv3';
  const name = isMv3
    ? 'L2 · MV3 Manifest 与 CSP 静态校验（非真实浏览器 E2E）'
    : 'L2 · 首页 HTTP 探活检查（非真实浏览器 E2E）';
  const detail = isMv3
    ? `仅执行 MV3 静态校验（${passed} 通过 / ${failed} 失败），未执行真实浏览器交互${staleSuffix}`
    : `仅执行首页 HTTP 探活（${passed} 通过 / ${failed} 失败），未验证真实浏览器渲染与点击交互${staleSuffix}`;
  return { name, passed, failed, status: ok ? 'passed' : 'failed', ok, isRealBrowserE2e: false, detail };
}

function isSmokeBrowserRunner(browser) {
  if (browser.realBrowserExecuted === false) return true;
  return ['http-smoke-probe', 'static-web', 'browser-extension-mv3'].includes(String(browser.runner || ''));
}

function buildE2eLayer(lastAttempt, browserStale = false) {
  const browser = lastAttempt?.browser;
  const passed = toNonNegNumber(browser?.passed);
  const failed = toNonNegNumber(browser?.failed);
  if (!browser || browser.skipped || (passed + failed) === 0) {
    return {
      name: 'L3 · 真实 Edge 桌面端到端集成测试（E2E）',
      passed: 0,
      failed: 0,
      status: 'skipped',
      ok: false,
      isRealBrowserE2e: false,
      detail: '浏览器测试已跳过（不计入通过）',
    };
  }
  const ok = failed === 0 && passed > 0 && !browserStale && !hasIncompleteCases(browser);
  const staleSuffix = browserStale ? '（包含旧候选版本跨版用例，不可放行）' : '';
  if (isSmokeBrowserRunner(browser)) return buildSmokeBrowserLayer(browser, passed, failed, ok, staleSuffix);
  return {
    name: 'L3 · 真实 Edge 桌面端到端集成测试（E2E）',
    passed,
    failed,
    status: ok ? 'passed' : 'failed',
    ok,
    isRealBrowserE2e: true,
    detail: `桌面 1280×800 共 ${passed} 通过 / ${failed} 失败 / ${browser.notRun ?? 0} 未执行${staleSuffix}`,
  };
}

function buildContractLayer(suite, engineName) {
  const passed = toNonNegNumber(suite?.passed);
  const failed = toNonNegNumber(suite?.failed);
  const ok = Boolean(suite?.ok === true && passed > 0 && failed === 0 && !suite?.skipped);
  return {
    name: `L2 · 独立黑盒契约验收（${suite?.engine || engineName}）`,
    passed,
    failed,
    status: ok ? 'passed' : (passed + failed === 0 ? 'skipped' : 'failed'),
    ok,
    detail: `契约用例 ${passed} 通过 / ${failed} 失败`,
  };
}

function buildContractAwareApiLayer(lastAttempt, latency, httpStale, profile) {
  if (!profile || profile.isLegacyNodeWeb) return buildApiLayer(lastAttempt, latency, httpStale);
  const engines = profile.verificationEngines || [];
  if (engines.includes('http')) return buildApiLayer(lastAttempt, latency, httpStale);
  if (engines.includes('cli') || engines.includes('package')) return buildContractLayer(lastAttempt?.contract, engines[0]);
  return {
    name: 'L2 · 自动化接口测试（当前应用形态免测）',
    passed: 0,
    failed: 0,
    status: 'passed',
    ok: true,
    detail: `应用形态「${profile.archetype.name}」无需独立 HTTP 后端测试`,
  };
}

function buildArchetypeE2eLayer(lastAttempt, browserStale, profile) {
  if (!profile || profile.isLegacyNodeWeb) return buildE2eLayer(lastAttempt, browserStale);
  if ((profile.verificationEngines || []).includes('browser')) return buildE2eLayer(lastAttempt, browserStale);
  return {
    name: 'L3 · 浏览器端到端验收（当前应用形态免测）',
    passed: 0,
    failed: 0,
    status: 'passed',
    ok: true,
    detail: `应用形态「${profile.archetype.name}」无需浏览器端到端测试`,
  };
}

function collectArchiveSuites(releaseVerification, profile) {
  const engines = profile.verificationEngines || [];
  const suites = [];
  if (engines.includes('http')) suites.push(releaseVerification.http);
  if (engines.includes('browser')) suites.push(releaseVerification.browserSuite);
  if (engines.includes('cli') || engines.includes('package')) suites.push(releaseVerification.contractSuite);
  return suites;
}

function isCompleteArchiveRun(releaseVerification, profile = null) {
  const cold = releaseVerification.coldStart;
  if (!cold || cold.passed === false || releaseVerification.terminationConfirmed === false || releaseVerification.sourceUnchanged === false) {
    return false;
  }
  if (!profile || profile.isLegacyNodeWeb) {
    return cold.httpStatus === 200
      && [releaseVerification.http, releaseVerification.browserSuite].every(s => s?.passed > 0 && !s.failed && !hasIncompleteCases(s));
  }
  const engines = profile.verificationEngines || [];
  const needsHttp200 = engines.includes('http') || (engines.includes('browser') && profile.archetypeId !== 'browser-extension');
  if (needsHttp200 && cold.httpStatus !== 200) return false;
  const suites = collectArchiveSuites(releaseVerification, profile);
  return suites.length > 0 && suites.every(s => s?.passed > 0 && !s.failed && !hasIncompleteCases(s));
}

function buildPendingZipLayer() {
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

function buildSkippedColdStartZipLayer(httpPassed, browserPassed, versionMismatch) {
  return {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed: 0,
    failed: 0,
    status: 'skipped',
    ok: false,
    coldStartStatus: 'skipped',
    archiveOk: !versionMismatch,
    detail: `冷启动已跳过（不计入通过），包内复验 HTTP ${httpPassed}、Edge ${browserPassed} 通过`,
  };
}

function formatZipFailureDetail(releaseVerification, versionMismatch) {
  if (versionMismatch) return '归档复验对应的候选版本与当前被测提交不一致';
  return releaseVerification.error || '复验未通过';
}

function buildZipLayer(releaseVerification, versionMismatch = false, profile = null) {
  if (!releaseVerification) return buildPendingZipLayer();
  const checksPassed = releaseVerification.status === 'checks_passed';
  const coldStartSkipped = Boolean(releaseVerification.coldStart?.skipped);
  const httpPassed = toNonNegNumber(releaseVerification.http?.passed);
  const browserPassed = toNonNegNumber(releaseVerification.browserSuite?.passed);
  if (checksPassed && coldStartSkipped) {
    return buildSkippedColdStartZipLayer(httpPassed, browserPassed, versionMismatch);
  }
  const archiveOk = checksPassed && !versionMismatch && isCompleteArchiveRun(releaseVerification, profile);
  if (archiveOk) {
    return {
      name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
      passed: 1,
      failed: 0,
      status: 'passed',
      ok: true,
      coldStartStatus: 'passed',
      archiveOk: true,
      detail: `冷启动 HTTP 200 / STOP_CONFIRMED，复验 HTTP ${httpPassed}、Edge ${browserPassed} 通过`,
    };
  }
  return {
    name: 'L4 · 干净目录 ZIP 解包冷启动复验（Staging）',
    passed: 0,
    failed: 1,
    status: 'failed',
    ok: false,
    coldStartStatus: coldStartSkipped ? 'skipped' : 'failed',
    archiveOk: false,
    detail: formatZipFailureDetail(releaseVerification, versionMismatch),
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

const CONTRACT_CRITERION = { id: 'contract_passed', key: 'contract_passed', criterion: '独立契约/装包黑盒验收全部通过' };

function criteriaForProfile(profile, rawCriteria) {
  if (!profile || profile.isLegacyNodeWeb) return normalizeExitCriteriaList(rawCriteria);
  const allowed = new Set(profile.releaseGates || []);
  const base = [...DEFAULT_STRUCTURED_CRITERIA, CONTRACT_CRITERION].filter(item => allowed.has(item.key));
  return base.length ? base : normalizeExitCriteriaList(rawCriteria);
}

function evaluateP0Verified(rtm) {
  const rows = asArray(rtm?.rows);
  if (!rtm || rows.length === 0) return { passed: false, status: 'unverified' };
  const p0Rows = rows.filter(r => r.priority === 'P0');
  const targetRows = p0Rows.length > 0 ? p0Rows : rows.filter(row => !row.isNfr);
  if (!targetRows.length) return { passed: false, status: 'unverified' };
  const passed = targetRows.every(r => (
    r.status === 'verified'
    && asArray(r.missingMatrixIds).length === 0
    && asArray(r.failedMatrixIds).length === 0
  ));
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

function dedupeMatrixItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const id = normId(item?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  return out;
}

function collectFunctionalRowMatrixGaps(row, evaluatedIds, missing, failed) {
  for (const res of asArray(row.matrixResults)) {
    if (res?.id) evaluatedIds.add(normId(res.id));
  }
  const rowMissing = asArray(row.missingMatrixItems);
  if (rowMissing.length) missing.push(...rowMissing);
  else {
    for (const id of asArray(row.missingMatrixIds)) {
      missing.push({ id, reqId: row.reqId, reason: '缺少对应执行证据' });
    }
  }
  const failedResults = asArray(row.matrixResults).filter(item => item.status === 'failed');
  if (failedResults.length) failed.push(...failedResults);
  else {
    for (const id of asArray(row.failedMatrixIds)) {
      failed.push({ id, reqId: row.reqId, reason: '关联矩阵用例执行失败' });
    }
  }
}

function collectNfrRowMatrixGaps(row, evaluatedIds, missing, failed) {
  if (!row.isNfr) return;
  // Detailed results were collected just above. A missing sibling must not
  // cause verified checks to be regenerated. Keep the fallback for legacy rows.
  const results = asArray(row.matrixResults);
  const detailed = new Set(results.some(r => r.status !== 'verified') ? results.map(r => normId(r.id)) : []);
  for (const id of asArray(row.testMatrixIds)) {
    evaluatedIds.add(normId(id));
    if (detailed.has(normId(id))) continue;
    if (row.status === 'failed') {
      failed.push({ id, reqId: row.reqId, reason: row.executionSummary || 'NFR 必测矩阵项失败' });
    } else if (row.status !== 'verified') {
      missing.push({ id, reqId: row.reqId, reason: row.executionSummary || 'NFR 必测矩阵项未验证' });
    }
  }
}

function collectRowMatrixGaps(rows, missing, failed) {
  const evaluatedIds = new Set();
  for (const row of rows) {
    collectFunctionalRowMatrixGaps(row, evaluatedIds, missing, failed);
    collectNfrRowMatrixGaps(row, evaluatedIds, missing, failed);
  }
  return evaluatedIds;
}

function groupDeclaredMatrixByReq(declaredMatrix) {
  const byReq = new Map();
  for (const row of declaredMatrix) {
    if (!row?.id) continue;
    const reqKey = String(row.reqId || row.requirementId || 'UNLINKED').trim() || 'UNLINKED';
    if (!byReq.has(reqKey)) byReq.set(reqKey, []);
    byReq.get(reqKey).push(row);
  }
  return byReq;
}

function collectUnevaluatedTestPlanGaps(testPlan, evaluatedIds, candidateEvidence, lastAttempt, missing, failed) {
  const declaredMatrix = asArray(testPlan?.testMatrix);
  if (!declaredMatrix.length) return;
  const hasExplicitCases = Array.isArray(lastAttempt?.http?.cases) || Array.isArray(lastAttempt?.browser?.cases);
  if (!hasExplicitCases && evaluatedIds.size === 0) return;

  const byReq = groupDeclaredMatrixByReq(declaredMatrix);
  for (const [reqId, groupRows] of byReq.entries()) {
    const unevaluatedSet = new Set(groupRows.map(r => normId(r.id)).filter(id => !evaluatedIds.has(id)));
    if (!unevaluatedSet.size) continue;
    const evaluated = evaluateRequirementMatrixRows(reqId, groupRows, candidateEvidence);
    missing.push(...evaluated.missingMatrixItems.filter(item => unevaluatedSet.has(normId(item.id))));
    failed.push(...evaluated.failedMatrixItems.filter(item => unevaluatedSet.has(normId(item.id))));
  }
}

const NON_REMEDIABLE_NFR_GATE_REASONS = new Set([
  '仅执行了桌面视口，其他尺寸尚未验证',
  '接口耗时无法证明渲染或并发指标',
  '事务一致性需独立的回滚或原子性证据',
  '未提供可按接口请求验证的 P95 阈值',
]);

function isWaivedNonRemediableResult(res) {
  const passed = Number(res?.passedCount) || 0;
  const failed = Number(res?.failedCount) || 0;
  return passed > 0 && failed === 0 && NON_REMEDIABLE_NFR_GATE_REASONS.has(String(res?.reason || '').trim());
}

function collectWaivedNonRemediableNfrIds(rtm) {
  const waived = new Set();
  const nfrRows = [...asArray(rtm?.nfrRows), ...asArray(rtm?.rows).filter(row => row?.isNfr)];
  for (const row of nfrRows) {
    for (const res of asArray(row?.matrixResults)) {
      const id = normId(res?.id);
      if (id && isWaivedNonRemediableResult(res)) waived.add(id);
    }
  }
  return waived;
}

function collectMandatoryMatrixGaps({ rtm, testPlan, candidateEvidence, lastAttempt }) {
  const missing = [];
  const failed = [];
  const rows = asArray(rtm?.rows);
  const evaluatedIds = collectRowMatrixGaps(rows, missing, failed);
  const waivedNfrIds = collectWaivedNonRemediableNfrIds(rtm);
  for (const id of waivedNfrIds) evaluatedIds.add(id);

  for (const item of asArray(rtm?.summary?.missingMatrixItems)) missing.push(item);
  for (const id of asArray(rtm?.summary?.missingMatrixIds)) {
    missing.push({ id, reqId: '', reason: '缺少对应执行证据' });
  }
  for (const id of asArray(rtm?.summary?.failedMatrixIds)) {
    failed.push({ id, reqId: '', reason: '关联矩阵用例执行失败' });
  }

  collectUnevaluatedTestPlanGaps(testPlan, evaluatedIds, candidateEvidence, lastAttempt, missing, failed);
  const missingMatrixItems = dedupeMatrixItems(missing).filter(item => !waivedNfrIds.has(normId(item?.id)));
  const failedMatrixItems = dedupeMatrixItems(failed);
  return {
    missingMatrixItems,
    failedMatrixItems,
    matrixComplete: missingMatrixItems.length === 0 && failedMatrixItems.length === 0,
  };
}

function evaluateStructuredExitCriteria({ layers, noBlockingReview, rtm, testPlan, matrixComplete = true, versionAligned = true, profile = null }) {
  const [unitLayer, apiLayer, e2eLayer, zipLayer] = layers;
  const p0 = evaluateP0Verified(rtm);
  const scopeComplete = asArray(rtm?.rows).every(r => r.status !== 'unmapped_in_spec');
  const gateChecks = {
    p0_verified: p0.passed && scopeComplete && matrixComplete && versionAligned,
    scope_complete: scopeComplete,
    unit_passed: unitLayer.status === 'passed' && unitLayer.ok,
    api_passed: apiLayer.status === 'passed' && apiLayer.ok,
    contract_passed: apiLayer.status === 'passed' && apiLayer.ok,
    e2e_not_skipped: e2eLayer.status === 'passed' && e2eLayer.ok,
    no_blocking_review: noBlockingReview,
    zip_verified: zipLayer.status === 'passed' && zipLayer.ok,
  };
  const activeCriteria = criteriaForProfile(profile, testPlan?.exitCriteria);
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

function renderMissingMatrixLines(missingMatrixItems) {
  if (!missingMatrixItems.length) return [];
  return [
    '- **⚠️ 缺失必测矩阵项**：'
      + missingMatrixItems.map(item => `\`${escapeCell(item.id)}\`（${escapeCell(formatMatrixItemBrief(item))}：${escapeCell(item.reason)}）`).join('；'),
    '',
  ];
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function renderVersionMismatchLines(versionAligned, activeCommit, rtm) {
  if (versionAligned) return [];
  const rtmCommit = nonEmptyString(rtm?.candidateCommit);
  const detail = rtmCommit && activeCommit && rtmCommit !== activeCommit
    ? `当前被测提交 \`${activeCommit}\` 与 RTM 记录提交 \`${rtmCommit}\` 不一致，已拦截放行。`
    : '当前候选版本缺少匹配的同版本验收轮次或与 RTM 记录不一致，已拦截放行。';
  return [`- **❌ 候选版本不一致**：${detail}`, ''];
}

function renderIntegrationReportMarkdown({ spec, lastAttempt, activeCommit, attemptsCount, latency, layers, exitEvaluations, overallStatus, environmentMatrix, missingMatrixItems = [], versionAligned = true, rtm = null, verificationLevel = null }) {
  const verdict = formatIntegrationVerdict(overallStatus);
  const displayedCommit = activeCommit || lastAttempt?.candidateCommit || '—';
  const levelSection = verificationLevel ? [formatVerificationLevelMarkdown(verificationLevel), ''] : [];
  return [
    `# 集成测试报告（Integration Test Report）：${spec?.title || 'Web 应用'}`,
    '',
    `- **综合准出结论**：${verdict}`,
    `- **被测候选提交**：\`${displayedCommit}\``,
    `- **总测试轮次**：${attemptsCount} 轮`,
    latency.count ? `- **${asArray(lastAttempt?.http?.cases).some(c => c.requestDurationsMs) ? 'HTTP 请求耗时' : '历史用例耗时'}** 共 ${latency.count} 个样本，平均 ${latency.avgMs} ms，P95 ${latency.p95Ms} ms，最大 ${latency.maxMs} ms` : '- 未采集到接口请求耗时。',
    '',
    ...levelSection,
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
    ...renderVersionMismatchLines(versionAligned, activeCommit, rtm),
    ...renderMissingMatrixLines(missingMatrixItems),
    ...renderEnvironmentMatrixSection(environmentMatrix),
  ].join('\n');
}

function isReviewGateClear(lastAttempt, reviewStale = false) {
  if (reviewStale) return false;
  const review = lastAttempt?.review;
  const blocking = extractReviewBlockingIssues(review, {
    routing: lastAttempt?.routing ?? null,
    status: lastAttempt?.status ?? null,
  });
  return Boolean(review && toNonNegNumber(review.openBlockingIssues) === 0 && blocking.all.length === 0 && review.verdict === 'pass');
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

function resolveVersionAlignment({ options, lastAttempt, activeCommit, activeHash, hasExplicitTarget }) {
  const rtmReleaseMismatch = isVersionMismatched(
    options.rtm,
    options.releaseVerification?.candidateCommit,
    options.releaseVerification?.sourceHash,
  );
  const rtmVersionMismatch = isVersionMismatched(options.rtm, activeCommit, activeHash);
  const releaseVersionMismatch = isVersionMismatched(options.releaseVerification, activeCommit, activeHash) || rtmReleaseMismatch;
  const missingTargetAttempt = hasExplicitTarget && !lastAttempt;
  return {
    versionAligned: !rtmVersionMismatch && !rtmReleaseMismatch && !missingTargetAttempt,
    releaseVersionMismatch,
  };
}

function resolveIntegrationInputs(options) {
  const attemptList = asArray(options.attempts);
  const targetCommit = nonEmptyString(options.candidateCommit);
  const targetHash = nonEmptyString(options.sourceHash);
  const hasExplicitTarget = Boolean(targetCommit || targetHash);
  const candidateEvidence = collectLatestCandidateCases(attemptList, {
    candidateCommit: targetCommit,
    sourceHash: targetHash,
  });
  const lastAttempt = candidateEvidence.attempt;
  const activeCommit = candidateEvidence.activeCommit ?? null;
  const activeHash = candidateEvidence.activeHash ?? null;
  const matrixGaps = collectMandatoryMatrixGaps({
    rtm: options.rtm ?? null,
    testPlan: options.testPlan ?? null,
    candidateEvidence,
    lastAttempt,
  });
  const versionState = resolveVersionAlignment({ options, lastAttempt, activeCommit, activeHash, hasExplicitTarget });
  const latency = lastAttempt && !candidateEvidence.httpStale
    ? (options.apiLatencyStats ?? computeLatencyStats(lastAttempt.http?.cases ?? []))
    : computeLatencyStats([]);
  return {
    attemptList,
    candidateEvidence,
    lastAttempt,
    activeCommit,
    activeHash,
    latency,
    spec: options.spec ?? null,
    rtm: options.rtm ?? null,
    testPlan: options.testPlan ?? null,
    releaseVerification: options.releaseVerification ?? null,
    missingMatrixItems: matrixGaps.missingMatrixItems,
    failedMatrixItems: matrixGaps.failedMatrixItems,
    matrixComplete: matrixGaps.matrixComplete,
    versionAligned: versionState.versionAligned,
    releaseVersionMismatch: versionState.releaseVersionMismatch,
  };
}

/**
 * Pure deterministic formal Integration Test Report aggregating all 4 test tiers against shift-left Exit Criteria.
 */
export function buildIntegrationTestReport(options = {}) {
  const ctx = resolveIntegrationInputs(options);
  const profile = options.appProfile ? resolveProjectProfile(options.appProfile) : null;
  const layers = [
    buildUnitLayer(ctx.lastAttempt, ctx.candidateEvidence.selfCheckStale),
    buildContractAwareApiLayer(ctx.lastAttempt, ctx.latency, ctx.candidateEvidence.httpStale, profile),
    buildArchetypeE2eLayer(ctx.lastAttempt, ctx.candidateEvidence.browserStale, profile),
    buildZipLayer(ctx.releaseVerification, ctx.releaseVersionMismatch, profile),
  ];
  const noBlockingReview = isReviewGateClear(ctx.lastAttempt, ctx.candidateEvidence.reviewStale);
  const { gateChecks, exitEvaluations } = evaluateStructuredExitCriteria({
    layers,
    noBlockingReview,
    rtm: ctx.rtm,
    testPlan: ctx.testPlan,
    matrixComplete: ctx.matrixComplete,
    versionAligned: ctx.versionAligned,
    profile,
  });
  const { overallPassed, overallStatus } = resolveOverallStatus({
    layers,
    gateChecks,
    noBlockingReview,
    exitEvaluations,
  });
  const environmentMatrix = generatePairwiseMatrix(options.environmentFactors ?? ctx.testPlan?.environmentFactors);
  const verificationLevel = evaluateVerificationLevel({
    profile,
    attempt: ctx.lastAttempt,
    releaseVerification: ctx.releaseVerification,
    projectManifest: options.projectManifest ?? null,
  });

  return {
    candidateCommit: ctx.activeCommit,
    sourceHash: ctx.activeHash,
    layers,
    verificationLevel,
    latencyStats: ctx.latency,
    exitCriteria: gateChecks,
    exitEvaluations,
    missingMatrixItems: ctx.missingMatrixItems,
    failedMatrixItems: ctx.failedMatrixItems,
    matrixComplete: ctx.matrixComplete,
    versionAligned: ctx.versionAligned,
    environmentMatrix,
    overallPassed,
    overallStatus,
    markdown: renderIntegrationReportMarkdown({
      spec: ctx.spec,
      lastAttempt: ctx.lastAttempt,
      activeCommit: ctx.activeCommit,
      attemptsCount: ctx.attemptList.length,
      latency: ctx.latency,
      layers,
      exitEvaluations,
      overallStatus,
      environmentMatrix,
      missingMatrixItems: ctx.missingMatrixItems,
      versionAligned: ctx.versionAligned,
      rtm: ctx.rtm,
      verificationLevel,
    }),
  };
}
