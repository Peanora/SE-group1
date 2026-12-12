import {
  buildEvidenceIndexMarkdown, buildReviewReportMarkdown, buildSkippedReview, executeIndependentReview,
  hashAcceptanceScripts, recordReviewComplete,
} from '../acceptance.mjs';
import { REVIEW_SEATS } from '../prompts/review.mjs';
import { extendCoverageBaseline } from '../acceptance/validation.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { isImplementationFile, verifyIssueEvidence } from '../review/evidence.mjs';
import { buildReviewWorklist } from '../review/decision.mjs';
import { startReviewItemPlan } from '../review/item-closure.mjs';
import {
  collectAttemptExecution, hasVerificationCandidate, measureVerificationNode, routeCodeRework,
  settleVerificationAttempt, skipVerificationNode, suiteProgress, useReviewPanel,
} from './acceptance.mjs';
import { verificationOptions } from './verification-suites.mjs';
import { finalReviewTopics } from '../slices/review.mjs';

function acceptCandidate(ctx, execution, review) {
  const { candidateCommit, sourceHash } = ctx.lastCoding;
  const { httpHash, browserHash } = ctx.attemptVerification.scripts;
  const evidenceIndex = buildEvidenceIndexMarkdown({
    requirements: ctx.effectiveRequirements, candidateCommit, sourceHash, httpHash, browserHash,
    executionResult: execution, reviewResult: review,
  });
  return settleVerificationAttempt(ctx, { routing: 'accepted', routedBy: 'review', evidenceIndex });
}

function resolveReviewRouting(ctx, review) {
  if (!review.complete) return {
    routing: 'verification_failed', reviewIncomplete: true,
    error: 'Independent review incomplete: required review or defect-closure evidence is missing.',
  };
  if (ctx.stopOnFirstFailure && review.routing !== 'accepted') {
    return { routing: 'verification_failed', error: 'Independent review stopped: ' + review.routing };
  }
  if (ctx.sliceTests && review.routing === 'reverify_same_candidate') {
    return { routing: 'verification_failed', error: 'Review found a gap in the frozen slice tests.' };
  }
  const state = ctx.attemptVerification;
  if (review.routing === 'rework_code' && !state.repeatedFailureTriaged && !state.deferredCodeTriage) {
    const implementation = state.files.filter(isImplementationFile);
    if (!review.blockingCodeDefects.some(issue => verifyIssueEvidence(issue.evidence, implementation).status === 'verified')) {
      return { routing: 'verification_failed', error: 'Review requested code rework without verified frozen candidate evidence.' };
    }
  }
  if (review.routing !== 'reverify_same_candidate') return { routing: review.routing };

  const gapKeys = JSON.stringify(review.blockingVerificationGaps.map(issue => issue.key).sort());
  if (state.previousGapKeys === gapKeys) return {
    routing: 'stalled', error: 'Acceptance stalled on the same unresolved verification gaps across 2 consecutive rounds.',
  };
  if (suiteProgress(state, 'review').round >= ctx.limits.maxTestRoundsPerCandidate || (!ctx.runApiTest && !ctx.runE2eTest)) return {
    routing: 'verification_failed', error: 'Independent review still reports verification gaps after the available test rounds.',
  };
  state.previousGapKeys = gapKeys;
  return { routing: 'reverify_same_candidate' };
}

function retryVerification(ctx, execution, review) {
  const state = ctx.attemptVerification;
  ctx.coverageBaseline = extendCoverageBaseline(ctx.coverageBaseline, state.scripts);
  state.round += 1;
  suiteProgress(state, 'review').round += 1;
  for (const [id, target] of [['api_test', 'http.test.mjs'], ['e2e_test', 'browser.test.mjs']]) {
    const issues = review.blockingVerificationGaps.filter(issue => {
      const path = issue.evidence?.path ?? issue.target;
      return !['http.test.mjs', 'browser.test.mjs'].includes(path) || path === target;
    });
    if (issues.length) suiteProgress(state, id).feedback = {
      issues, ...(id === 'api_test' ? { httpFailures: execution.http.failures } : { browserFailures: execution.browserSuite.failures }),
    };
  }
  state.httpExecution = null;
  state.browserExecution = null;
  state.review = null;
  state.skipE2eForTriage = false;
  state.retry = true;
  return ctx;
}

async function runReview(ctx, state, execution, llm) {
  const { sourceHash, candidateCommit } = ctx.lastCoding;
  const runId = ctx.runId || ctx.rootDir;
  return executeIndependentReview({
    opts: {
      ...verificationOptions(ctx, llm),
      reviewTopics: finalReviewTopics(ctx, execution),
      parallelReviewSeats: useReviewPanel(ctx),
      staticAudit: ctx.lastStaticAudit,
      bugTracker: ctx.bugTracker,
      reviewDataDir: ctx.rootDir,
      reviewIdentity: { runId, reviewId: `${runId}/${candidateCommit}/${ctx.attemptNumber}/${state.round}` },
      reworkMs: ctx.attemptNumber > 1 ? ctx.lastCodingDurationMs : null,
    },
    validatedFiles: state.files,
    sourceHash,
    activeScripts: state.scripts,
    execution,
    rounds: state.rounds,
    round: state.round,
    seatsCount: useReviewPanel(ctx) ? REVIEW_SEATS.length : 1,
  });
}

function applyReviewResult(ctx, execution, review, metrics) {
  const state = ctx.attemptVerification;
  const decision = resolveReviewRouting(ctx, review);
  state.review = { ...review, routing: decision.routing };
  if (decision.routing !== review.routing) {
    state.review.reportMarkdown = buildReviewReportMarkdown({
      attempt: ctx.attemptNumber, round: state.round,
      candidateCommit: ctx.lastCoding.candidateCommit, sourceHash: ctx.lastCoding.sourceHash,
      executionResult: execution, reviewResult: state.review, bugTracker: review.bugTracker,
    });
  }
  state.rounds.push({ round: state.round, execution, review: state.review });
  state.receipts.push(...review.receipts);
  ctx.bugTracker = review.bugTracker;
  const worklist = targetedWorklist(ctx, decision, review, execution);
  if (worklist) startReviewItemPlan(ctx, review, execution, worklist);
  if (ctx.riskRegister) {
    ctx.riskRegister = advanceRiskRegister({
      previous: ctx.riskRegister, phase: 'review', reworkRounds: ctx.attemptNumber - 1, at: new Date().toISOString(),
    });
  }
  const nodeMetrics = metrics.finish({
    passed: decision.routing === 'accepted' ? 1 : 0,
    failed: decision.routing === 'accepted' ? 0 : 1,
    causedRework: decision.routing === 'rework_code',
  });
  recordReviewComplete({ tracer: ctx.tracer, attempt: ctx.attemptNumber, round: state.round, lastReview: state.review, nodeMetrics });
  if (worklist) return ctx;
  if (decision.error) return settleVerificationAttempt(ctx, { ...decision, routedBy: 'review' });
  if (decision.routing === 'rework_code') return handleReviewCodeRework(ctx, review);
  if (decision.routing === 'reverify_same_candidate') return retryVerification(ctx, execution, review);
  return acceptCandidate(ctx, execution, review);
}

function targetedWorklist(ctx, decision, review, execution) {
  const state = ctx.attemptVerification;
  if (ctx.targetedReviewClosure === false || decision.routing !== 'rework_code' || state.skipE2eForTriage) return null;
  return buildReviewWorklist(review, execution, state.scripts);
}

function handleReviewCodeRework(ctx, review) {
  const { repeatedFailureTriaged, deferredCodeTriage } = ctx.attemptVerification;
  if (deferredCodeTriage && !review.blockingCodeDefects.some(issue => issue.evidenceStatus === 'verified')) {
    return routeCodeRework(ctx, deferredCodeTriage.id, { triage: deferredCodeTriage.triage });
  }
  const repeated = repeatedFailureTriaged;
  return routeCodeRework(ctx, 'review', repeated ? { forceStalledSignature: repeated.signature, triage: repeated.triage } : undefined);
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const reviewNode = {
  id: 'review',

  shouldRun: hasVerificationCandidate,

  onSkip(ctx) {
    return ctx;
  },

  async run(ctx) {
    const state = ctx.attemptVerification;
    state.scripts ??= hashAcceptanceScripts('', '');
    const execution = collectAttemptExecution(ctx);
    if (!ctx.runReview) {
      const summary = '工作流配置已禁用独立代码审查（已跳过，0 次模型调用，未验证）。';
      state.review = buildSkippedReview('accepted', summary);
      skipVerificationNode(ctx, 'review', summary);
      return acceptCandidate(ctx, execution, state.review);
    }

    const metrics = measureVerificationNode(ctx, 'review');
    const { candidateCommit, sourceHash } = ctx.lastCoding;
    ctx.receiptBinding = { candidateCommit, sourceHash, phase: 'review' };
    let review;
    try {
      review = await runReview(ctx, state, execution, metrics.llm);
    } finally {
      ctx.receiptBinding = null;
    }
    ctx.combinedSignal.throwIfAborted();
    return applyReviewResult(ctx, execution, review, metrics);
  },
};
