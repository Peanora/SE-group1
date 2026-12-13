import { extractReviewBlockingIssues } from './matrix-verification.mjs';
import { asArray, toNonNegNumber } from './shared.mjs';

const TOKEN_BUDGET_RE = /exceeded delivery input token budget|context budget exceeded/iu;
const CALL_BUDGET_RE = /exceeded delivery call budget/iu;
const TIMEOUT_RE = /delivery_timeout|timed?\s*out/iu;

const REASON_PRESETS = Object.freeze({
  operator_cancelled: Object.freeze({
    kind: 'operator_cancelled',
    isBudgetInterruption: false,
    isHalt: true,
    attribution: 'operator_cancelled',
    badge: '人工停止',
    shortLabel: '人工停止',
  }),
  token_budget: Object.freeze({
    kind: 'token_budget',
    isBudgetInterruption: true,
    isHalt: true,
    attribution: 'budget_exceeded',
    badge: '输入 Token 预算上限中断',
    shortLabel: '输入 Token 预算上限中断',
  }),
  call_budget: Object.freeze({
    kind: 'call_budget',
    isBudgetInterruption: true,
    isHalt: true,
    attribution: 'budget_exceeded',
    badge: '调用次数预算上限中断',
    shortLabel: '调用次数预算上限中断',
  }),
  timeout: Object.freeze({
    kind: 'timeout',
    isBudgetInterruption: false,
    isHalt: true,
    attribution: 'timeout',
    badge: '运行超时中断',
    shortLabel: '运行超时中断',
  }),
  runtime_error: Object.freeze({
    kind: 'runtime_error',
    isBudgetInterruption: false,
    isHalt: false,
    attribution: 'runtime_error',
    badge: '阶段执行中断',
    shortLabel: '执行中断',
  }),
});

const TOKEN_BUDGET_CODES = new Set(['token_budget_exceeded', 'context_budget_exceeded']);
const CALL_BUDGET_CODES = new Set(['budget_exceeded', 'call_budget_exceeded']);
const TIMEOUT_CODES = new Set(['delivery_timeout', 'timeout']);

export function parseTraceTimestamp(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : 0;
}

export function traceLatestTimestamp(trace) {
  if (!trace || typeof trace !== 'object') return 0;
  return Math.max(parseTraceTimestamp(trace.finishedAt), parseTraceTimestamp(trace.startedAt));
}

export function classifyInterruptionReason(options = {}, currentTrace = null) {
  const status = String(options.status || '').trim().toLowerCase();
  if (status === 'stopped') return REASON_PRESETS.operator_cancelled;

  const errorCode = String(options.errorCode || '').trim().toLowerCase();
  const reasonText = String(options.error || currentTrace?.summary || '').trim();
  if (TOKEN_BUDGET_CODES.has(errorCode) || TOKEN_BUDGET_RE.test(reasonText)) {
    return REASON_PRESETS.token_budget;
  }
  if (CALL_BUDGET_CODES.has(errorCode) || CALL_BUDGET_RE.test(reasonText)) {
    return REASON_PRESETS.call_budget;
  }
  if (TIMEOUT_CODES.has(errorCode) || TIMEOUT_RE.test(reasonText)) {
    return REASON_PRESETS.timeout;
  }
  return REASON_PRESETS.runtime_error;
}

function buildReviewSourceFromAttempt(lastAttempt, attemptsLen) {
  const context = { routing: lastAttempt.routing ?? null, status: lastAttempt.status ?? null };
  return {
    review: lastAttempt.review,
    context,
    blocking: extractReviewBlockingIssues(lastAttempt.review, context),
    source: 'attempt',
    round: attemptsLen || 1,
    attemptId: lastAttempt.attemptId || null,
  };
}

function buildReviewSourceFromTrace(traceReview) {
  const context = { routing: traceReview.reviewSeats.routing ?? null, status: traceReview.status ?? null };
  return {
    review: traceReview.reviewSeats,
    context,
    blocking: extractReviewBlockingIssues(traceReview.reviewSeats, context),
    source: 'trace',
    round: toNonNegNumber(traceReview.attempt) || 1,
    attemptId: null,
  };
}

export function extractActiveReviewSource(options = {}) {
  const attempts = asArray(options.attempts).filter(item => item && typeof item === 'object');
  const lastAttempt = attempts.at(-1) ?? null;
  const traceReview = options.nodeTraces?.review ?? null;
  const hasTraceReview = Boolean(traceReview?.reviewSeats && typeof traceReview.reviewSeats === 'object');

  if (lastAttempt?.review && typeof lastAttempt.review === 'object') {
    const fromAttempt = buildReviewSourceFromAttempt(lastAttempt, attempts.length);
    if (fromAttempt.blocking.all.length > 0 || !hasTraceReview) return fromAttempt;
  }
  if (hasTraceReview) return buildReviewSourceFromTrace(traceReview);

  return {
    review: null,
    context: {},
    blocking: { all: [], codeDefects: [], verificationGaps: [] },
    source: 'none',
    round: 0,
    attemptId: null,
  };
}

export function resolveCurrentRoundNumber(options = {}, currentTrace = null) {
  const explicit = toNonNegNumber(options.currentAttempt ?? options.attemptNumber);
  const traceAttempt = toNonNegNumber(currentTrace?.attempt);
  const attemptsLen = asArray(options.attempts).length;
  const maxObserved = Math.max(explicit, traceAttempt, attemptsLen);
  return maxObserved > 0 ? maxObserved : null;
}

function hasLaterRoundOrTimestamp(currentTrace, reviewTrace, attemptsCount, explicitAttempt) {
  const currentAttempt = Math.max(toNonNegNumber(currentTrace?.attempt), toNonNegNumber(explicitAttempt));
  const reviewAttempt = toNonNegNumber(reviewTrace?.attempt);
  if (currentAttempt > 0 && reviewAttempt > 0 && currentAttempt > reviewAttempt) return true;
  if (currentAttempt > 0 && attemptsCount > 0 && currentAttempt > attemptsCount) return true;
  const currentTs = traceLatestTimestamp(currentTrace);
  const reviewTs = traceLatestTimestamp(reviewTrace);
  return currentTs > 0 && reviewTs > 0 && currentTs > reviewTs;
}

function isReverifyFollowupTrace(currentStage, reviewTrace) {
  return Boolean(
    currentStage
    && currentStage !== 'review'
    && reviewTrace?.status === 'failed'
    && reviewTrace?.reviewSeats?.routing === 'reverify_same_candidate',
  );
}

function isHaltInterruption(interruption) {
  return Boolean(
    interruption.isBudgetInterruption
    || interruption.reasonKind === 'timeout'
    || interruption.reasonKind === 'operator_cancelled',
  );
}

function extractReviewRouting(activeReviewSource) {
  const raw = activeReviewSource?.review?.routing || activeReviewSource?.context?.routing || '';
  return String(raw).trim().toLowerCase();
}

function resolveExplicitAttempt(options) {
  return options.currentAttempt ?? options.attemptNumber ?? 0;
}

function hasPriorHaltEvidence(stage, activeReviewSource, attemptsCount) {
  if (extractReviewRouting(activeReviewSource) === 'reverify_same_candidate') return true;
  if (stage === 'review') return false;
  return Boolean(activeReviewSource?.review) || attemptsCount > 0;
}

export function isPriorRoundBeforeInterruption(params = {}) {
  const interruption = params.interruption ?? null;
  if (!interruption) return false;
  const options = params.options ?? {};
  const traces = options.nodeTraces ?? {};
  const stage = interruption.currentStage;
  const attemptsCount = asArray(options.attempts).length;

  if (hasLaterRoundOrTimestamp(traces[stage], traces.review, attemptsCount, resolveExplicitAttempt(options))) {
    return true;
  }
  if (isReverifyFollowupTrace(stage, traces.review)) return true;
  if (!isHaltInterruption(interruption)) return false;
  return hasPriorHaltEvidence(stage, params.activeReviewSource, attemptsCount);
}

function isReviewFailureState(verdict, routing, blockingCount) {
  return blockingCount > 0
    || verdict === 'fail'
    || routing === 'reverify_same_candidate'
    || routing === 'rework_code';
}

export function buildPriorReviewSummary(activeReviewSource, isPriorRound) {
  const review = activeReviewSource?.review;
  if (!review) return null;
  const blocking = activeReviewSource.blocking;
  const routing = String(review.routing || activeReviewSource.context?.routing || '').trim() || null;
  const verdict = String(review.verdict || '').trim() || null;
  if (!isReviewFailureState(verdict, routing, blocking.all.length)) return null;

  const isVerificationGapOnly = blocking.codeDefects.length === 0
    && (blocking.verificationGaps.length > 0 || routing === 'reverify_same_candidate');
  return {
    source: activeReviewSource.source,
    round: activeReviewSource.round || 1,
    attemptId: activeReviewSource.attemptId,
    verdict,
    routing,
    isPriorRound: Boolean(isPriorRound),
    isVerificationGapOnly,
    gapCount: blocking.verificationGaps.length,
    codeDefectCount: blocking.codeDefects.length,
    titles: blocking.all.slice(0, 3).map(item => String(item.title || item.key || '').trim()).filter(Boolean),
  };
}

function formatPassedStepSummary(interruption) {
  const parts = [];
  if (interruption.lastPassedStage) parts.push(`已通过阶段 ${interruption.lastPassedStage}`);
  if (interruption.priorStagePassDetail) parts.push(`${interruption.currentStage} ${interruption.priorStagePassDetail}`);
  else if (interruption.lastPassedAttempt?.attemptId) parts.push(`已通过轮次 ${interruption.lastPassedAttempt.attemptId}`);
  return parts.join('，');
}

function formatPriorReviewStepSummary(priorReview) {
  const roundPrefix = priorReview.round ? `第 ${priorReview.round} 轮` : '上一轮';
  const titleHint = priorReview.titles.length ? `（${priorReview.titles.join('；')}）` : '';
  if (priorReview.isVerificationGapOnly) {
    return `${roundPrefix}审查发现验证缺口${titleHint}，指向同候选补测（非本轮代码失败）`;
  }
  return `${roundPrefix}审查留有未解决项${titleHint}（上一轮记录，非本轮新代码失败）`;
}

export function buildChronologicalTimeline({ interruption, priorReview, reasonInfo }) {
  const events = [];
  const passedSummary = formatPassedStepSummary(interruption);
  if (passedSummary) {
    events.push({
      order: events.length + 1,
      kind: 'prior_passed',
      stageId: interruption.lastPassedStage || interruption.currentStage,
      round: priorReview?.round || null,
      summary: passedSummary,
    });
  }
  if (priorReview?.isPriorRound) {
    events.push({
      order: events.length + 1,
      kind: priorReview.isVerificationGapOnly ? 'prior_review_gap' : 'prior_review_unresolved',
      stageId: 'review',
      round: priorReview.round || null,
      routing: priorReview.routing,
      summary: formatPriorReviewStepSummary(priorReview),
    });
  }
  const roundNote = interruption.currentRound ? `第 ${interruption.currentRound} 轮` : '当前轮次';
  events.push({
    order: events.length + 1,
    kind: 'interruption',
    reasonKind: reasonInfo.kind,
    stageId: interruption.currentStage,
    round: interruption.currentRound,
    summary: `${roundNote}在阶段 ${interruption.currentStage} 触发${reasonInfo.shortLabel}：${interruption.reason}`,
  });
  return events;
}

export function formatChronologicalHeadline(interruption, diagnosticsCount) {
  if (!interruption?.priorReview?.isPriorRound || !isHaltInterruption(interruption)) return null;
  const prior = interruption.priorReview;
  const gapTitle = prior.titles[0] ? `（${prior.titles[0]}）` : '';
  const priorText = prior.isVerificationGapOnly
    ? `先在上一轮审查发现验证缺口${gapTitle}（指向同候选补测，非本轮代码失败）`
    : `先在上一轮审查留有未解决项${gapTitle}`;
  const reasonLabel = interruption.reasonBadge || '执行中断';
  return `${priorText}，随后在 ${interruption.currentStage} 阶段因${reasonLabel}（共 ${diagnosticsCount} 项诊断）。`;
}
