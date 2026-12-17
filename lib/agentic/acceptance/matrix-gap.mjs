import { appendNfrRowsToRtm } from '../design-review.mjs';
import {
  collectLatestCandidateCases,
  evaluateRequirementMatrixRows,
  formatMatrixItemBrief,
} from '../reports/matrix-verification.mjs';
import { issueSuite } from '../review/decision.mjs';
import { buildReviewReportMarkdown } from './review.mjs';

const NON_REMEDIABLE_NFR_DETAILS = new Set([
  '仅执行了桌面视口，其他尺寸尚未验证',
  '接口耗时无法证明渲染或并发指标',
  '事务一致性需独立的回滚或原子性证据',
  '未提供可按接口请求验证的 P95 阈值',
]);

function normId(value) {
  return String(value ?? '').trim().toUpperCase();
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isRunnableChannel(expectedChannel, { runBrowser, httpSkipped, browserSkipped }) {
  if (expectedChannel === 'browser' && (!runBrowser || browserSkipped)) return false;
  if (expectedChannel === 'http' && httpSkipped) return false;
  return true;
}

function extractNfrDetail(nfrRow) {
  const summary = String(nfrRow?.executionSummary || '').trim();
  const sep = summary.lastIndexOf(' · ');
  return sep >= 0 ? summary.slice(sep + 3).trim() : summary;
}

function buildRowMetaMap(testMatrix) {
  const map = new Map();
  for (const row of testMatrix) {
    const key = normId(row?.id);
    if (key && !map.has(key)) map.set(key, row);
  }
  return map;
}

function appendMissingNfrRowItems({ nfrRow, linkedRows, rowMetaMap, candidateEvidence, runFlags, items }) {
  const detail = extractNfrDetail(nfrRow);
  if (NON_REMEDIABLE_NFR_DETAILS.has(detail)) return;
  const unmet = nfrRow.matrixResults?.filter(r => r.status === 'untested');
  const evaluated = unmet?.length ? { results: unmet }
    : evaluateRequirementMatrixRows(nfrRow.reqId, linkedRows, candidateEvidence);
  for (const res of evaluated.results) {
    if (!isRunnableChannel(res.expectedChannel, runFlags)) continue;
    const sourceRow = rowMetaMap.get(normId(res.id));
    const reason = res.status === 'untested' && res.reason ? res.reason : (detail || 'NFR 必测矩阵项未验证');
    items.push({
      ...res,
      status: 'untested',
      reason,
      expectedResult: String(sourceRow?.expectedResult ?? '').trim(),
    });
  }
}

function collectNfrMatrixGaps({ spec, prd, testPlan, testMatrix, browserTestCode, rowMetaMap, candidateEvidence, candidateCommit, sourceHash, runFlags }) {
  const handledIds = new Set();
  const items = [];
  const sanitizedAttempt = {
    candidateCommit: candidateEvidence.activeCommit ?? nonEmptyString(candidateCommit),
    sourceHash: candidateEvidence.activeHash ?? nonEmptyString(sourceHash),
    http: { skipped: candidateEvidence.httpSkipped, cases: candidateEvidence.httpCases },
    browser: { skipped: candidateEvidence.browserSkipped, cases: candidateEvidence.browserCases, scriptHash: candidateEvidence.attempt?.browser?.scriptHash },
  };
  const withNfr = appendNfrRowsToRtm({ rows: [] }, {
    spec,
    prd,
    testPlan,
    attempts: [sanitizedAttempt], browserTestCode,
    candidateCommit: sanitizedAttempt.candidateCommit,
    sourceHash: sanitizedAttempt.sourceHash,
  });
  for (const nfrRow of withNfr?.nfrRows ?? []) {
    const nfrReqNorm = normId(nfrRow.reqId);
    const linkedRows = testMatrix.filter(row => normId(row.reqId || row.requirementId) === nfrReqNorm);
    for (const row of linkedRows) handledIds.add(normId(row.id));
    if (nfrRow.status === 'untested' && linkedRows.length) {
      appendMissingNfrRowItems({ nfrRow, linkedRows, rowMetaMap, candidateEvidence, runFlags, items });
    }
  }
  return { handledIds, items };
}

function groupRemainingRowsByReq(testMatrix, handledIds) {
  const byReq = new Map();
  for (const row of testMatrix) {
    const rowIdNorm = normId(row?.id);
    if (!rowIdNorm || handledIds.has(rowIdNorm)) continue;
    const displayReqId = String(row.reqId || row.requirementId || 'UNLINKED').trim() || 'UNLINKED';
    const reqNorm = normId(displayReqId);
    if (!byReq.has(reqNorm)) byReq.set(reqNorm, { displayReqId, rows: [] });
    byReq.get(reqNorm).rows.push(row);
  }
  return byReq;
}

function collectRemainingMatrixGaps({ testMatrix, handledIds, rowMetaMap, candidateEvidence, runFlags }) {
  const items = [];
  const byReq = groupRemainingRowsByReq(testMatrix, handledIds);
  for (const { displayReqId, rows } of byReq.values()) {
    const evaluated = evaluateRequirementMatrixRows(displayReqId, rows, candidateEvidence);
    for (const item of evaluated.missingMatrixItems) {
      if (!isRunnableChannel(item.expectedChannel, runFlags)) continue;
      const sourceRow = rowMetaMap.get(normId(item.id));
      items.push({
        ...item,
        expectedResult: String(sourceRow?.expectedResult ?? '').trim(),
      });
    }
  }
  return items;
}

function dedupeMissingItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = normId(item?.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function buildMatrixGapDetail(item, targetSuite) {
  const suiteLabel = targetSuite === 'browser' ? 'browser.test.mjs（桌面浏览器 E2E）' : 'http.test.mjs（HTTP 接口测试）';
  const metaParts = [
    item.reqId ? `关联需求：${item.reqId}` : '',
    item.inputType ? `输入类型：${item.inputType}` : '',
    item.viewport ? `执行视口：${item.viewport}` : '',
    item.scenario ? `场景：${item.scenario}` : '',
    item.expectedResult ? `预期结果：${item.expectedResult}` : '',
  ].filter(Boolean);
  const metaText = metaParts.length ? `（${metaParts.join('；')}）` : '';
  return `必测矩阵项 [${item.id}]${metaText} 缺少当前候选的真实执行证据，原判据：${item.reason}。请在 ${suiteLabel} 中补充真实可执行用例并标注 [${item.id}]，覆盖真实断言与请求/交互，保留已有通过用例且禁止仅向无关用例代填标签。`;
}

export function buildMatrixGapIssue(item, attempt, nextIndex) {
  const targetSuite = item.expectedChannel === 'browser' ? 'browser' : 'http';
  const target = targetSuite === 'browser' ? 'browser.test.mjs' : 'http.test.mjs';
  const idUpper = normId(item.id);
  const reqNote = item.reqId ? ` (${item.reqId})` : '';
  const scenarioNote = item.scenario ? `：${item.scenario}` : '';
  return {
    bugId: `BUG-R${attempt}-${String(nextIndex).padStart(2, '0')}`,
    seatId: 'platform_guard',
    category: 'verification_gap',
    severity: 'blocking',
    sev: 'Sev1',
    key: `mandatory_matrix_gap_${targetSuite}_${idUpper}`,
    title: `缺失必测矩阵项 [${item.id}]${reqNote}${scenarioNote}`,
    detail: buildMatrixGapDetail(item, targetSuite),
    target,
    symptom: `${formatMatrixItemBrief(item)}：${item.reason}`,
    fault: targetSuite === 'browser'
      ? 'browser.test.mjs 缺少必测矩阵项实测证据'
      : 'http.test.mjs 缺少必测矩阵项实测证据',
    rootCause: item.reason,
    matrixGap: {
      id: item.id,
      reqId: item.reqId || '',
      dimension: item.dimension || '',
      scenario: item.scenario || '',
      inputType: item.inputType || '',
      viewport: item.viewport || '',
      expectedChannel: item.expectedChannel,
      targetSuite,
      reason: item.reason,
      expectedResult: item.expectedResult || '',
    },
  };
}

function extractDeclaredMatrix(testPlan) {
  if (!Array.isArray(testPlan?.testMatrix)) return [];
  return testPlan.testMatrix.filter(row => row && typeof row === 'object' && String(row.id || '').trim());
}

function browserExecution(suite, scriptHash) {
  return suite ? { ...suite, scriptHash: suite.scriptHash ?? scriptHash } : null;
}

export function evaluateAcceptanceMatrixGaps(options = {}) {
  const {
    testPlan = null,
    spec = null,
    prd = null,
    candidateCommit = null,
    sourceHash = null,
    execution = null,
    runBrowser = true,
    attempt = 1,
  } = options;
  const testMatrix = extractDeclaredMatrix(testPlan);
  if (!testMatrix.length) {
    return { missingMatrixItems: [], issues: [] };
  }
  const currentAttempt = {
    candidateCommit: nonEmptyString(candidateCommit),
    sourceHash: nonEmptyString(sourceHash),
    http: execution?.http ?? null,
    browser: browserExecution(execution?.browserSuite, options.browserHash),
  };
  const candidateEvidence = collectLatestCandidateCases([currentAttempt], {
    candidateCommit: currentAttempt.candidateCommit,
    sourceHash: currentAttempt.sourceHash,
  });
  const runFlags = {
    runBrowser: Boolean(runBrowser),
    httpSkipped: candidateEvidence.httpSkipped,
    browserSkipped: candidateEvidence.browserSkipped,
  };
  const rowMetaMap = buildRowMetaMap(testMatrix);
  const nfrResult = collectNfrMatrixGaps({
    browserTestCode: options.browserTestCode,
    spec,
    prd,
    testPlan,
    testMatrix,
    rowMetaMap,
    candidateEvidence,
    candidateCommit,
    sourceHash,
    runFlags,
  });
  const remainingItems = collectRemainingMatrixGaps({
    testMatrix,
    handledIds: nfrResult.handledIds,
    rowMetaMap,
    candidateEvidence,
    runFlags,
  });
  const missingMatrixItems = dedupeMissingItems([...nfrResult.items, ...remainingItems]);
  const issues = missingMatrixItems.map((item, idx) => buildMatrixGapIssue(item, attempt, idx + 1));
  return { missingMatrixItems, issues };
}

function resolveNfrRemediationOwner(status, detail) {
  if (status === 'failed') return 'fix_application';
  if (NON_REMEDIABLE_NFR_DETAILS.has(detail)) return 'clarify_requirement';
  if (/仅接口测试无法替代桌面浏览器验证|测试矩阵中缺少此项/u.test(detail)) return 'revise_test_plan';
  if (/旧候选版本|脚本/u.test(detail)) return 'reverify_stale';
  return 'add_test';
}

function resolveRowRemediationOwner(status, reason) {
  if (status === 'failed') return 'fix_application';
  if (/旧候选版本/u.test(reason)) return 'reverify_stale';
  // Here a row with a declared channel exists. An execution tagged with the
  // right ID on the wrong channel calls for the missing check on that row.
  return 'add_test';
}

/**
 * Classify every unmet matrix or NFR gap to its exact remediation owner
 * (`revise_test_plan`, `add_test`, `reverify_stale`, `clarify_requirement`,
 * or `fix_application`) so plan/channel gaps are never misrouted to coder.
 */
function appendNfrRemediationItems(nfrRows, testMatrix, handled, items) {
  for (const nfrRow of nfrRows) {
    const reqNorm = normId(nfrRow.reqId);
    testMatrix.filter(r => normId(r.reqId || r.requirementId) === reqNorm).forEach(r => handled.add(normId(r.id)));
    if (nfrRow.status === 'verified') continue;
    const detail = extractNfrDetail(nfrRow);
    const declaredBrowser = testMatrix.some(r => normId(r.reqId || r.requirementId) === reqNorm && r.viewport === 'desktop');
    const suggested = resolveNfrRemediationOwner(nfrRow.status, detail);
    const remediation = declaredBrowser && suggested === 'revise_test_plan' ? 'add_test' : suggested;
    items.push({ id: nfrRow.reqId, status: nfrRow.status, remediation, reason: detail });
  }
}

export function classifyMatrixGapRemediation(options = {}) {
  const testMatrix = extractDeclaredMatrix(options.testPlan);
  const currentAttempt = {
    candidateCommit: nonEmptyString(options.candidateCommit),
    sourceHash: nonEmptyString(options.sourceHash),
    http: options.execution?.http ?? null,
    browser: browserExecution(options.execution?.browserSuite, options.browserHash),
  };
  const candidateEvidence = collectLatestCandidateCases([currentAttempt], currentAttempt);
  const withNfr = appendNfrRowsToRtm({ rows: [] }, {
    spec: options.spec, prd: options.prd ?? null, testPlan: options.testPlan,
    attempts: [currentAttempt], browserTestCode: options.browserTestCode || '',
    candidateCommit: currentAttempt.candidateCommit, sourceHash: currentAttempt.sourceHash,
  });
  const handled = new Set();
  const items = [];
  appendNfrRemediationItems(withNfr?.nfrRows ?? [], testMatrix, handled, items);
  for (const row of testMatrix) {
    if (handled.has(normId(row.id))) continue;
    const res = evaluateRequirementMatrixRows(row.reqId || row.requirementId || '', [row], candidateEvidence).results[0];
    if (!res || res.status === 'verified') continue;
    items.push({ id: res.id, reqId: res.reqId, status: res.status, remediation: resolveRowRemediationOwner(res.status, res.reason), reason: res.reason });
  }
  return items;
}

function annotateRemediation(missingMatrixItems, context) {
  const remedies = classifyMatrixGapRemediation(context);
  for (const item of missingMatrixItems) {
    const match = remedies.find(r => normId(r.id) === normId(item.id) || normId(r.id) === normId(item.reqId));
    item.remediation = match?.remediation ?? 'add_test';
  }
  return missingMatrixItems.some(item => item.remediation === 'revise_test_plan');
}

function collectGapFindings(review, gapIssues) {
  const blockingCodeDefects = review.blockingCodeDefects ?? [];
  const blockingVerificationGaps = [...(review.blockingVerificationGaps ?? []), ...gapIssues];
  return {
    issues: [...(review.issues ?? []), ...gapIssues],
    blockingCodeDefects, blockingVerificationGaps,
    openBlockingIssues: blockingCodeDefects.length + blockingVerificationGaps.length,
  };
}

export function enforceMandatoryMatrixGate({ review, opts, sourceHash, execution, attempt, round, scripts = {} }) {
  if (!review || !review.complete || review.routing !== 'accepted') return review;
  const context = {
    browserTestCode: scripts.browserTestCode, browserHash: scripts.browserHash,
    testPlan: opts.testPlan,
    spec: opts.spec,
    prd: opts.prd ?? null,
    candidateCommit: opts.candidateCommit,
    sourceHash,
    execution,
    runBrowser: opts.runBrowser,
    attempt,
  };
  const { missingMatrixItems } = evaluateAcceptanceMatrixGaps(context);
  if (!missingMatrixItems.length) return review;

  const revisePlan = annotateRemediation(missingMatrixItems, context);
  const baseCount = Array.isArray(review.issues) ? review.issues.length : 0;
  const gapIssues = missingMatrixItems.map((item, idx) => ({
    ...buildMatrixGapIssue(item, attempt, baseCount + idx + 1), remediation: item.remediation,
    ...(item.remediation === 'revise_test_plan' ? { target: 'testPlan.testMatrix', rootCause: item.reason } : {}),
  }));
  const destination = revisePlan ? '返回设计评审补齐取证通道' : '退回同提交补测';
  const gapNote = `平台必测矩阵门禁拦截：当前候选缺少 ${missingMatrixItems.map(item => item.id).join('、')} 的实测执行证据，${destination}。`;
  const nextReview = {
    ...review,
    verdict: 'fail',
    routing: revisePlan ? 'revise_test_plan' : 'reverify_same_candidate',
    summary: review.summary ? `${review.summary} | ${gapNote}` : gapNote,
    ...collectGapFindings(review, gapIssues),
    missingMatrixItems,
  };
  nextReview.reportMarkdown = buildReviewReportMarkdown({
    attempt,
    round,
    candidateCommit: opts.candidateCommit,
    sourceHash,
    executionResult: execution,
    reviewResult: nextReview,
    bugTracker: nextReview.bugTracker ?? opts.bugTracker ?? [],
  });
  opts.tracer?.log('review', 'warn', 'mandatory_matrix_gap', gapNote, JSON.stringify(missingMatrixItems));
  return nextReview;
}

function batchesForGap(parts, gap) {
  const gapId = normId(gap?.id);
  const gapReqId = normId(gap?.reqId);
  const exact = [], fallback = [];
  for (const [idx, { batch }] of parts.entries()) {
    if (batch?.kind !== 'http') continue;
    if (gapId && batch.rows?.some(row => normId(row?.id) === gapId)) exact.push(idx);
    if (gapReqId && batch.ids?.some(id => normId(id) === gapReqId)) fallback.push(idx);
  }
  // A truncated requirement can span several modules. Older drafts may
  // lack row IDs, so use the wider requirement only if no row matched.
  return exact.length ? exact : fallback;
}

export function findMatrixGapHttpBatches(parts, feedback) {
  const httpIssues = (feedback?.issues ?? []).filter(issue => issueSuite(issue) !== 'browser');
  if (!httpIssues.length || !httpIssues.every(issue => issue?.matrixGap)) return null;
  const httpBatchCount = parts.filter(part => part?.batch?.kind === 'http').length;
  if (httpBatchCount <= 1) return null;
  const affected = new Set();
  for (const issue of httpIssues) {
    const matched = batchesForGap(parts, issue.matrixGap);
    if (!matched.length) return null;
    for (const idx of matched) affected.add(idx);
  }
  return affected.size > 0 && affected.size < httpBatchCount ? affected : null;
}
