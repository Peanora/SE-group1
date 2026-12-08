import { summarizeReceipts } from '../llm.mjs';
import { runAgenticAcceptance } from '../acceptance.mjs';
import { collectDeliveryResult } from './context.mjs';

function defectSignature(acceptance) {
  const keys = (acceptance?.review?.blockingCodeDefects ?? []).map(item => item.key).sort();
  if (keys.length) return `code:${keys.join('|')}`;
  const httpFails = (acceptance?.execution?.http?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
  const browserFails = (acceptance?.execution?.browserSuite?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
  return `fail:${[...httpFails, ...browserFails].join('|')}`;
}

function buildAttemptRecord(ctx, coding, acceptance) {
  const lastSelf = ctx.lastSelf;
  return {
    attemptId: ctx.attemptId,
    status: acceptance.status,
    routing: acceptance.routing,
    turns: coding.turns,
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    selfCheck: lastSelf
      ? {
        ok: Boolean(lastSelf.ok),
        testsPassed: lastSelf.tests?.passed ?? 0,
        testsFailed: lastSelf.tests?.failed ?? 0,
        smokeOk: Boolean(lastSelf.smoke?.ok),
      }
      : null,
    http: {
      passed: acceptance.execution?.http?.passed ?? 0,
      failed: acceptance.execution?.http?.failed ?? 0,
      cases: acceptance.execution?.http?.cases ?? [],
      failures: acceptance.execution?.http?.failures ?? [],
      latencyStats: acceptance.execution?.http?.latencyStats ?? null,
    },
    browser: {
      passed: acceptance.execution?.browserSuite?.passed ?? 0,
      failed: acceptance.execution?.browserSuite?.failed ?? 0,
      cases: acceptance.execution?.browserSuite?.cases ?? [],
      failures: acceptance.execution?.browserSuite?.failures ?? [],
    },
    review: {
      reviewMode: acceptance.review?.reviewMode ?? 'multi_agent_parallel',
      seats: acceptance.review?.seats ?? [],
      reportArtifact: `review-report-r${ctx.attemptNumber}.md`,
      verdict: acceptance.review?.verdict ?? 'fail',
      openBlockingIssues: acceptance.review?.openBlockingIssues ?? 0,
      advisoryCount: acceptance.review?.advisories?.length ?? 0,
      metrics: acceptance.review?.metrics ?? null,
      summary: acceptance.review?.summary ?? '',
      issues: [
        ...(acceptance.review?.blockingCodeDefects ?? []),
        ...(acceptance.review?.blockingVerificationGaps ?? []),
        ...(acceptance.review?.advisories ?? []),
      ],
    },
  };
}

function evaluateReworkOrStall(ctx, coding, acceptance) {
  if (acceptance.status === 'passed' && acceptance.routing === 'accepted') {
    return ctx;
  }
  if (acceptance.stalled || acceptance.routing === 'stalled') {
    ctx.terminalResult = collectDeliveryResult(ctx, {
      status: 'failed',
      phase: 'acceptance',
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: 'Acceptance stalled on the same unresolved verification issue across 2 consecutive rounds.',
    });
    return ctx;
  }
  const sig = defectSignature(acceptance);
  if (ctx.lastDefectSig && ctx.lastDefectSig === sig) {
    ctx.terminalResult = collectDeliveryResult(ctx, {
      status: 'failed',
      phase: 'acceptance',
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: `Stalled: identical blocking defects repeated across 2 consecutive attempts (${sig}).`,
    });
    return ctx;
  }
  ctx.lastDefectSig = sig;
  ctx.previousFiles = coding.files;
  ctx.previousCommit = coding.candidateCommit;
  ctx.previousWorkspace = coding.workspace;
  ctx.previousScripts = (acceptance.review?.blockingVerificationGaps?.length ?? 0) > 0 ? null : acceptance.scripts;
  ctx.reworkFeedback = {
    attempt: ctx.attemptNumber,
    blockingIssues: acceptance.review?.blockingCodeDefects ?? [],
    httpFailures: acceptance.execution?.http?.failures ?? [],
    browserFailures: acceptance.execution?.browserSuite?.failures ?? [],
  };
  return ctx;
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const acceptanceNode = {
  id: 'acceptance',

  shouldRun(ctx) {
    return !ctx.terminalResult && ctx.lastCoding?.status === 'completed';
  },

  async run(ctx) {
    const coding = ctx.lastCoding;
    const attemptNumber = ctx.attemptNumber;
    ctx.onProgress({ phase: 'acceptance', attempt: attemptNumber, candidateCommit: coding.candidateCommit });

    const acceptance = await runAgenticAcceptance({
      llm: {
        async chat(opts) {
          return ctx.guardedLlm(opts.role || 'verification').chat(opts);
        },
      },
      requirements: ctx.effectiveRequirements,
      spec: ctx.specResult.spec,
      testPlan: ctx.designReview?.testPlan ?? null,
      staticAudit: ctx.lastStaticAudit,
      bugTracker: ctx.bugTracker,
      candidateFiles: coding.files,
      candidateCommit: coding.candidateCommit,
      rootDir: ctx.rootDir,
      executable: ctx.executable,
      startRuntime: ctx.startRuntime,
      ...(ctx.launchBrowser ? { launchBrowser: ctx.launchBrowser } : {}),
      runBrowser: ctx.runBrowser,
      parallelReviewSeats: ctx.parallelReviewSeats,
      maxTestRounds: ctx.limits.maxTestRoundsPerCandidate,
      previousScripts: ctx.previousScripts,
      attempt: attemptNumber,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
      onProgress: detail => ctx.onProgress({ phase: 'acceptance', attempt: attemptNumber, ...detail }),
    });

    ctx.lastAcceptance = acceptance;
    if (Array.isArray(acceptance.review?.bugTracker)) {
      ctx.bugTracker = acceptance.review.bugTracker;
    }

    const record = buildAttemptRecord(ctx, coding, acceptance);
    ctx.attempts.push(record);
    ctx.onProgress({
      phase: 'attempt_settled',
      attempt: attemptNumber,
      attemptRecord: record,
      attempts: [...ctx.attempts],
      nodeTraces: ctx.tracer.snapshot(),
      artifacts: ctx.tracer.listArtifacts(),
      usage: summarizeReceipts(ctx.allReceipts),
    });

    return evaluateReworkOrStall(ctx, coding, acceptance);
  },
};
