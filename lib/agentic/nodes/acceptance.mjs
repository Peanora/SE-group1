import { summarizeReceipts } from '../llm.mjs';
import { buildAcceptanceOutcome, buildSkippedReview } from '../acceptance.mjs';
import { resolveReworkTargets } from './rework-targets.mjs';
import { captureStageSnapshot, collectDeliveryResult } from './context.mjs';

export const VERIFICATION_NODE_IDS = Object.freeze(['api_test', 'e2e_test', 'review']);

export function useReviewPanel(ctx) {
  // Each integration topic has its own independent reviewer. Explicit panel
  // requests and the existing whole-project workflow retain all four seats.
  return ctx.parallelReviewSeats ?? !ctx.specResult?.spec?.sliceOutline;
}

export function suiteProgress(state, id) {
  return state.suites[id] ??= { round: 1, feedback: null };
}

export function createAttemptVerification(previousScripts) {
  return {
    scripts: previousScripts,
    suites: {},
    // Monotonic artifact ordinal. Never use this for another suite's repair allowance.
    httpExecution: null,
    browserExecution: null,
    review: null,
    receipts: [],
    nodeMetrics: {},
    rounds: [],
    triageHistory: [],
    sameCandidateTestRepairs: 0,
    round: 1,
    previousGapKeys: null,
    repeatedFailureTriaged: null,
    skipE2eForTriage: false,
    retry: false,
  };
}

export function hasVerificationCandidate(ctx) {
  return !ctx.terminalResult && !ctx.attemptShortCircuited && ctx.lastCoding?.status === 'completed';
}

function emptyNodeMetrics() {
  return { calls: 0, durationMs: 0, passed: 0, failed: 0, skipped: 0, causedRework: false };
}

export function measureVerificationNode(ctx, nodeId) {
  const previous = ctx.attemptVerification.nodeMetrics[nodeId] ?? emptyNodeMetrics();
  const startedAt = performance.now();
  let calls = 0;
  let browserLaunches = 0;
  return {
    llm: {
      stopOnFirstFailure: ctx.stopOnFirstFailure,
      async chat(opts) {
        const before = ctx.totalCalls;
        const pending = ctx.guardedLlm(opts.role).chat(opts);
        calls += ctx.totalCalls - before;
        return pending;
      },
    },
    browserLaunched() { browserLaunches += 1; },
    finish({ passed = 0, failed = 0, causedRework = false } = {}) {
      const metrics = {
        calls: previous.calls + calls,
        durationMs: previous.durationMs + Math.round(performance.now() - startedAt),
        passed: previous.passed + passed,
        failed: previous.failed + failed,
        skipped: 0,
        causedRework,
        ...(nodeId === 'e2e_test' ? { browserLaunches: (previous.browserLaunches ?? 0) + browserLaunches } : {}),
      };
      ctx.attemptVerification.nodeMetrics[nodeId] = metrics;
      return metrics;
    },
  };
}

export function skipVerificationNode(ctx, nodeId, summary) {
  const metrics = ctx.attemptVerification.nodeMetrics[nodeId] ?? emptyNodeMetrics();
  const nodeMetrics = { ...metrics, skipped: 1, ...(nodeId === 'e2e_test' && { browserLaunches: metrics.browserLaunches ?? 0 }) };
  ctx.attemptVerification.nodeMetrics[nodeId] = nodeMetrics;
  ctx.tracer.finishNode(nodeId, { attempt: ctx.attemptNumber, status: 'skipped', summary, nodeMetrics });
  return ctx;
}

function skippedSuite() {
  return { ok: null, skipped: true, passed: 0, failed: 0, cases: [], failures: [], terminationConfirmed: true };
}

export function collectAttemptExecution(ctx) {
  const { httpExecution, browserExecution } = ctx.attemptVerification;
  const http = httpExecution?.http ?? skippedSuite();
  const browserSuite = browserExecution?.browserSuite ?? skippedSuite();
  const suites = [httpExecution, browserExecution].filter(Boolean);
  const allPassed = suites.every(execution => execution.allPassed);
  return {
    ok: allPassed,
    allPassed,
    sourceHash: ctx.lastCoding.sourceHash,
    candidateCommit: ctx.lastCoding.candidateCommit,
    sourceUnchanged: suites.every(execution => execution.sourceUnchanged),
    terminationConfirmed: suites.every(execution => execution.terminationConfirmed),
    processes: suites.flatMap(execution => execution.processes),
    browser: browserExecution?.browser ?? { version: null, closed: true },
    skippedSuites: [http.skipped && 'api_test', browserSuite.skipped && 'e2e_test'].filter(Boolean),
    http,
    browserSuite,
    scriptSyntaxError: suites.some(execution => execution.scriptSyntaxError),
  };
}

function buildSelfCheckRecord(lastSelf) {
  if (!lastSelf) return null;
  return {
    ok: Boolean(lastSelf.ok),
    testsPassed: lastSelf.tests?.passed ?? 0,
    testsFailed: lastSelf.tests?.failed ?? 0,
    smokeOk: Boolean(lastSelf.smoke?.ok),
  };
}

function buildHttpRecord(http) {
  const source = http || {};
  return {
    passed: source.passed ?? 0,
    failed: source.failed ?? 0,
    ...(source.skipped ? { status: 'skipped', skipped: true } : {}),
    cases: source.cases ?? [],
    failures: source.failures ?? [],
    ...(source.candidateCommit && { candidateCommit: source.candidateCommit, scriptHash: source.scriptHash }),
    latencyStats: source.latencyStats ?? null,
  };
}

function buildBrowserRecord(browserSuite) {
  const source = browserSuite || {};
  return {
    passed: source.passed ?? 0,
    failed: source.failed ?? 0,
    ...(source.skipped ? { status: 'skipped', skipped: true } : {}),
    cases: source.cases ?? [],
    failures: source.failures ?? [],
    ...(source.candidateCommit && { candidateCommit: source.candidateCommit, scriptHash: source.scriptHash }),
  };
}

function buildReviewIssues(review) {
  return [
    ...(review.blockingCodeDefects ?? []),
    ...(review.blockingVerificationGaps ?? []),
    ...(review.advisories ?? []),
  ];
}

function buildReviewRecord(review, attemptNumber) {
  const source = review || {};
  return {
    reviewMode: source.reviewMode ?? 'multi_agent_parallel',
    seats: source.seats ?? [],
    reportArtifact: source.skipped ? null : `review-report-r${attemptNumber}.md`,
    ...(source.skipped ? { skipped: true } : {}),
    verdict: source.verdict ?? 'fail',
    openBlockingIssues: source.openBlockingIssues ?? 0,
    advisoryCount: source.advisories?.length ?? 0,
    metrics: source.metrics ?? null,
    summary: source.summary ?? '',
    issues: buildReviewIssues(source),
  };
}

function attemptTriage(state) {
  const latest = state.triageHistory.at(-1);
  return latest && {
    ...latest,
    sameCandidateTestRepairs: state.sameCandidateTestRepairs,
    triageHistory: [...state.triageHistory],
  };
}

export function recordFailureTriage(ctx, nodeId, triage, decision) {
  const state = ctx.attemptVerification;
  const record = { ...triage, ...decision, nodeId, round: state.round, sameCandidateTestRepairs: state.sameCandidateTestRepairs };
  state.triageHistory.push(record);
  const { classification, summary, method, evidence, sameCandidateTestRepairs, routing } = record;
  ctx.tracer?.log(nodeId, 'warn', 'failure_triage', `${classification}: ${summary}`,
    JSON.stringify({ classification, method, round: record.round, sameCandidateTestRepairs, routing, evidence }));
  return record;
}

function buildAttemptRecord(ctx, coding, acceptance) {
  const execution = acceptance.execution || {};
  return {
    attemptId: ctx.attemptId,
    status: acceptance.status,
    routing: acceptance.routing,
    turns: coding.turns,
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    selfCheck: buildSelfCheckRecord(ctx.lastSelf),
    http: buildHttpRecord(execution.http),
    ...(ctx.attemptVerification.frozenChecks && { frozenChecks: ctx.attemptVerification.frozenChecks }),
    browser: buildBrowserRecord(execution.browserSuite),
    skippedSuites: execution.skippedSuites ?? [],
    review: buildReviewRecord(acceptance.review, ctx.attemptNumber),
    nodeMetrics: { ...ctx.attemptVerification.nodeMetrics },
    suiteRounds: Object.fromEntries(Object.entries(ctx.attemptVerification.suites).map(([id, progress]) => [id, progress.round])),
    ...(acceptance.triage && { triage: acceptance.triage }),
    ...(acceptance.routedBy ? { routedBy: acceptance.routedBy } : {}),
    ...(acceptance.reviewIncomplete ? { reviewIncomplete: true } : {}),
    ...(acceptance.error ? { error: acceptance.error } : {}),
  };
}

export function settleVerificationAttempt(ctx, { routing, routedBy, evidenceIndex, error, reviewIncomplete }) {
  const coding = ctx.lastCoding;
  const state = ctx.attemptVerification;
  const blocked = routing === 'verification_blocked';
  const execution = collectAttemptExecution(ctx);
  const triage = attemptTriage(state);
  const acceptance = buildAcceptanceOutcome({
    status: blocked ? 'blocked' : routing === 'accepted' ? 'passed' : 'failed',
    routing,
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    scripts: state.scripts,
    execution: blocked ? { ...execution, ok: false, allPassed: false } : execution,
    review: state.review,
    evidenceIndex,
    rounds: state.rounds,
    stalled: routing === 'stalled',
    receipts: state.receipts,
    extra: { routedBy, frozenChecks: state.frozenChecks, ...(triage && { triage }), ...(error && { error }), ...(reviewIncomplete && { reviewIncomplete }) },
  });
  ctx.lastAcceptance = acceptance;
  const record = buildAttemptRecord(ctx, coding, acceptance);
  if (ctx.attempts.at(-1)?.status === 'blocked' && ctx.attempts.at(-1)?.attemptId === ctx.attemptId) {
    ctx.attempts[ctx.attempts.length - 1] = record;
  } else {
    ctx.attempts.push(record);
  }
  ctx.onProgress({
    phase: 'attempt_settled',
    attempt: ctx.attemptNumber,
    attemptRecord: record,
    attempts: [...ctx.attempts],
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    usage: summarizeReceipts(ctx.allReceipts),
  });
  if (error) {
    ctx.terminalResult = collectDeliveryResult(ctx, {
      status: blocked ? 'blocked' : 'failed', phase: routedBy, routing, delivery: null, releaseVerification: null, zipBytes: null, error,
      ...(blocked && { resumable: true, blockedState: ctx.acceptanceBlockedState, greenfieldSnapshot: captureStageSnapshot(ctx) }),
      ...(reviewIncomplete && { reviewIncomplete }),
    });
  }
  return ctx;
}

export function skipDownstreamVerification(ctx, nodeId, routing) {
  const downstream = VERIFICATION_NODE_IDS.slice(VERIFICATION_NODE_IDS.indexOf(nodeId) + 1);
  const level = nodeId === 'api_test' ? 'L1' : 'L2';
  const summary = `${level} ${nodeId} 短路：${routing}，本轮跳过后续验证。`;
  for (const id of downstream) skipVerificationNode(ctx, id, summary);
  if (downstream.includes('review')) ctx.attemptVerification.review = buildSkippedReview(routing, summary);
}

export function buildDefectSignature(routedBy, items) {
  const parts = routedBy === 'review'
    ? items.map(issue => issue.key)
    : items.map(failure => `${failure.name}:${failure.message}`);
  return `${routedBy}:${JSON.stringify(parts.sort())}`;
}

export function routeCodeRework(ctx, routedBy, { forceStalledSignature = null, triage = null } = {}) {
  const state = ctx.attemptVerification;
  const coding = ctx.lastCoding;
  const { http, browserSuite } = collectAttemptExecution(ctx);
  const blockingIssues = state.review?.blockingCodeDefects ?? [];
  const failures = routedBy === 'api_test' ? http.failures : browserSuite.failures;
  const signature = buildDefectSignature(routedBy, routedBy === 'review' ? blockingIssues : failures);
  const effectiveSignature = forceStalledSignature || signature;
  const stalled = Boolean(forceStalledSignature) || ctx.lastDefectSig === signature;
  ctx.lastDefectSig = effectiveSignature;
  ctx.previousFiles = coding.files;
  ctx.previousCommit = coding.candidateCommit;
  ctx.previousWorkspace = coding.workspace;
  ctx.previousScripts = state.scripts;
  ctx.reworkFeedback = {
    attempt: ctx.attemptNumber,
    routedBy,
    blockingIssues,
    httpFailures: http.failures,
    browserFailures: browserSuite.failures,
    ...(triage && { triage }),
    ...resolveReworkTargets(ctx, routedBy, routedBy === 'review' ? blockingIssues : failures, triage),
  };
  return settleVerificationAttempt(ctx, stalled
    ? { routing: 'stalled', routedBy, error: `Stalled: identical blocking defects repeated across 2 consecutive attempts (${effectiveSignature}).` }
    : { routing: 'rework_code', routedBy });
}
