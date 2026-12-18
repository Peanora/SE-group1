import { verifyBehavior } from './behavior-evidence.mjs';
import { asArray } from './shared.mjs';

const VALID_ID_TOKEN_RE = /^(?:REQ-\d+|NFR-\d+|(?:TM|TC)-[A-Z0-9-]+)$/iu;
const REQ_ID_RE = /^REQ-\d+$/iu;
const NFR_ID_RE = /^NFR-\d+$/iu;
const MATRIX_ID_RE = /^(?:TM|TC)-[A-Z0-9-]+$/iu;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function extractLeadingPrefixTokens(source, tokenPattern) {
  const found = [];
  let rest = String(source ?? '').trimStart();
  for (;;) {
    const bracketed = /^\[([^\]]+)\]/u.exec(rest);
    if (bracketed) {
      const rawTokens = bracketed[1].split(/[,，、/\s]+/u).map(t => t.trim()).filter(Boolean);
      if (!rawTokens.length || !rawTokens.every(token => VALID_ID_TOKEN_RE.test(token))) break;
      for (const token of rawTokens) {
        if (tokenPattern.test(token)) found.push(token.toUpperCase());
      }
      rest = rest.slice(bracketed[0].length).replace(/^[\s:：\-–—/]+/u, '');
      continue;
    }
    const leading = /^((?:REQ-\d+|NFR-\d+|(?:TM|TC)-[A-Z0-9-]+))(?=$|[\s:：\-–—/[\],，、])/iu.exec(rest);
    if (!leading) break;
    const token = leading[1].toUpperCase();
    if (tokenPattern.test(token)) found.push(token);
    rest = rest.slice(leading[0].length).replace(/^[\s:：\-–—/,，、]+/u, '');
  }
  return found;
}

function extractBracketedTokens(text, tokenPattern) {
  const source = String(text ?? '');
  const found = extractLeadingPrefixTokens(source, tokenPattern);
  for (const match of source.matchAll(/\[([^\]]+)\]/gu)) {
    const rawTokens = match[1].split(/[,，、/\s]+/u).map(t => t.trim()).filter(Boolean);
    if (!rawTokens.length || !rawTokens.every(token => VALID_ID_TOKEN_RE.test(token))) continue;
    for (const token of rawTokens) {
      if (tokenPattern.test(token)) found.push(token.toUpperCase());
    }
  }
  return [...new Set(found)];
}

export function extractReqIdsFromTestName(name) {
  return extractBracketedTokens(name, REQ_ID_RE);
}

export function extractMatrixIdsFromTestName(name) {
  return extractBracketedTokens(name, MATRIX_ID_RE);
}

export function extractNfrIdsFromTestName(name) {
  return extractBracketedTokens(name, NFR_ID_RE);
}

function normalizeStructuredIds(values, tokenPattern) {
  return asArray(values)
    .map(v => String(v ?? '').trim().toUpperCase())
    .filter(token => tokenPattern.test(token));
}

export function extractCaseIds(testCase) {
  const primaryName = String(testCase?.name ?? testCase?.title ?? '');
  const secondaryTitle = testCase?.title && testCase.title !== testCase.name ? String(testCase.title) : '';
  const combinedText = secondaryTitle ? `${primaryName} ${secondaryTitle}` : primaryName;
  const reqIds = [...new Set([
    ...extractReqIdsFromTestName(combinedText),
    ...normalizeStructuredIds(testCase?.reqIds, REQ_ID_RE),
  ])];
  const matrixIds = [...new Set([
    ...extractMatrixIdsFromTestName(combinedText),
    ...normalizeStructuredIds(testCase?.matrixIds ?? testCase?.tmIds, MATRIX_ID_RE),
  ])];
  const nfrIds = [...new Set([
    ...extractNfrIdsFromTestName(combinedText),
    ...normalizeStructuredIds(testCase?.nfrIds, NFR_ID_RE),
  ])];
  return { reqIds, matrixIds, nfrIds };
}

export function isCaseSkipped(testCase) {
  if (testCase?.skipped === true || testCase?.skip === true || testCase?.todo === true || testCase?.notRun === true) {
    return true;
  }
  const status = String(testCase?.status ?? '').trim().toLowerCase();
  return status === 'skipped' || status === 'skip' || status === 'todo' || status === 'not_run';
}

export function isCasePassing(testCase) {
  if (!testCase || isCaseSkipped(testCase) || testCase.error) return false;
  const status = String(testCase?.status ?? '').trim().toLowerCase();
  if (testCase.ok === false || testCase.passed === false || ['failed', 'fail', 'timedout', 'interrupted'].includes(status)) return false;
  return testCase.ok === true || testCase.passed === true || status === 'passed' || status === 'pass';
}

export function hasZeroRecordedHttpRequests(testCase) {
  if (testCase?.recordedRequests === 0) return true;
  return Array.isArray(testCase?.requestLog) && testCase.requestLog.length === 0 && testCase.recordedRequests == null;
}

const READINESS_PATH_RE = /^\/(?:api\/)?(?:healthz?|readyz?|livez?)\/?$/iu;
const READINESS_NAME_RE = /服务端健康检查|健康检查|\bhealthcheck\b|\bhealthz\b/iu;

export function isReadinessProbeCase(testCase) {
  if (!testCase || typeof testCase !== 'object') return false;
  if (
    testCase.evidencePurpose === 'readiness'
    || testCase.evidencePurpose === 'smoke_probe'
    || testCase.evidencePurpose === 'manifest_check'
    || testCase.isReadinessProbe === true
    || testCase.isSmokeProbe === true
  ) return true;
  const reqs = Array.isArray(testCase.requestLog) ? testCase.requestLog : [];
  if (reqs.length > 0 && reqs.every(r => READINESS_PATH_RE.test(String(r?.path || '').trim()))) {
    return true;
  }
  const name = String(testCase.name ?? testCase.title ?? '');
  return READINESS_NAME_RE.test(name) && reqs.every(r => READINESS_PATH_RE.test(String(r?.path || '').trim()));
}

function attemptMatchesCandidate(attempt, targetCommit, targetHash) {
  const commit = nonEmptyString(attempt?.candidateCommit);
  const hash = nonEmptyString(attempt?.sourceHash);
  if (targetCommit && commit !== targetCommit) return false;
  if (targetHash && !targetCommit && hash !== targetHash) return false;
  if (targetHash && targetCommit && hash && hash !== targetHash) return false;
  return true;
}

export function isVersionMismatched(entity, expectedCommit, expectedHash) {
  if (!entity || typeof entity !== 'object') return false;
  const targetCommit = nonEmptyString(expectedCommit);
  const targetHash = nonEmptyString(expectedHash);
  const entityCommit = nonEmptyString(entity.candidateCommit);
  const entityHash = nonEmptyString(entity.sourceHash);
  if (targetCommit && entityCommit && entityCommit !== targetCommit) return true;
  if (targetHash && entityHash && entityHash !== targetHash) return true;
  return false;
}

export function selectLatestCandidateAttempt(attempts, { candidateCommit = null, sourceHash = null } = {}) {
  const list = asArray(attempts).filter(item => item && typeof item === 'object');
  if (!list.length) return null;
  const targetCommit = nonEmptyString(candidateCommit);
  const targetHash = nonEmptyString(sourceHash);
  if (!targetCommit && !targetHash) return list.at(-1);
  const matching = list.filter(item => attemptMatchesCandidate(item, targetCommit, targetHash));
  return matching.at(-1) ?? null;
}

function partitionSuiteCases(suite, channel, activeCommit, activeHash) {
  if (!suite || suite.skipped) return { valid: [], stale: [], suiteStale: false };
  const suiteStale = isVersionMismatched(suite, activeCommit, activeHash);
  const valid = [];
  const stale = [];
  for (const testCase of asArray(suite.cases)) {
    const tagged = {
      ...testCase,
      _channel: channel,
      _ids: extractCaseIds(testCase),
    };
    if (suiteStale || isVersionMismatched(testCase, activeCommit, activeHash)) {
      stale.push({ ...tagged, _staleCandidate: true });
    } else {
      valid.push(tagged);
    }
  }
  return { valid, stale, suiteStale };
}

export function collectLatestCandidateCases(attempts, options = {}) {
  const attempt = selectLatestCandidateAttempt(attempts, options);
  const targetCommit = nonEmptyString(options.candidateCommit);
  const targetHash = nonEmptyString(options.sourceHash);
  if (!attempt) {
    return {
      attempt: null,
      activeCommit: targetCommit,
      activeHash: targetHash,
      httpCases: [],
      browserCases: [],
      cases: [],
      staleCases: [],
      selfCheckStale: false,
      reviewStale: false,
      httpStale: false,
      browserStale: false,
      httpSkipped: false,
      browserSkipped: false,
    };
  }
  const activeCommit = targetCommit ?? nonEmptyString(attempt.candidateCommit);
  const activeHash = targetHash ?? nonEmptyString(attempt.sourceHash);
  const httpSkipped = Boolean(attempt.http?.skipped);
  const browserSkipped = Boolean(attempt.browser?.skipped);
  const httpPart = partitionSuiteCases(attempt.http, 'http', activeCommit, activeHash);
  const browserPart = partitionSuiteCases(attempt.browser, 'browser', activeCommit, activeHash);
  const contractPart = partitionSuiteCases(attempt.contract, 'contract', activeCommit, activeHash);
  return {
    attempt,
    activeCommit,
    activeHash,
    httpCases: httpPart.valid,
    browserCases: browserPart.valid,
    contractCases: contractPart.valid,
    cases: [...httpPart.valid, ...browserPart.valid, ...contractPart.valid],
    staleCases: [...httpPart.stale, ...browserPart.stale, ...contractPart.stale],
    selfCheckStale: isVersionMismatched(attempt.selfCheck, activeCommit, activeHash),
    reviewStale: isVersionMismatched(attempt.review, activeCommit, activeHash),
    httpStale: httpPart.suiteStale || httpPart.stale.length > 0,
    browserStale: browserPart.suiteStale || browserPart.stale.length > 0,
    contractStale: contractPart.suiteStale || contractPart.stale.length > 0,
    httpSkipped,
    browserSkipped,
  };
}

const FAILED_REVIEW_VERDICTS = new Set([
  'fail',
  'failed',
  'blocked',
  'reject',
  'rejected',
  'rework',
  'changes_requested',
]);
const FAILED_REVIEW_ROUTINGS = new Set([
  'rework_code',
  'reverify_same_candidate',
  'stalled',
]);
const NON_BLOCKING_LEVELS = new Set([
  'detail',
  'minor',
  'advisory',
  'info',
  'warning',
  'low',
  'non_blocking',
  'non-blocking',
  'suggestion',
  'note',
]);
const BLOCKING_LEVELS = new Set(['blocking', 'major', 'critical', 'high', 'error']);

function issueDedupKey(item) {
  return [
    String(item?.bugId || '').trim(),
    String(item?.key || '').trim(),
    String(item?.category || '').trim(),
    String(item?.target || '').trim(),
    String(item?.title || '').trim(),
  ].join('|');
}

function issueAdvisoryIdentity(item) {
  return [
    String(item?.bugId || '').trim(),
    String(item?.key || '').trim(),
    String(item?.target || '').trim(),
    String(item?.title || '').trim(),
  ].join('|');
}

function isDocumentationCategory(rawCategory) {
  const cat = String(rawCategory || '').trim().toLowerCase();
  return cat === 'documentation_evidence' || cat === 'documentation' || cat === 'doc_evidence';
}

function isFailedReviewContext(review, context = {}) {
  const verdict = String(review?.verdict || '').trim().toLowerCase();
  const routing = String(review?.routing || context?.routing || '').trim().toLowerCase();
  const openBlocking = Number(review?.openBlockingIssues);
  return FAILED_REVIEW_VERDICTS.has(verdict)
    || FAILED_REVIEW_ROUTINGS.has(routing)
    || (Number.isFinite(openBlocking) && openBlocking > 0);
}

function resolveDefaultIssueCategory(defaultCategory, review, context) {
  if (defaultCategory) return defaultCategory;
  const routing = String(review?.routing || context?.routing || '').trim().toLowerCase();
  return routing === 'reverify_same_candidate' ? 'verification_gap' : 'code_defect';
}

function isExplicitlyNonBlocking(item, explicitSeverity, level, advisoryKeySet) {
  if (item.blocking === false || level === 'detail') return true;
  if (explicitSeverity) return explicitSeverity !== 'blocking';
  if (level && NON_BLOCKING_LEVELS.has(level)) return true;
  return advisoryKeySet.has(issueDedupKey(item)) || advisoryKeySet.has(issueAdvisoryIdentity(item));
}

function isBlockingCandidate(item, { explicitSeverity, defaultCategory, level, rawCategory, failedReview }) {
  return Boolean(
    explicitSeverity === 'blocking'
    || defaultCategory
    || item.blocking === true
    || BLOCKING_LEVELS.has(level)
    || rawCategory.toLowerCase() === 'verification_gap'
    || failedReview,
  );
}

function normalizeBlockingIssue(item, defaultCategory, reviewCtx) {
  if (!item || typeof item !== 'object') return null;
  const rawCategory = String(item.category || '').trim();
  if (isDocumentationCategory(rawCategory)) return null;

  const explicitSeverity = String(item.severity || '').trim().toLowerCase();
  const level = String(item.level || '').trim().toLowerCase();
  if (isExplicitlyNonBlocking(item, explicitSeverity, level, reviewCtx.advisoryKeySet)) {
    return null;
  }

  const category = rawCategory || resolveDefaultIssueCategory(defaultCategory, reviewCtx.review, reviewCtx.context);
  if (isDocumentationCategory(category)) return null;
  if (!isBlockingCandidate(item, { explicitSeverity, defaultCategory, level, rawCategory, failedReview: reviewCtx.failedReview })) {
    return null;
  }
  return { ...item, category, severity: 'blocking' };
}

function collectSeatFallbackIssues(review, reviewCtx) {
  const seatIssues = [];
  for (const seat of asArray(review?.seats)) {
    if (!seat || typeof seat !== 'object') continue;
    const seatFailed = FAILED_REVIEW_VERDICTS.has(String(seat.verdict || '').trim().toLowerCase())
      || Number(seat.blockingCount) > 0;
    const seatCtx = { ...reviewCtx, failedReview: reviewCtx.failedReview || seatFailed };
    for (const issue of asArray(seat.issues)) {
      const normalized = normalizeBlockingIssue(issue, null, seatCtx);
      if (normalized) seatIssues.push(normalized);
    }
  }
  return seatIssues;
}

export function extractReviewBlockingIssues(review, context = {}) {
  if (!review || typeof review !== 'object') {
    return { all: [], codeDefects: [], verificationGaps: [] };
  }
  const advisoryKeySet = new Set();
  for (const item of asArray(review.advisories)) {
    if (!item || typeof item !== 'object') continue;
    advisoryKeySet.add(issueDedupKey(item));
    advisoryKeySet.add(issueAdvisoryIdentity(item));
  }
  const reviewCtx = {
    review,
    context,
    advisoryKeySet,
    failedReview: isFailedReviewContext(review, context),
  };
  const topCandidates = [
    ...asArray(review.blockingCodeDefects).map(item => normalizeBlockingIssue(item, 'code_defect', reviewCtx)),
    ...asArray(review.blockingVerificationGaps).map(item => normalizeBlockingIssue(item, 'verification_gap', reviewCtx)),
    ...asArray(review.issues).map(item => normalizeBlockingIssue(item, null, reviewCtx)),
  ].filter(Boolean);
  const hasTopLevelLists = asArray(review.blockingCodeDefects).length > 0
    || asArray(review.blockingVerificationGaps).length > 0
    || asArray(review.issues).length > 0;
  const candidates = topCandidates.length > 0 || hasTopLevelLists
    ? topCandidates
    : collectSeatFallbackIssues(review, reviewCtx);

  const seen = new Set();
  const all = [];
  for (const item of candidates) {
    const key = issueDedupKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(item);
  }
  return {
    all,
    codeDefects: all.filter(item => item.category !== 'verification_gap'),
    verificationGaps: all.filter(item => item.category === 'verification_gap'),
  };
}

export function normalizeExpectedChannel(viewport) {
  const value = String(viewport ?? '').trim().toLowerCase();
  if (!value) return 'any';
  if (value === 'api' || value === 'http') return 'http';
  return 'browser';
}

export function matchesExpectedChannel(testCase, expectedChannel) {
  if (expectedChannel === 'any') return testCase._channel === 'http' || testCase._channel === 'browser';
  if (expectedChannel === 'http') return testCase._channel === 'http';
  if (expectedChannel === 'browser') {
    return testCase._channel === 'browser' && (!testCase.project || String(testCase.project).toLowerCase() === 'desktop');
  }
  return false;
}

function classifyMatchedCases(matchedCases) {
  const passedCases = [];
  const failedCases = [];
  const skippedCases = [];
  const emptyHttpCases = [];
  const readinessOnlyCases = [];
  for (const testCase of matchedCases) {
    if (isCaseSkipped(testCase)) {
      skippedCases.push(testCase);
    } else if (!isCasePassing(testCase)) {
      failedCases.push(testCase);
    } else if (isReadinessProbeCase(testCase)) {
      readinessOnlyCases.push(testCase);
    } else if (testCase._channel === 'http' && hasZeroRecordedHttpRequests(testCase)) {
      emptyHttpCases.push(testCase);
    } else {
      passedCases.push(testCase);
    }
  }
  return { passedCases, failedCases, skippedCases, emptyHttpCases, readinessOnlyCases };
}

function resolveMatrixRowVerdict({ counts, expectedChannel, httpSkipped, browserSkipped, wrongChannelCount, staleVersionCount }) {
  if (counts.failedCases.length > 0) return { status: 'failed', reason: '关联矩阵用例执行失败' };
  if (counts.skippedCases.length > 0) return { status: 'untested', reason: '关联矩阵用例存在跳过/未执行' };
  if (counts.passedCases.length > 0) return { status: 'verified', reason: '' };
  if (counts.readinessOnlyCases?.length > 0) return { status: 'untested', reason: '仅有服务健康/就绪探活，缺少真实业务接口执行证据' };
  if (counts.emptyHttpCases.length > 0) return { status: 'untested', reason: '关联接口用例无真实 HTTP 请求记录' };
  if (staleVersionCount > 0) return { status: 'untested', reason: '关联矩阵用例来自旧候选版本，缺少当前版本实测证据' };
  if (expectedChannel === 'browser' && browserSkipped) return { status: 'untested', reason: '桌面浏览器套件已跳过' };
  if (expectedChannel === 'http' && httpSkipped) return { status: 'untested', reason: '接口测试套件已跳过' };
  if (wrongChannelCount > 0) {
    return {
      status: 'untested',
      reason: expectedChannel === 'browser' ? '仅有接口用例，缺少桌面浏览器执行证据' : '仅有浏览器用例，缺少接口执行证据',
    };
  }
  return { status: 'untested', reason: '缺少对应执行证据' };
}

function selectMatrixRowCases(rowIdUpper, reqIdUpper, expectedChannel, matrixRowCount, cases) {
  const directAll = cases.filter(c => c._ids.matrixIds.includes(rowIdUpper));
  if (directAll.length > 0) {
    const channelCases = directAll.filter(c => matchesExpectedChannel(c, expectedChannel));
    return { matched: channelCases, wrongChannelCount: directAll.length - channelCases.length };
  }
  if (matrixRowCount !== 1) return { matched: [], wrongChannelCount: 0 };
  const legacyAll = cases.filter(c => c._ids.matrixIds.length === 0 && c._ids.reqIds.includes(reqIdUpper));
  const legacyChannel = legacyAll.filter(c => matchesExpectedChannel(c, expectedChannel));
  return { matched: legacyChannel, wrongChannelCount: legacyAll.length - legacyChannel.length };
}

export function formatMatrixItemBrief(item) {
  const meta = [item.inputType, item.viewport || item.expectedChannel].filter(Boolean).join('/');
  const metaPart = meta ? ` [${meta}]` : '';
  const scenarioPart = item.scenario ? ` ${item.scenario}` : '';
  return `${item.id}${metaPart}${scenarioPart}`.trim();
}

function resolveNormalizedViewport(viewport, expectedChannel) {
  if (viewport) return viewport;
  if (expectedChannel === 'browser') return 'desktop';
  return expectedChannel === 'http' ? 'api' : '';
}

function evaluateSingleMatrixRow(row, { reqId, reqIdUpper, matrixRowCount, cases, staleCases, httpSkipped, browserSkipped }) {
  const rawId = String(row?.id || '').trim();
  const idUpper = rawId.toUpperCase();
  const inputType = String(row?.inputType || '').trim().toLowerCase();
  const viewport = String(row?.viewport || '').trim().toLowerCase();
  const expectedChannel = normalizeExpectedChannel(viewport);
  const { matched, wrongChannelCount } = selectMatrixRowCases(idUpper, reqIdUpper, expectedChannel, matrixRowCount, cases);
  const staleMatched = selectMatrixRowCases(idUpper, reqIdUpper, expectedChannel, matrixRowCount, staleCases);
  const counts = classifyMatchedCases(matched);
  const verdict = resolveMatrixRowVerdict({
    counts,
    expectedChannel,
    httpSkipped,
    browserSkipped,
    wrongChannelCount,
    staleVersionCount: staleMatched.matched.length,
  });
  const { status, reason } = verifyBehavior(verdict, row, expectedChannel, counts.passedCases);
  return {
    id: rawId || idUpper,
    reqId,
    dimension: String(row?.dimension || '').trim(),
    scenario: String(row?.scenario || '').trim(),
    inputType,
    viewport: resolveNormalizedViewport(viewport, expectedChannel),
    expectedChannel,
    status,
    reason,
    matchedCases: matched.map(c => String(c?.name ?? c?.title ?? '')).filter(Boolean),
    passedCount: counts.passedCases.length,
    failedCount: counts.failedCases.length,
    skippedCount: counts.skippedCases.length,
  };
}

// Older plans sometimes contain only a requirement-to-channel link. The same
// legacy REQ tag can identify one HTTP and one browser check, never two scenarios
// on the same channel. An unscoped link cannot disambiguate either channel.
function countCompetingRows(row, rows) {
  const channel = normalizeExpectedChannel(row.viewport);
  if (channel === 'any' || row.scenario || row.inputType || row.dimension || row.expectedResult) return rows.length;
  return rows.filter(other => ['any', channel].includes(normalizeExpectedChannel(other.viewport))).length;
}

export function evaluateRequirementMatrixRows(reqId, matrixRows, candidateEvidence) {
  const reqIdUpper = String(reqId || '').trim().toUpperCase();
  const rows = asArray(matrixRows);
  const evalCtx = {
    reqId,
    reqIdUpper,
    cases: asArray(candidateEvidence?.cases),
    staleCases: asArray(candidateEvidence?.staleCases),
    httpSkipped: Boolean(candidateEvidence?.httpSkipped),
    browserSkipped: Boolean(candidateEvidence?.browserSkipped),
  };
  const results = rows.map(row => evaluateSingleMatrixRow(row, {
    ...evalCtx,
    matrixRowCount: countCompetingRows(row, rows),
  }));
  return summarizeMatrixResults(results);
}

export function summarizeMatrixResults(results) {
  const verifiedMatrixIds = results.filter(r => r.status === 'verified').map(r => r.id);
  const missingMatrixItems = results.filter(r => r.status === 'untested');
  const failedMatrixItems = results.filter(r => r.status === 'failed');
  return {
    results,
    verifiedMatrixIds,
    missingMatrixIds: missingMatrixItems.map(r => r.id),
    failedMatrixIds: failedMatrixItems.map(r => r.id),
    missingMatrixItems,
    failedMatrixItems,
  };
}
