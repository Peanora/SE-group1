import { partitionHttp, actionableDefects, disputeNotice, recoveryDecision, recordDecision, normalizedFailureLabels } from '../workflow/recovery.mjs';
import { verificationScope } from './verification-plan.mjs';
import { requirementsContext } from '../requirements-context.mjs';
import { retainReviewGaps, sanitizeReworkBlockingIssue } from '../review/concerns.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { runAgenticAcceptance } from '../acceptance.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { extractReviewBlockingIssues, isVersionMismatched } from '../reports/matrix-verification.mjs';
import { resolveVerificationGapRetryNode } from '../reports/summary-evidence.mjs';
import { allocateVerificationBudget, collectDeliveryResult, emitStageSnapshot, finishBoundary } from './context.mjs';
import { openTree } from '../workflow/stage-ledger.mjs';

const SERIAL_DEFECT_KEY_RE = /^(?:CD|VG|BUG|DEFECT|ISSUE|R\d+)-?\d+$/iu;

function sortedKeys(items) {
  return (items ?? []).map(item => item.key).sort();
}

function sortedDefectAnchors(items) {
  return (items ?? [])
    .map(item => [item.target || '', String(item.caseName || item.title || item.key || '').slice(0, 80), item.stepIndex ?? ''].join(':'))
    .sort();
}

function buildCodeDefectSignature(defects, keys, fails) {
  const failSuffix = fails.length ? '/' + fails.join('|') : '';
  const anchors = sortedDefectAnchors(defects).join('|');
  const hasSerial = keys.some(k => SERIAL_DEFECT_KEY_RE.test(String(k || '').trim()));
  if (hasSerial) return `code:${anchors}${failSuffix}`;
  const generic = keys.some(k => ['acceptance_test_failure', 'prior_contract_regression'].includes(k));
  if (generic) return 'code:' + keys.join('|') + failSuffix;
  // Include target/title anchors so two distinct failures sharing one semantic
  // key never collapse, while the same unresolved defect still stalls at attempt 2.
  return `code:${keys.join('|')}#${anchors}${failSuffix}`;
}

export function defectSignature(acceptance) {
  const review = acceptance?.review;
  const defects = review?.blockingCodeDefects ?? [];
  const keys = sortedKeys(defects);
  const fails = normalizedFailureLabels(acceptance);
  if (keys.length) return buildCodeDefectSignature(defects, keys, fails);
  const pendingKeys = sortedKeys(review?.pendingBugVerification);
  if (pendingKeys.length) return 'pending:' + pendingKeys.join('|');
  return fails.length ? `fail:${fails.join('|')}` : `review:${review?.verdict || 'incomplete'}`;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function versionBindingFields(source, fallbackCommit, fallbackHash) {
  const candidateCommit = nonEmptyString(source?.candidateCommit) ?? nonEmptyString(fallbackCommit);
  const sourceHash = nonEmptyString(source?.sourceHash) ?? nonEmptyString(fallbackHash);
  return {
    ...(candidateCommit ? { candidateCommit } : {}),
    ...(sourceHash ? { sourceHash } : {}),
  };
}

function buildSelfCheckRecord(lastSelf, version = null) {
  if (!lastSelf) return null;
  const tests = lastSelf.tests ?? {};
  return {
    ok: Boolean(lastSelf.ok),
    testsPassed: tests.passed ?? 0,
    testsFailed: tests.failed ?? 0,
    cases: tests.cases ?? [],
    failures: tests.failures ?? [],
    skipped: Boolean(tests.skipped),
    notRun: tests.skippedCount ?? 0,
    smokeOk: Boolean(lastSelf.smoke?.ok),
    ...versionBindingFields(lastSelf, version?.candidateCommit, version?.sourceHash),
  };
}

function disputedCases(http) {
  return http?.disputed?.length ? { disputed: http.disputed } : {};
}

function buildHttpRecord(http, version = null) {
  const source = http || {};
  return {
    ...(typeof source.ok === 'boolean' ? { ok: source.ok } : {}),
    skipped: Boolean(source.skipped),
    notRun: source.notRun ?? 0,
    passed: source.passed ?? 0,
    failed: source.failed ?? 0,
    cases: source.cases ?? [],
    failures: source.failures ?? [],
    latencyStats: source.latencyStats ?? null,
    ...versionBindingFields(source, version?.candidateCommit, version?.sourceHash),
  };
}

function buildBrowserRecord(browserSuite, version = null, scripts = null) {
  const source = browserSuite || {};
  return {
    runner: source.runner,
    scriptHash: scripts?.browserHash,
    ...(typeof source.ok === 'boolean' ? { ok: source.ok } : {}),
    skipped: Boolean(source.skipped),
    notRun: source.notRun ?? 0,
    passed: source.passed ?? 0,
    failed: source.failed ?? 0,
    cases: source.cases ?? [],
    failures: source.failures ?? [],
    ...versionBindingFields(source, version?.candidateCommit, version?.sourceHash),
  };
}

function buildReviewIssues(review, blocking) {
  const advisories = Array.isArray(review?.advisories)
    ? review.advisories
    : (review?.issues ?? []).filter(item => item?.severity === 'advisory');
  return [
    ...blocking.codeDefects,
    ...blocking.verificationGaps,
    ...advisories,
  ];
}

export function buildReviewRecord(review, attemptNumber, version = null) {
  const source = review || {};
  const blocking = extractReviewBlockingIssues(source);
  const advisories = Array.isArray(source.advisories)
    ? source.advisories
    : (source.issues ?? []).filter(item => item?.severity === 'advisory');
  return {
    reviewMode: source.reviewMode ?? 'single_agent',
    seats: source.seats ?? [],
    reportArtifact: `review-report-r${attemptNumber}.md`,
    verdict: source.verdict ?? 'fail',
    routing: source.routing ?? null,
    complete: source.complete !== false,
    openBlockingIssues: source.openBlockingIssues ?? blocking.all.length,
    advisoryCount: advisories.length,
    metrics: source.metrics ?? null,
    ...(source.reviewScope ? { reviewScope: source.reviewScope } : {}),
    summary: source.summary ?? '',
    blockingCodeDefects: blocking.codeDefects,
    blockingVerificationGaps: blocking.verificationGaps,
    issues: buildReviewIssues(source, blocking),
    ...versionBindingFields(source, version?.candidateCommit, version?.sourceHash),
  };
}

function resolveAttemptVersions(coding, acceptance, execution) {
  const codingCommit = nonEmptyString(coding?.candidateCommit);
  const codingSourceHash = nonEmptyString(coding?.sourceHash);
  const acceptanceCommit = nonEmptyString(acceptance?.candidateCommit) ?? codingCommit;
  const executionSourceHash = nonEmptyString(execution?.sourceHash);
  const acceptanceSourceHash = nonEmptyString(acceptance?.sourceHash) ?? executionSourceHash ?? codingSourceHash;
  return {
    codingVersion: { candidateCommit: codingCommit, sourceHash: codingSourceHash },
    acceptanceVersion: { candidateCommit: acceptanceCommit, sourceHash: acceptanceSourceHash },
    executionVersion: { candidateCommit: acceptanceCommit, sourceHash: executionSourceHash ?? acceptanceSourceHash },
  };
}

function versionedHttpRecord(http, version, scripts) {
  return {
    ...buildHttpRecord(http, version),
    scriptHash: scripts?.contractHash ?? scripts?.httpHash,
    regressions: http?.regressions ?? [],
    ...disputedCases(http),
  };
}

export function buildAttemptRecord(ctx, coding, acceptance) {
  const execution = acceptance?.execution || {};
  const { codingVersion, acceptanceVersion, executionVersion } = resolveAttemptVersions(coding, acceptance, execution);
  return {
    attemptId: ctx.attemptId || `attempt-${ctx.attemptNumber || 1}`,
    status: acceptance?.status,
    routing: acceptance?.routing,
    turns: coding?.turns,
    candidateCommit: acceptanceVersion.candidateCommit,
    sourceHash: acceptanceVersion.sourceHash,
    selfCheck: buildSelfCheckRecord(ctx.lastSelf, codingVersion),
    http: versionedHttpRecord(execution.http, executionVersion, acceptance?.scripts),
    browser: buildBrowserRecord(execution.browserSuite, executionVersion, acceptance?.scripts),
    ...(execution.contractSuite ? { contract: { ...execution.contractSuite, ...versionBindingFields(execution.contractSuite, executionVersion.candidateCommit, executionVersion.sourceHash) } } : {}),
    review: buildReviewRecord(acceptance?.review, ctx.attemptNumber, acceptanceVersion),
  };
}

function hasAcceptanceVersionDrift(coding, acceptance) {
  const expectedCommit = nonEmptyString(coding?.candidateCommit);
  const expectedHash = nonEmptyString(coding?.sourceHash);
  return isVersionMismatched(acceptance, expectedCommit, expectedHash)
    || isVersionMismatched(acceptance?.execution, expectedCommit, expectedHash)
    || isVersionMismatched(acceptance?.execution?.http, expectedCommit, expectedHash)
    || isVersionMismatched(acceptance?.execution?.browserSuite, expectedCommit, expectedHash)
    || isVersionMismatched(acceptance?.review, expectedCommit, expectedHash);
}

async function settleAcceptedOutcome(ctx, coding, acceptance) {
  if (hasAcceptanceVersionDrift(coding, acceptance)) {
    await emitStageSnapshot(ctx, 'review');
    return failAcceptance(ctx, '独立验收结果与当前候选提交版本不一致，禁止进入发布阶段。', 'review');
  }
  const accepted = { ...acceptance };
  delete accepted.rounds;
  delete accepted.receipts;
  ctx.lastVerifiedCandidate = {
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    verifiedAt: new Date().toISOString(),
  };
  ctx.acceptanceStage = { ...accepted, nodeId: 'review' };
  return finishBoundary(ctx, 'review', 'release');
}

function resolveExecutionFailurePhase(exec) {
  if (exec?.http?.ok && exec?.browserSuite?.ok === false) return 'e2e_test';
  if (exec?.http?.ok === false) return 'api_test';
  return 'review';
}

function resolveStalledAcceptancePhase(acceptance) {
  const blocking = extractReviewBlockingIssues(acceptance?.review);
  if (blocking.verificationGaps.length > 0 && blocking.codeDefects.length === 0) {
    const targets = new Set(blocking.verificationGaps.map(resolveVerificationGapRetryNode));
    return targets.size === 1 && targets.has('e2e_test') ? 'e2e_test' : 'api_test';
  }
  return resolveExecutionFailurePhase(acceptance?.execution);
}

function failAcceptance(ctx, error, phase = 'acceptance') {
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'failed',
    phase,
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error,
  });
  return ctx;
}

function extractFailureLineNumber(failure, scriptName) {
  const hay = `${failure?.stack || ''}\n${failure?.message || ''}`;
  const escaped = scriptName.replace(/\./gu, '\\.');
  const fileMatch = hay.match(new RegExp(`${escaped}:(\\d+)`, 'u'));
  if (fileMatch) return Number(fileMatch[1]);
  const lineMatch = hay.match(/\bline\s+(\d+)\b/iu);
  return lineMatch ? Number(lineMatch[1]) : null;
}

function extractFailureContextSnippet(scriptCode, failure, scriptName) {
  if (typeof scriptCode !== 'string' || !scriptCode.trim()) return null;
  const lines = scriptCode.split('\n');
  let center = extractFailureLineNumber(failure, scriptName);
  if (!center && failure?.name) {
    const cleanName = String(failure.name).replace(/\s*\((?:desktop|mobile)\)\s*$/u, '').trim();
    const idx = cleanName ? lines.findIndex(line => line.includes(cleanName)) : -1;
    if (idx >= 0) center = idx + 1;
  }
  if (!center || center < 1 || center > lines.length) return null;
  const start = Math.max(0, center - 8);
  const end = Math.min(lines.length, center + 8);
  const numbered = lines.slice(start, end).map((line, offset) => `${start + offset + 1}: ${line}`).join('\n');
  return numbered.slice(0, 700);
}

function enrichFailuresWithEvidence(failures, scriptCode, scriptName) {
  return (failures ?? []).slice(0, 8).map((failure, index) => {
    if (index >= 6 || !scriptCode) return failure;
    const contextSnippet = extractFailureContextSnippet(scriptCode, failure, scriptName);
    return contextSnippet ? { ...failure, readOnlyContext: contextSnippet } : failure;
  });
}

function countAcceptancePassed(acceptance) {
  const exec = acceptance?.execution;
  return (exec?.http?.passed ?? 0) + (exec?.browserSuite?.passed ?? 0);
}

export function buildReworkFeedback(attemptNumber, acceptance) {
  const execution = acceptance.execution || {};
  const scripts = acceptance.scripts || {};
  const { app, disputed } = partitionHttp(acceptance);
  const appFailures = execution.browserSuite?.applicationFailures ?? [];
  return {
    attempt: attemptNumber,
    blockingIssues: actionableDefects(acceptance, disputed).map(sanitizeReworkBlockingIssue),
    ...disputeNotice(disputed),
    protectedChecks: execution.http?.passed ?? 0,
    contract: 'Preserve the response schema and behavior already exercised by passing HTTP checks. For an API / UI field mismatch first repair the consumer or keep backwards-compatible API names. Do not edit old assertions to fit a renamed response or break existing clients. Add a real behavioral regression test.',
    httpFailures: enrichFailuresWithEvidence(app, scripts.httpTestCode, 'http.test.mjs'),
    browserFailures: enrichFailuresWithEvidence(execution.browserSuite?.failures, scripts.browserTestCode, 'browser.test.mjs'),
    ...(appFailures.length ? {
      guidance: appFailures.every(item => item.stage === 'debug')
        ? 'Playwright reported concrete user-visible defects across the executed browser journeys. Fix the application behavior cleanly based on the approved requirements and observed failure symptoms — use unambiguous, separate UI controls (e.g. separate Confirm and Cancel buttons for destructive actions) rather than fitting fragile click sequences. After editing, verify BOTH positive and negative paths of the changed interaction with `probe_browser` (do not rely on `source.includes(...)` assertions).'
        : 'Playwright captured a real browser runtime error during this journey. Fix the affected application code without weakening error reporting, and re-verify the flow with `probe_browser`.',
    } : {}),
  };
}

async function evaluateReworkOrStall(ctx, coding, acceptance) {
  const sig = defectSignature(acceptance);
  const totalPassed = countAcceptancePassed(acceptance);
  const decision = recoveryDecision(ctx, acceptance, sig, totalPassed);
  recordDecision(ctx, 'review', decision, coding, acceptance);
  await emitStageSnapshot(ctx, 'review');
  if (decision.action === 'hold_plan') return failAcceptance(ctx, decision.reason, ctx.runDesignReview === false ? 'spec' : 'design_review');
  if (['hold_cancelled', 'hold_dispute', 'hold_environment', 'hold_contract', 'hold_triage'].includes(decision.action)) {
    return failAcceptance(ctx, decision.reason, 'review');
  }
  if (decision.action === 'hold_review') {
    return failAcceptance(
      ctx,
      acceptance.error || 'Independent review incomplete: retry review after fixing missing evidence; do not regenerate code or acceptance scripts.',
      'review',
    );
  }
  if (decision.action === 'hold_tests') {
    return failAcceptance(
      ctx,
      acceptance.error || '验收用例仍有阻塞问题，已保留候选版本。请从失败的测试节点继续。',
      resolveStalledAcceptancePhase(acceptance),
    );
  }
  if (decision.action === 'stop_oscillation') {
    return failAcceptance(ctx, `Oscillating blocker cycle detected (A->B->A): ${decision.reason} (${sig}).`);
  }
  if (decision.action === 'stop_repeated') {
    return failAcceptance(ctx, `Stalled: identical blocking defects repeated across 2 consecutive attempts (${sig}).`);
  }
  if (decision.action === 'hold_budget') return ctx;
  ctx.lastDefectSig = sig;
  ctx.lastAcceptancePassed = totalPassed;
  ctx.previousFiles = coding.files;
  ctx.previousCommit = coding.candidateCommit;
  ctx.previousWorkspace = coding.workspace;
  // A mixed finding must not give a repaired implementation a fresh suite.
  // Replay the same contract first. Test-only corrections can then be reviewed
  // against concrete failures on the new candidate.
  ctx.previousScripts = retainReviewGaps(acceptance.scripts, ctx.attempts);
  ctx.reworkFeedback = buildReworkFeedback(ctx.attemptNumber, acceptance);
  if (ctx.blockerLedger?.length) {
    ctx.reworkFeedback.blockerHistory = ctx.blockerLedger.slice(-6);
  }
  if (ctx.previousScripts?.reviewGaps) ctx.reworkFeedback.reviewGaps = ctx.previousScripts.reviewGaps;
  return ctx;
}

function acceptanceScope(ctx) {
  return {
    stackProfile: ctx.stackProfile ?? null,
    reviewPrefix: ctx.gfResume?.reviewPrefix,
    requirements: ctx.effectiveRequirements,
    nodeNotes: ctx.nodeNotes,
    spec: ctx.specResult.spec,
    requirementCoverage: ctx.requirementCoverage ?? null,
    prd: ctx.meetingResult?.prd ?? null,
    requirementsBaseline: requirementsContext(ctx.meetingResult),
    ...verificationScope(ctx),
  };
}

function boundaryFailure(stage) {
  const execution = stage.execution;
  if (!execution) return '独立验收缺少执行记录。';
  const suite = stage.nodeId === 'api_test' ? execution.http : execution.browserSuite;
  if (suite?.ok && execution.sourceUnchanged !== false && execution.terminationConfirmed !== false) return null;
  return suite?.failures?.[0]?.message || suite?.error || '独立验收未通过，已按首错策略停止。';
}

async function onAcceptanceBoundary(ctx, stage) {
  ctx.httpDraft = null;
  ctx.acceptanceStage = stage;
  const failure = ctx.stagePolicy?.failFast && boundaryFailure(stage);
  if (failure) {
    await emitStageSnapshot(ctx, stage.nodeId);
    failAcceptance(ctx, failure, stage.nodeId);
    return true;
  }
  const next = stage.nodeId === 'api_test' ? 'e2e_test' : 'review';
  await finishBoundary(ctx, stage.nodeId, next);
  return Boolean(ctx.terminalResult);
}

function settleAttempt(ctx, coding, acceptance, attemptNumber) {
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
    return settleAcceptedOutcome(ctx, coding, acceptance);
  }
  // Preserve failed Review findings and receipts, leaving the last verified
  // boundary intact. A failure is never an accepted Review for release.
  if (ctx.stagePolicy?.failFast) return failAcceptance(ctx, acceptance.error || acceptance.review?.summary || '独立评审未通过。', 'review');
  return evaluateReworkOrStall(ctx, coding, acceptance);
}

function verifiedStageSuites(ctx, coding) {
  if (!ctx.stageState || ctx.stageState.status !== 'completed') return null;
  if (ctx.stageState.stable?.digest !== coding.sourceHash) return null;
  const suites = (ctx.stageState.stages ?? []).map(s => s.suite).filter(s => s?.httpTestCode);
  return suites.length ? suites : null;
}

function passedDiffStage(stage) {
  const diff = stage?.qa?.diffReview;
  return Boolean(stage?.status === 'passed' && diff?.verdict === 'pass' && stage.candidate?.digest === diff.digest);
}

function stageReviewedBaseline(ctx, coding) {
  const state = ctx.stageState;
  if (state?.status !== 'completed' || state.stable?.digest !== coding.sourceHash) return null;
  const stages = (state.stages ?? []).slice(0, -1).reverse();
  const matched = stages.find(passedDiffStage);
  if (!matched) return null;
  try {
    return { stageId: matched.id, commit: matched.candidate.commit, files: openTree(state, matched.candidate.digest) };
  } catch {
    return null;
  }
}

function buildAcceptanceLlm(ctx, coding) {
  const reviewNative = Boolean(ctx.guardedLlm('review', undefined, { nodeId: 'review', files: coding.files, commit: coding.candidateCommit }).nativeAgent);
  const verificationNative = Boolean(ctx.guardedLlm('verification', undefined, { nodeId: 'api_test', files: coding.files, commit: coding.candidateCommit }).nativeAgent);
  return {
    nativeAgent: reviewNative,
    verificationNative,
    async chat(opts) {
      const role = opts.role || 'verification';
      const nodeId = role === 'review' ? 'review' : opts.verificationNodeId ?? 'api_test';
      return ctx.guardedLlm(role, undefined, { nodeId, files: coding.files, commit: coding.candidateCommit }).chat(opts);
    },
  };
}

function verifiedPreAuthoredBrowser(ctx, coding) {
  const pre = ctx.preAuthoredBrowser;
  if (!pre?.browserTestCode) return null;
  if (pre.sourceHash !== coding.sourceHash || pre.candidateCommit !== coding.candidateCommit) return null;
  return pre;
}

function stageAcceptanceExtras(ctx, coding, llm) {
  const stageSuites = verifiedStageSuites(ctx, coding);
  const reuseStageHttp = Boolean(stageSuites && (['source', 'focused_roundtable'].includes(ctx.strategy?.intake) || llm.verificationNative));
  const preAuthoredBrowser = verifiedPreAuthoredBrowser(ctx, coding);
  return {
    stageSuites,
    reuseStageHttp,
    stageReviewedBaseline: stageReviewedBaseline(ctx, coding),
    preAuthoredBrowser,
    parallelApiAndE2e: Boolean(llm.verificationNative && !ctx.stagePolicy?.failFast && !preAuthoredBrowser),
  };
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
    const llm = buildAcceptanceLlm(ctx, coding);
    const acceptance = await runAgenticAcceptance({
      llm,
      ...acceptanceScope(ctx),
      ...stageAcceptanceExtras(ctx, coding, llm),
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
      followNewFailures: !ctx.stagePolicy?.failFast && ctx.budgetOverrides?.maxTestRoundsPerCandidate == null,
      failFast: ctx.stagePolicy?.failFast === true,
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
      onAcceptanceBoundary: stage => onAcceptanceBoundary(ctx, stage),
      previousScripts: ctx.previousScripts,
      previousAttempt: ctx.attempts.at(-1),
      resumeE2E: ctx.resumeE2E,
      attempt: attemptNumber,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
      reviewDataDir: ctx.reviewDataDir ?? ctx.rootDir,
      reviewIdentity: {
        runId: ctx.runId || ctx.rootDir,
        parentRunId: ctx.parentRunId ?? null,
        reviewId: `${ctx.runId || ctx.rootDir}/${coding.candidateCommit}/${attemptNumber}`,
      },
      reworkMs: attemptNumber > 1 ? (ctx.lastCodingDurationMs ?? null) : null,
      onProgress: detail => ctx.onProgress({ phase: 'acceptance', attempt: attemptNumber, ...detail }),
    });

    return settleAttempt(ctx, coding, acceptance, attemptNumber);
  },
};
