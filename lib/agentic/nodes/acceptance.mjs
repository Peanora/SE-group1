import { requirementsContext } from '../requirements-context.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { runAgenticAcceptance } from '../acceptance.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { allocateVerificationBudget, collectDeliveryResult, emitStageSnapshot, finishBoundary } from './context.mjs';

function sortedKeys(items) {
  return (items ?? []).map(item => item.key).sort();
}

function sortedFailureLabels(suite) {
  return (suite?.failures ?? []).map(f => `${f.name}:${f.message.slice(0, 80)}`).sort();
}

export function defectSignature(acceptance) {
  const review = acceptance?.review;
  const keys = sortedKeys(review?.blockingCodeDefects);
  const execution = acceptance?.execution;
  const fails = [
    ...sortedFailureLabels(execution?.http),
    ...sortedFailureLabels(execution?.browserSuite),
  ];
  if (keys.length) {
    const generic = keys.some(k => ['acceptance_test_failure', 'prior_contract_regression'].includes(k));
    return 'code:' + keys.join('|') + (generic && fails.length ? '/' + fails.join('|') : '');
  }
  const pendingKeys = sortedKeys(review?.pendingBugVerification);
  if (pendingKeys.length) return 'pending:' + pendingKeys.join('|');
  return fails.length ? `fail:${fails.join('|')}` : `review:${review?.verdict || 'incomplete'}`;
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
    skipped: Boolean(source.skipped),
    notRun: source.notRun ?? 0,
    passed: source.passed ?? 0,
    failed: source.failed ?? 0,
    cases: source.cases ?? [],
    failures: source.failures ?? [],
    latencyStats: source.latencyStats ?? null,
  };
}

function buildBrowserRecord(browserSuite) {
  const source = browserSuite || {};
  return {
    runner: source.runner,
    skipped: Boolean(source.skipped),
    notRun: source.notRun ?? 0,
    passed: source.passed ?? 0,
    failed: source.failed ?? 0,
    cases: source.cases ?? [],
    failures: source.failures ?? [],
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
    reviewMode: source.reviewMode ?? 'single_agent',
    seats: source.seats ?? [],
    reportArtifact: `review-report-r${attemptNumber}.md`,
    verdict: source.verdict ?? 'fail',
    openBlockingIssues: source.openBlockingIssues ?? 0,
    advisoryCount: source.advisories?.length ?? 0,
    metrics: source.metrics ?? null,
    summary: source.summary ?? '',
    issues: buildReviewIssues(source),
  };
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
    http: { ...buildHttpRecord(execution.http), scriptHash: acceptance.scripts?.httpHash, regressions: execution.http?.regressions ?? [] },
    browser: buildBrowserRecord(execution.browserSuite),
    review: buildReviewRecord(acceptance.review, ctx.attemptNumber),
  };
}

function failAcceptance(ctx, error) {
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'failed',
    phase: 'acceptance',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error,
  });
  return ctx;
}

export function buildReworkFeedback(attemptNumber, acceptance) {
  const review = acceptance.review || {};
  const execution = acceptance.execution || {};
  const appFailures = execution.browserSuite?.applicationFailures ?? [];
  return {
    attempt: attemptNumber,
    blockingIssues: review.blockingCodeDefects ?? [],
    protectedChecks: execution.http?.passed ?? 0,
    contract: 'Preserve the response schema and behavior already exercised by passing HTTP checks. For an API / UI field mismatch first repair the consumer or keep backwards-compatible API names. Do not edit old assertions to fit a renamed response or break existing clients. Add a real behavioral regression test.',
    httpFailures: execution.http?.failures ?? [],
    browserFailures: execution.browserSuite?.failures ?? [],
    ...(appFailures.length ? {
      guidance: appFailures.every(item => item.stage === 'debug')
        ? 'Playwright reported concrete user-visible defects across the executed browser journeys. Fix the application behavior cleanly based on the approved requirements and observed failure symptoms — use unambiguous, separate UI controls (e.g. separate Confirm and Cancel buttons for destructive actions) rather than fitting fragile click sequences. After editing, verify BOTH positive and negative paths of the changed interaction with `probe_browser` (do not rely on `source.includes(...)` assertions).'
        : 'Playwright captured a real browser runtime error during this journey. Fix the affected application code without weakening error reporting, and re-verify the flow with `probe_browser`.',
    } : {}),
  };
}

function evaluateReworkOrStall(ctx, coding, acceptance) {
  if (acceptance.reviewIncomplete || acceptance.review?.complete === false) {
    return failAcceptance(
      ctx,
      acceptance.error || 'Independent review incomplete: retry review after fixing missing evidence; do not regenerate code or acceptance scripts.',
    );
  }
  if (acceptance.stalled || acceptance.routing === 'stalled') {
    return failAcceptance(ctx, acceptance.error || '验收用例仍有阻塞问题，已保留候选版本。请从失败的测试节点继续。');
  }
  const sig = defectSignature(acceptance);
  if (ctx.lastDefectSig && ctx.lastDefectSig === sig) {
    return failAcceptance(ctx, `Stalled: identical blocking defects repeated across 2 consecutive attempts (${sig}).`);
  }
  ctx.lastDefectSig = sig;
  ctx.previousFiles = coding.files;
  ctx.previousCommit = coding.candidateCommit;
  ctx.previousWorkspace = coding.workspace;
  // A mixed finding must not give a repaired implementation a fresh suite.
  // Replay the same contract first. Test-only corrections can then be reviewed
  // against concrete failures on the new candidate.
  ctx.previousScripts = acceptance.scripts;
  ctx.reworkFeedback = buildReworkFeedback(ctx.attemptNumber, acceptance);
  return ctx;
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const acceptanceNode = {
  id: 'acceptance',

  shouldRun(ctx) {
    return !ctx.terminalResult && !ctx.lastAcceptance && ctx.lastCoding?.status === 'completed';
  },

  async run(ctx) {
    const coding = ctx.lastCoding;
    const attemptNumber = ctx.attemptNumber;
    ctx.onProgress({ phase: 'acceptance', attempt: attemptNumber, candidateCommit: coding.candidateCommit });

    allocateVerificationBudget(ctx);
    const acceptance = await runAgenticAcceptance({
      llm: {
        async chat(opts) {
          return ctx.guardedLlm(opts.role || 'verification').chat(opts);
        },
      },
      requirements: ctx.effectiveRequirements,
      nodeNotes: ctx.nodeNotes,
      spec: ctx.specResult.spec,
      requirementsBaseline: requirementsContext(ctx.meetingResult),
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
      followNewFailures: ctx.budgetOverrides?.maxTestRoundsPerCandidate == null,
      resumeStage: ctx.acceptanceStage,
      httpDraft: ctx.httpDraft,
      onHttpDraft: async draft => {
        ctx.httpDraft = draft;
        await emitStageSnapshot(ctx, 'api_test');
      },
      onBrowserDraft: async draft => {
        if (ctx.acceptanceStage?.nodeId !== 'api_test') return;
        const previousPlan = ctx.acceptanceStage.draft;
        ctx.acceptanceStage = { ...ctx.acceptanceStage, draft };
        if (!previousPlan && draft.scenarios?.length) allocateVerificationBudget(ctx);
        await emitStageSnapshot(ctx, 'e2e_test');
      },
      onAcceptanceBoundary: async stage => {
        ctx.httpDraft = null;
        ctx.acceptanceStage = stage;
        const next = stage.nodeId === 'api_test' ? 'e2e_test' : 'review';
        await finishBoundary(ctx, stage.nodeId, next);
        return Boolean(ctx.terminalResult);
      },
      previousScripts: ctx.previousScripts,
      previousAttempt: ctx.attempts.at(-1),
      resumeE2E: ctx.resumeE2E,
      attempt: attemptNumber,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
      reviewDataDir: ctx.rootDir,
      reviewIdentity: {
        runId: ctx.runId || ctx.rootDir,
        reviewId: `${ctx.runId || ctx.rootDir}/${coding.candidateCommit}/${attemptNumber}`,
      },
      reworkMs: attemptNumber > 1 ? (ctx.lastCodingDurationMs ?? null) : null,
      onProgress: detail => ctx.onProgress({ phase: 'acceptance', attempt: attemptNumber, ...detail }),
    });

    if (ctx.terminalResult) return ctx;
    ctx.lastAcceptance = acceptance;
    if (ctx.riskRegister) {
      ctx.riskRegister = advanceRiskRegister({
        previous: ctx.riskRegister,
        phase: 'review',
        reworkRounds: Math.max(0, attemptNumber - 1),
        at: new Date().toISOString(),
      });
    }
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

    if (acceptance.status === 'passed' && acceptance.routing === 'accepted') {
      const accepted = { ...acceptance };
      delete accepted.rounds;
      delete accepted.receipts;
      ctx.acceptanceStage = { ...accepted, nodeId: 'review' };
      return finishBoundary(ctx, 'review', 'release');
    }
    // Preserve failed Review findings and receipts, leaving the last verified
    // boundary intact. A failure is never an accepted Review for release.
    await emitStageSnapshot(ctx, 'review');
    return evaluateReworkOrStall(ctx, coding, acceptance);
  },
};
