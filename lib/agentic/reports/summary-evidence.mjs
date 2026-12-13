import { issueSuite } from '../review/decision.mjs';
import {
  buildChronologicalTimeline,
  buildPriorReviewSummary,
  classifyInterruptionReason,
  extractActiveReviewSource,
  isPriorRoundBeforeInterruption,
  resolveCurrentRoundNumber,
  traceLatestTimestamp,
} from './failure-timeline.mjs';
import { asArray, toNonNegNumber } from './shared.mjs';

export const PIPELINE_STAGE_ORDER = Object.freeze([
  'intake',
  'meeting',
  'spec',
  'planning',
  'design_review',
  'coding',
  'api_test',
  'e2e_test',
  'review',
  'release',
]);

const STAGE_SET = new Set(PIPELINE_STAGE_ORDER);

const PHASE_TO_STAGE = Object.freeze({
  intake: 'intake',
  meeting: 'meeting',
  spec: 'spec',
  planning: 'planning',
  design_review: 'design_review',
  coding: 'coding',
  api_test: 'api_test',
  generate_tests: 'api_test',
  execute_tests: 'api_test',
  e2e_test: 'e2e_test',
  playwright_agents: 'e2e_test',
  execute_browser: 'e2e_test',
  review: 'review',
  independent_review: 'review',
  release: 'release',
  sealing: 'release',
  verifying_archive: 'release',
  quality_gate: 'release',
});

const BROWSER_TARGET_RE = /(?:^|[\s/,:(-])(?:browser|e2e|e2e_test|playwright|desktop)(?=$|[\s/.,:)\]-])|\.spec\.[cm]?js\b|e2e-tests-r\d+\.test\.mjs\b|browser\.test\.mjs\b|端到端|浏览器|桌面端|页面交互|前端交互/iu;
const HTTP_TARGET_RE = /(?:^|[\s/,:(-])(?:http|api|api_test)(?=$|[\s/.,:)\]-])|http-tests-r\d+\.test\.mjs\b|http\.test\.mjs\b|接口测试|接口用例|接口验证|服务端接口/iu;

export const APPENDIX_CATALOG = Object.freeze([
  {
    name: 'appendix-requirements-design.md',
    title: '附录 A · 需求基线、架构与前置设计评审',
    summaryLine: '需求基线、架构任务与前置设计评审',
  },
  {
    name: 'appendix-verification-rtm.md',
    title: '附录 B · 需求追踪矩阵（RTM）与四层验收明细',
    summaryLine: '需求追踪矩阵（RTM）与四层自动化验证明细',
  },
  {
    name: 'appendix-review-metrics.md',
    title: '附录 C · 独立代码审查与 PSP 过程度量',
    summaryLine: '独立代码审查、缺陷生命周期与 PSP 过程复盘',
  },
]);

const APPENDIX_NAME_SET = new Set(APPENDIX_CATALOG.map(item => item.name));

function retryNodeFromText(text) {
  const isBrowser = BROWSER_TARGET_RE.test(text);
  const isHttp = HTTP_TARGET_RE.test(text);
  if (isBrowser && !isHttp) return 'e2e_test';
  if (isHttp && !isBrowser) return 'api_test';
  return null;
}

function retryNodeFromTarget(issue) {
  const target = String(issue?.target ?? '').trim().replaceAll('\\', '/');
  return target ? retryNodeFromText(target) : null;
}

function retryNodeFromCopy(issue) {
  const copy = `${issue?.title || ''} ${issue?.detail || ''} ${issue?.symptom || ''}`.trim();
  return copy ? retryNodeFromText(copy) : null;
}

export function resolveVerificationGapRetryNode(issue) {
  const suite = issueSuite(issue ?? {});
  if (suite === 'browser') return 'e2e_test';
  if (suite === 'http') return 'api_test';

  const fromTarget = retryNodeFromTarget(issue);
  if (fromTarget) return fromTarget;

  if (issue?.sourceStage === 'e2e_test' || issue?.sourceStage === 'api_test') {
    return issue.sourceStage;
  }
  return retryNodeFromCopy(issue) || 'api_test';
}

function findErrorMatchingActiveStage(active, rawError) {
  const cleanError = String(rawError || '').trim();
  if (!cleanError) return null;
  const matched = active.find(entry => {
    const sum = String(entry.trace?.summary || '').trim();
    return sum && (sum.includes(cleanError) || cleanError.includes(sum));
  });
  return matched ? matched.id : null;
}

function findReverifyFollowupStage(active) {
  const reviewEntry = active.find(entry => entry.id === 'review');
  const testEntry = active.find(entry => entry.id === 'e2e_test') ?? active.find(entry => entry.id === 'api_test');
  if (reviewEntry?.trace?.reviewSeats?.routing !== 'reverify_same_candidate' || !testEntry) return null;
  const reviewTs = traceLatestTimestamp(reviewEntry.trace);
  const testTs = traceLatestTimestamp(testEntry.trace);
  if (testTs > 0 && reviewTs > 0 && testTs >= reviewTs) return testEntry.id;
  return toNonNegNumber(testEntry.trace?.attempt) >= toNonNegNumber(reviewEntry.trace?.attempt)
    ? testEntry.id
    : null;
}

function compareActiveTraceEntries(a, b) {
  const timeDiff = traceLatestTimestamp(b.trace) - traceLatestTimestamp(a.trace);
  if (timeDiff !== 0) return timeDiff;
  const attemptDiff = toNonNegNumber(b.trace?.attempt) - toNonNegNumber(a.trace?.attempt);
  if (attemptDiff !== 0) return attemptDiff;
  return b.orderIdx - a.orderIdx;
}

function selectActiveTraceStage(nodeTraces, candidateIds, rawError) {
  if (!nodeTraces || typeof nodeTraces !== 'object') return null;
  const activeStatuses = new Set(['failed', 'interrupted', 'stopped', 'running']);
  const active = candidateIds
    .map((id, orderIdx) => ({ id, orderIdx, trace: nodeTraces[id] }))
    .filter(entry => activeStatuses.has(entry.trace?.status));
  if (!active.length) return null;
  if (active.length === 1) return active[0].id;

  const byError = findErrorMatchingActiveStage(active, rawError);
  if (byError) return byError;

  const byReverify = findReverifyFollowupStage(active);
  if (byReverify) return byReverify;

  active.sort(compareActiveTraceEntries);
  return active[0].id;
}

function inferAcceptanceStageFromReview(options) {
  const activeReview = extractActiveReviewSource(options);
  const gaps = activeReview.blocking.verificationGaps;
  if (gaps.length > 0 && activeReview.blocking.codeDefects.length === 0) {
    const nodes = new Set(gaps.map(resolveVerificationGapRetryNode));
    return nodes.size === 1 && nodes.has('e2e_test') ? 'e2e_test' : 'api_test';
  }
  return null;
}

export function resolveInterruptedStage(options = {}) {
  const phase = String(options.phase || '').trim();
  if (PHASE_TO_STAGE[phase]) return PHASE_TO_STAGE[phase];

  const traces = options.nodeTraces ?? null;
  if (phase === 'acceptance') {
    const acceptanceStage = selectActiveTraceStage(traces, ['api_test', 'e2e_test', 'review'], options.error);
    if (acceptanceStage) return acceptanceStage;
  }

  const tracedStage = selectActiveTraceStage(traces, PIPELINE_STAGE_ORDER, options.error);
  if (tracedStage) return tracedStage;

  if (phase === 'acceptance' || phase === 'error' || !phase) {
    const inferred = inferAcceptanceStageFromReview(options);
    if (inferred) return inferred;
  }

  const passedStages = PIPELINE_STAGE_ORDER.filter(id => traces?.[id]?.status === 'passed');
  const lastPassed = passedStages.at(-1);
  if (lastPassed) {
    const nextIdx = PIPELINE_STAGE_ORDER.indexOf(lastPassed) + 1;
    if (nextIdx < PIPELINE_STAGE_ORDER.length) return PIPELINE_STAGE_ORDER[nextIdx];
  }
  return STAGE_SET.has(phase) ? phase : 'coding';
}

function suitePassedCleanly(suite) {
  if (!suite || suite.skipped) return false;
  return toNonNegNumber(suite.passed) > 0 && toNonNegNumber(suite.failed) === 0;
}

function summarizeAttemptPass(attempt) {
  if (!attempt || typeof attempt !== 'object') return null;
  const accepted = attempt.status === 'passed' || attempt.routing === 'accepted';
  if (!accepted && !suitePassedCleanly(attempt.http) && !suitePassedCleanly(attempt.browser)) return null;
  return {
    attemptId: attempt.attemptId || null,
    candidateCommit: attempt.candidateCommit || null,
    status: attempt.status || null,
    routing: attempt.routing || null,
    accepted,
    httpPassed: toNonNegNumber(attempt.http?.passed),
    browserPassed: attempt.browser?.skipped ? 0 : toNonNegNumber(attempt.browser?.passed),
  };
}

function findLastPassedAttempt(attempts) {
  const list = asArray(attempts);
  let partial = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const info = summarizeAttemptPass(list[i]);
    if (!info) continue;
    if (info.accepted) return info;
    if (!partial) partial = info;
  }
  return partial;
}

export function extractPriorNodePassDetail(trace) {
  if (!trace || typeof trace !== 'object') return null;
  const suite = trace.testSuite;
  if (trace.testSuiteCurrent !== true && suite && !suite.skipped && toNonNegNumber(suite.passed) > 0 && toNonNegNumber(suite.failed) === 0) {
    return `上次通过 ${toNonNegNumber(suite.passed)} 项用例`;
  }
  const review = trace.reviewSeats;
  if (review && review.verdict === 'pass' && toNonNegNumber(review.openBlockingIssues) === 0) {
    return '上次审查通过（0 阻塞）';
  }
  return null;
}

function isInterruptedTrace(trace) {
  return Boolean(trace && ['failed', 'interrupted', 'stopped', 'running'].includes(trace.status));
}

function resolveInterruptionReason(options, currentTrace, status) {
  return String(options.error || currentTrace?.summary || `运行结束状态为 ${status}`).trim();
}

export function buildInterruptionSnapshot(options = {}) {
  const status = String(options.status || '').trim();
  const isInterruptStatus = ['stopped', 'interrupted', 'interrupted_recoverable'].includes(status);
  if (!isInterruptStatus && status !== 'failed') return null;

  const traces = options.nodeTraces ?? null;
  const passedStages = PIPELINE_STAGE_ORDER.filter(id => traces?.[id]?.status === 'passed');
  const lastPassedStage = passedStages.at(-1) ?? null;
  const currentStage = resolveInterruptedStage(options);
  const currentTrace = traces?.[currentStage] ?? null;
  const lastPassedAttempt = findLastPassedAttempt(options.attempts);
  const priorStagePassDetail = extractPriorNodePassDetail(currentTrace);
  const hasEvidence = isInterruptStatus
    || isInterruptedTrace(currentTrace)
    || Boolean(lastPassedStage || lastPassedAttempt || options.error || options.errorCode);
  if (!hasEvidence) return null;

  const reasonInfo = classifyInterruptionReason(options, currentTrace);
  const activeReviewSource = extractActiveReviewSource(options);
  const currentRound = resolveCurrentRoundNumber(options, currentTrace);
  const baseSnapshot = {
    active: true,
    status,
    currentStage,
    currentRound,
    reason: resolveInterruptionReason(options, currentTrace, status),
    reasonKind: reasonInfo.kind,
    reasonBadge: reasonInfo.badge,
    isBudgetInterruption: reasonInfo.isBudgetInterruption,
    lastPassedStage,
    passedStages,
    lastPassedAttempt,
    priorStagePassDetail,
  };
  const isPriorRound = isPriorRoundBeforeInterruption({
    options,
    interruption: baseSnapshot,
    activeReviewSource,
  });
  const priorReview = buildPriorReviewSummary(activeReviewSource, isPriorRound);
  const timeline = buildChronologicalTimeline({
    interruption: baseSnapshot,
    priorReview,
    reasonInfo,
  });
  return { ...baseSnapshot, priorReview, timeline };
}

function collectArtifactNamesFromTraces(nodeTraces) {
  if (!nodeTraces || typeof nodeTraces !== 'object') return [];
  return Object.values(nodeTraces)
    .flatMap(trace => asArray(trace?.artifacts))
    .filter(art => art && !art.versionOf && typeof art.name === 'string')
    .map(art => art.name.trim())
    .filter(Boolean);
}

function collectExplicitAppendixNames(list) {
  return asArray(list)
    .map(item => (typeof item === 'string' ? item : item?.name))
    .map(name => String(name || '').trim())
    .filter(Boolean);
}

export function resolveAvailableAppendices(options = {}) {
  let rawNames = null;
  if (Array.isArray(options.availableAppendices)) {
    rawNames = collectExplicitAppendixNames(options.availableAppendices);
  } else if (Array.isArray(options.appendices)) {
    rawNames = collectExplicitAppendixNames(options.appendices);
  } else if (Array.isArray(options.artifacts)) {
    rawNames = options.artifacts
      .filter(art => art && !art.versionOf && typeof art.name === 'string')
      .map(art => art.name.trim())
      .filter(Boolean);
  } else if (options.preSeal === true) {
    rawNames = APPENDIX_CATALOG.map(item => item.name);
  } else {
    rawNames = collectArtifactNamesFromTraces(options.nodeTraces);
  }

  const nameSet = new Set(rawNames);
  const appendices = APPENDIX_CATALOG
    .filter(item => nameSet.has(item.name))
    .map(({ name, title }) => ({ name, title }));

  const evidenceArtifacts = [...new Set([
    ...asArray(options.artifacts)
      .filter(art => art && !art.versionOf && typeof art.name === 'string')
      .map(art => art.name.trim()),
    ...collectArtifactNamesFromTraces(options.nodeTraces),
  ])].filter(name => name && name !== 'DELIVERY-SUMMARY.md' && !APPENDIX_NAME_SET.has(name));

  return { appendices, appendicesGenerated: appendices.length > 0, evidenceArtifacts };
}
