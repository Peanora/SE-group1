import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { computeProfileBudget, resolveProjectProfile } from '../../runtime/project-profile.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { createPipelineTracer, digestText } from '../context.mjs';
import { cleanupWorkspace } from '../coder.mjs';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { hydrateSnapshotReports, offloadSnapshotReports } from '../delivery/checkpoint-artifacts.mjs';
import { buildExecutiveSummaryReport, buildIntegrationTestReport } from '../reports.mjs';
import { assessTaskComplexity, combineDeliveryRequirements } from '../complexity-router.mjs';

export const AGENTIC_BUDGET = Object.freeze({
  maxSpecCalls: 6,
  maxCodeAttempts: 3,
  maxCoderTurnsPerAttempt: 26,
  maxTestRoundsPerCandidate: 2,
  maxTotalCalls: 80,
  timeoutMs: 1_800_000,
});

export const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

/**
 * @typedef {Object} DeliveryOptions
 * @property {string} [projectId]
 * @property {string} [runId]
 * @property {string} requirements
 * @property {string} [workflowTemplate]
 * @property {Object|null} [workflowGraph]
 * @property {string[]} [approvedGates]
 * @property {boolean} [requirePrdApproval]
 * @property {Object|null} [resumeFrom]
 * @property {Array<{path: string, content: string}>} [initialFiles]
 * @property {string|null} [iterationFeedback]
 * @property {string|null} [parentRunId]
 * @property {Object|null} [regressionBaseline]
 * @property {string|Object|null} [projectProfile]
 * @property {string|null} [complexityTrack]
 * @property {string} [executionMode]
 * @property {string|null} [previousDeliveryCommit]
 * @property {(role: string) => { chat: Function, specApiContractVersion?: number }} llmForRole
 * @property {string} rootDir
 * @property {string} [acceptancePersistenceDir]
 * @property {string|null} [executable]
 * @property {boolean} [useSandbox]
 * @property {boolean} [targetedReviewClosure]
 * @property {Function} [startRuntime]
 * @property {Function} [launchBrowser]
 * @property {Function|null} [runTests]
 * @property {boolean} [runBrowser]
 * @property {boolean} [parallelReviewSeats]
 * @property {boolean|null} [enableRequirementsMeeting]
 * @property {boolean} [verifyArchive]
 * @property {boolean} [coldStartCheck]
 * @property {Object} [budget]
 * @property {AbortSignal} [signal]
 * @property {(() => boolean)|null} [isPauseRequested]
 * @property {((stageId: string, snapshot: Object) => Promise<void>|void)|null} [onStageSnapshot]
 * @property {((checkpoint: Object) => void)|null} [onCheckpoint]
 * @property {(event: Object) => void} [onProgress]
 */

/**
 * @typedef {Object} DeliveryNodeHandler
 * @property {string} id
 * @property {(ctx: Object) => boolean} shouldRun
 * @property {(ctx: Object) => Promise<Object>|Object} run
 * @property {(ctx: Object) => Promise<Object>|Object} [onSkip]
 */

function resolveBudgetOverrides(options) {
  const effectiveMaxAttempts = Number.isInteger(options.workflowGraph?.maxReworkRounds)
    ? Math.max(1, Math.min(5, options.workflowGraph.maxReworkRounds))
    : undefined;
  return {
    ...(options.budget ?? {}),
    ...(effectiveMaxAttempts ? { maxCodeAttempts: effectiveMaxAttempts } : {}),
  };
}

export function applyTaskPlanBudgetScaling(ctx, taskPlan) {
  const taskCount = Array.isArray(taskPlan?.tasks) ? taskPlan.tasks.length : 0;
  if (!taskCount || !ctx?.projectProfile) return ctx?.limits;
  const scaled = computeProfileBudget(ctx.projectProfile, {
    taskCount,
    overrides: ctx.budgetOverrides ?? null,
  });
  if (scaled.timeoutMs !== ctx.limits.timeoutMs) {
    clearTimeout(ctx.timer);
    ctx.timer = scheduleDeliveryTimeout(ctx.controller, scaled.timeoutMs - (Date.now() - ctx.startedAt));
  }
  ctx.limits = scaled;
  return ctx.limits;
}

function buildInitialReworkFeedback(trimmedIteration, parentRunId, resumeFrom = null) {
  const retryFeedback = typeof resumeFrom?.retryFeedback === 'string' && resumeFrom.retryFeedback.trim()
    ? resumeFrom.retryFeedback.trim()
    : null;
  if (retryFeedback && resumeFrom?.retryTarget === 'coding') {
    return {
      mode: 'node_retry',
      retryTarget: 'coding',
      instructions: retryFeedback,
      ...(trimmedIteration ? { iterationFeedback: trimmedIteration, parentRunId } : {}),
      guidance: 'Apply the single-node retry instructions carefully, run run_self_check, and call finish.',
    };
  }
  if (!trimmedIteration) return null;
  return {
    mode: 'user_iteration',
    parentRunId,
    instructions: trimmedIteration,
    guidance: 'The workspace is pre-populated with the previously accepted application source files. Preserve all working features unless modified by the user, apply targeted edit_file/write_file updates to fulfill every requested improvement, update tests/app.test.mjs, run run_self_check and probe_browser, then finish.',
  };
}

function normalizeRegressionBaseline(rawBaseline, initialFiles, trimmedIteration) {
  if (rawBaseline && typeof rawBaseline === 'object') {
    const unitTests = Array.isArray(rawBaseline.unitTests)
      ? rawBaseline.unitTests.filter(f => f && typeof f.path === 'string' && typeof f.content === 'string')
      : [];
    const httpTestCode = typeof rawBaseline.httpTestCode === 'string' && rawBaseline.httpTestCode.trim()
      ? rawBaseline.httpTestCode
      : null;
    const browserTestCode = typeof rawBaseline.browserTestCode === 'string' && rawBaseline.browserTestCode.trim()
      ? rawBaseline.browserTestCode
      : null;
    const hasAny = unitTests.length > 0 || Boolean(httpTestCode) || Boolean(browserTestCode);
    return { status: hasAny ? 'locked' : 'not_provided', unitTests, httpTestCode, browserTestCode };
  }
  if (!trimmedIteration) return null;
  const unitTests = (initialFiles || [])
    .filter(f => /^tests\/.+\.test\.mjs$/u.test(f.path))
    .map(f => ({ path: f.path, content: f.content }));
  return {
    status: unitTests.length > 0 ? 'locked' : 'not_provided',
    unitTests,
    httpTestCode: null,
    browserTestCode: null,
  };
}

function createGuardedLlmFactory(ctx) {
  return role => {
    const base = ctx.llmForRole(role);
    return {
      stopOnFirstFailure: ctx.stopOnFirstFailure,
      ...(role === 'spec' ? { specApiContractVersion: base.specApiContractVersion } : {}),
      ...(role === 'engineering' ? { planningPolicy: ctx.taskPlan?.planningPolicy ?? base.planningPolicy } : {}),
      async chat(opts) {
        if (ctx.totalCalls >= ctx.limits.maxTotalCalls) {
          throw Object.assign(
            new Error(`Exceeded delivery call budget (${ctx.limits.maxTotalCalls}).`),
            { code: 'budget_exceeded' },
          );
        }
        ctx.combinedSignal.throwIfAborted();
        ctx.totalCalls += 1;
        const signal = opts.signal ? AbortSignal.any([opts.signal, ctx.combinedSignal]) : ctx.combinedSignal;
        let res;
        try {
          res = await base.chat({ ...opts, signal });
        } catch (error) {
          if (ctx.stopOnFirstFailure) ctx.controller.abort(error);
          throw error;
        }
        const receipt = res.receipt && { phase: ctx.activeNodeId, ...res.receipt, ...ctx.receiptBinding };
        if (receipt) ctx.allReceipts.push(receipt);
        if (ctx.stopOnFirstFailure && (res.finishReason === 'length' || receipt?.finishReason === 'length')) {
          const error = new Error('Truncated model response for ' + opts.purpose + ' (finishReason=length).');
          ctx.controller.abort(error);
          throw error;
        }
        return receipt ? { ...res, receipt } : res;
      },
    };
  };
}

function scheduleDeliveryTimeout(controller, timeoutMs) {
  return setTimeout(() => controller.abort(new Error('delivery_timeout')), Math.max(0, timeoutMs));
}

function createAbortBundle(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = scheduleDeliveryTimeout(controller, timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  return { controller, timer, onAbort, combinedSignal: controller.signal };
}

function resolveWorkflowFlags(options, template) {
  const graphNodeById = new Map((options.workflowGraph?.nodes || []).map(n => [n.id, n]));
  const nodeEnabled = (id, fallback) => (
    graphNodeById.has(id) ? graphNodeById.get(id).enabled !== false : fallback
  );
  const approvedGateSet = new Set(Array.isArray(options.approvedGates) ? options.approvedGates : []);
  const needsHumanGate = id => Boolean(graphNodeById.get(id)?.requireHumanApproval && !approvedGateSet.has(id));
  const prdGateEnabled = Boolean(options.requirePrdApproval || needsHumanGate('meeting'));
  const runMeeting = options.enableRequirementsMeeting
    ?? (nodeEnabled('meeting', template === 'standard') || prdGateEnabled);
  const runDesignReview = nodeEnabled('design_review', template === 'standard');
  const runPlanning = nodeEnabled('planning', true);
  const runApiTest = nodeEnabled('api_test', true);
  const runE2eTest = (options.runBrowser ?? true) && nodeEnabled('e2e_test', true);
  const runReview = nodeEnabled('review', true);
  return {
    graphNodeById, nodeEnabled, approvedGateSet, needsHumanGate, prdGateEnabled, runMeeting, runDesignReview,
    runPlanning, runApiTest, runE2eTest, runBrowser: runE2eTest, runReview,
  };
}

function resolveExecutionConfig(options) {
  const executable = options.executable === undefined ? defaultSandboxExecutable() : options.executable;
  return {
    executable,
    useSandbox: options.useSandbox ?? Boolean(executable),
    startRuntime: options.startRuntime ?? startWebRuntime,
    launchBrowser: options.launchBrowser,
    runTests: options.runTests ?? null,
    parallelReviewSeats: options.parallelReviewSeats,
    verifyArchive: options.verifyArchive ?? true,
    coldStartCheck: options.coldStartCheck ?? Boolean(executable),
    codingPersistenceDir: options.acceptancePersistenceDir ?? options.rootDir,
  };
}

export function resolveDeliveryRouting(options, template) {
  const trimmedIteration = typeof options.iterationFeedback === 'string' && options.iterationFeedback.trim()
    ? options.iterationFeedback.trim()
    : null;
  const effectiveRequirements = trimmedIteration
    ? combineDeliveryRequirements(options.requirements, trimmedIteration)
    : options.requirements;
  const requestedProfile = options.projectProfile == null ? null : resolveProjectProfile(options.projectProfile).id;
  const complexityAssessment = assessTaskComplexity(effectiveRequirements, {
    executionMode: options.executionMode ?? 'greenfield',
    iterationFeedback: trimmedIteration,
    requestedProfile,
    requestedTrack: options.complexityTrack ?? null,
    workflowTemplate: template,
  });
  const projectProfile = resolveProjectProfile(complexityAssessment.profileId);
  const budgetOverrides = resolveBudgetOverrides(options);
  const limits = computeProfileBudget(projectProfile, { overrides: budgetOverrides });
  return { trimmedIteration, effectiveRequirements, complexityAssessment, projectProfile, budgetOverrides, limits };
}

export function collectRoutingFields({ complexityAssessment, limits, actualCodingMode, specResult, taskPlan }) {
  if (!complexityAssessment || !limits) return {};
  const { maxTotalCalls, maxCoderTurnsPerAttempt, maxCodeAttempts, timeoutMs } = limits;
  return {
    complexityAssessment,
    executionTrack: complexityAssessment.selectedTier,
    codingMode: specResult?.spec?.sliceOutline || taskPlan?.planningPolicy === 'vertical_slices' ? 'vertical_slices' : complexityAssessment.codingMode,
    ...(actualCodingMode && { actualCodingMode }),
    budgetLimits: { maxTotalCalls, maxCoderTurnsPerAttempt, maxCodeAttempts, timeoutMs },
  };
}

function resolveResumeState(options, effectiveRequirements) {
  const resumeFrom = options.resumeFrom ?? null;
  if (!resumeFrom) {
    return {
      resumeFrom: null,
      allReceipts: [],
      gfResume: null,
      priorDurationMs: 0,
      priorNodeTraces: null,
      priorArtifacts: null,
    };
  }
  const allReceipts = Array.isArray(resumeFrom.priorReceipts) ? [...resumeFrom.priorReceipts] : [];
  const priorArtifacts = resumeFrom.priorArtifacts ?? [];
  const gfResume = resumeFrom.mode === 'resume_greenfield_gate'
    ? hydrateSnapshotReports(resumeFrom.greenfieldSnapshot ?? {}, priorArtifacts, effectiveRequirements)
    : null;
  const meetingResult = hydrateSnapshotReports({ meetingResult: resumeFrom.meetingResult }, priorArtifacts).meetingResult;
  const priorDurationMs = Number.isFinite(resumeFrom.priorDurationMs) ? Math.max(0, resumeFrom.priorDurationMs) : 0;
  return {
    resumeFrom: { ...resumeFrom, meetingResult },
    allReceipts,
    gfResume,
    priorDurationMs,
    priorNodeTraces: resumeFrom.priorNodeTraces ?? null,
    priorArtifacts,
  };
}

function resolveContextHooks(options) {
  return {
    isPauseRequested: options.isPauseRequested ?? null,
    onStageSnapshot: options.onStageSnapshot ?? null,
    onCheckpoint: options.onCheckpoint ?? null,
    onProgress: options.onProgress ?? (() => {}),
  };
}

function restoreAcceptanceFields(snap) {
  return {
    reworkPlan: snap.reworkPlan ?? null,
    resumedAcceptanceSnapshot: snap.acceptanceSnapshot ?? null,
    acceptanceBlockedState: snap.acceptanceBlockedState ?? null,
    persistedFragments: snap.persistedFragments ?? [],
    fragmentStore: snap.fragmentStore ?? snap.acceptanceBlockedState?.fragmentStore ?? {},
    coverageBaseline: snap.coverageBaseline ?? null,
  };
}

function restoreDesignReviewFields(snap) {
  return {
    designReview: snap.designReview ?? null,
    designBaseline: snap.designBaseline ?? snap.designReview?.baseline ?? null,
    invalidatedDesignReviews: snap.invalidatedDesignReviews ?? [],
    testCases: snap.testCases ?? snap.designReview?.testPlan?.testCases ?? [],
    riskRegister: snap.riskRegister ?? null,
  };
}

function restoreResumeStateFields(gfResume) {
  const snap = gfResume || {};
  return {
    actualCodingMode: snap.actualCodingMode,
    codingRecoveryRetries: snap.codingRecoveryRetries ?? 0,
    attempts: Array.isArray(snap.attempts) ? structuredClone(snap.attempts) : [],
    meetingResult: snap.meetingResult ?? null,
    specResult: snap.specResult ?? null,
    ...restoreDesignReviewFields(snap),
    changeImpact: snap.changeImpact ?? null,
    lastRegressionCheck: snap.regressionCheck ?? null,
    resumedCodingSnapshot: snap.codingSnapshot ?? null,
    ...restoreAcceptanceFields(snap),
    lastStaticAudit: snap.staticAudit ?? null,
    bugTracker: Array.isArray(snap.bugTracker) ? structuredClone(snap.bugTracker) : [],
  };
}

function buildInitialDeliveryState({ gfResume, initialFiles, trimmedIteration, parentRunId, resumeFrom, regressionBaseline }) {
  return {
    workspacesToClean: [],
    ...restoreResumeStateFields(gfResume),
    codingRecoveryState: gfResume?.codingRecoveryState ?? resumeFrom?.codingRecoveryState ?? null,
    taskPlan: null,
    planSchedule: null,
    scheduleMarkdown: null,
    regressionBaseline,
    estimateCalibration: null,
    estimateDeviation: null,
    rtmReport: null,
    integrationReport: null,
    pspReport: null,
    latestTaskStatuses: {},
    allLayerCommits: [],
    planReview: null,
    architectureMarkdown: null,
    tasksMarkdown: null,
    lastDefectSig: null,
    previousFiles: initialFiles,
    previousCommit: null,
    previousWorkspace: null,
    previousScripts: null,
    reworkFeedback: buildInitialReworkFeedback(trimmedIteration, parentRunId, resumeFrom),
    coderUserPreview: '',
    attemptNumber: 0,
    attemptId: '',
    lastCoding: null,
    lastAcceptance: null,
    terminalResult: null,
  };
}

/**
 * Construct the shared mutable DeliveryContext replacing loose local variables.
 * @param {DeliveryOptions} [options]
 */
export async function createDeliveryContext(options = {}) {
  const template = normalizeWorkflowTemplate(options.workflowTemplate ?? 'standard');
  const routing = resolveDeliveryRouting(options, template);
  const { trimmedIteration, effectiveRequirements, projectProfile, complexityAssessment, limits } = routing;
  const flags = resolveWorkflowFlags(options, template);
  const execConfig = resolveExecutionConfig(options);
  const initialFiles = Array.isArray(options.initialFiles) && options.initialFiles.length
    ? validateWebDeliverySources(options.initialFiles, { profile: projectProfile })
    : [];
  const resumeState = resolveResumeState(options, effectiveRequirements);
  const hooks = resolveContextHooks(options);

  await mkdir(options.rootDir, { recursive: true, mode: 0o700 });
  const abortBundle = createAbortBundle(options.signal, limits.timeoutMs);

  const tracer = createPipelineTracer({
    initialNodeTraces: resumeState.priorNodeTraces,
    initialArtifacts: resumeState.priorArtifacts,
    onUpdate: ({ nodeTraces, artifacts }) => {
      hooks.onProgress({ phase: 'trace_update', workflowTemplate: template, nodeTraces, artifacts });
    },
  });

  const parentRunId = typeof options.parentRunId === 'string' && options.parentRunId.trim()
    ? options.parentRunId.trim()
    : null;
  const previousDeliveryCommit = typeof options.previousDeliveryCommit === 'string' && options.previousDeliveryCommit.trim()
    ? options.previousDeliveryCommit.trim()
    : null;
  const regressionBaseline = normalizeRegressionBaseline(options.regressionBaseline, initialFiles, trimmedIteration);
  const localAcceptanceDir = options.acceptancePersistenceDir ? null : path.join(options.rootDir, 'agentic-acceptance-' + randomUUID());
  const ctx = {
    projectId: options.projectId ?? 'project',
    runId: options.runId ?? randomUUID(),
    requirements: options.requirements,
    effectiveRequirements,
    trimmedIteration,
    reqHash: digestText(effectiveRequirements),
    parentRunId,
    previousDeliveryCommit,
    template,
    projectProfile,
    complexityAssessment,
    executionTrack: complexityAssessment.selectedTier,
    codingMode: complexityAssessment.codingMode,
    enableParallelSubWorkflows: complexityAssessment.enableParallelSubWorkflows,
    useLayeredCoding: complexityAssessment.useLayeredCoding,
    maxParallelWorkers: options.maxParallelWorkers,
    budgetOverrides: routing.budgetOverrides,
    workflowGraph: options.workflowGraph ?? null,
    targetedReviewClosure: options.targetedReviewClosure === true,
    acceptanceScope: options.acceptanceScope,
    stopOnFirstFailure: options.stopOnFirstFailure === true,
    ...flags,
    ...execConfig,
    rootDir: options.rootDir,
    acceptancePersistenceDir: options.acceptancePersistenceDir ?? localAcceptanceDir,
    localAcceptanceDir,
    estimateHistoryDir: options.estimateHistoryDir ?? options.rootDir,
    llmForRole: options.llmForRole,
    limits,
    startedAt: Date.now(),
    priorDurationMs: resumeState.priorDurationMs,
    signal: options.signal,
    ...abortBundle,
    resumeFrom: resumeState.resumeFrom,
    gfResume: resumeState.gfResume,
    ...hooks,
    allReceipts: resumeState.allReceipts,
    totalCalls: resumeState.allReceipts.length,
    tracer,
    ...buildInitialDeliveryState({
      gfResume: resumeState.gfResume,
      initialFiles,
      trimmedIteration,
      parentRunId,
      resumeFrom: resumeState.resumeFrom,
      regressionBaseline,
    }),
  };
  ctx.guardedLlm = createGuardedLlmFactory(ctx);
  return ctx;
}

function buildSerializableCodingSnapshot(coding) {
  if (!coding || coding.status !== 'completed') return null;
  return {
    status: coding.status,
    files: coding.files,
    candidateCommit: coding.candidateCommit,
    sourceHash: coding.sourceHash,
    shellHash: coding.shellHash,
    summary: coding.summary ?? '',
    turns: coding.turns ?? 0,
    selfChecks: coding.selfChecks ?? [],
    layerCommits: coding.layerCommits ?? [],
    probeStates: coding.probeStates ?? [],
    ...(coding.sliceTests && { sliceTests: coding.sliceTests }),
    ...(coding.sliceRevision && { sliceRevision: coding.sliceRevision }),
    taskStatuses: coding.taskStatuses ?? {},
    taskLedger: coding.taskLedger ?? {},
  };
}

function buildSerializableAcceptanceSnapshot(acceptance) {
  if (!acceptance) return null;
  return {
    status: acceptance.status,
    routing: acceptance.routing,
    candidateCommit: acceptance.candidateCommit,
    sourceHash: acceptance.sourceHash,
    scripts: acceptance.scripts,
    ...(acceptance.frozenChecks && { frozenChecks: acceptance.frozenChecks }),
    execution: acceptance.execution,
    review: acceptance.review,
    evidenceIndex: acceptance.evidenceIndex ?? null,
    reportMarkdown: acceptance.reportMarkdown ?? null,
  };
}

function captureCodingState(ctx) {
  return {
    codingSnapshot: buildSerializableCodingSnapshot(ctx.lastCoding),
    actualCodingMode: ctx.actualCodingMode,
    codingRecoveryRetries: ctx.codingRecoveryRetries ?? 0,
    codingRecoveryState: ctx.codingRecoveryState ?? null,
    taskLedger: ctx.lastCoding?.taskLedger ?? ctx.codingRecoveryState?.taskLedger ?? null,
    staticAudit: ctx.lastStaticAudit ?? null,
    regressionCheck: ctx.lastRegressionCheck ?? null,
  };
}

export function captureStageSnapshot(ctx) {
  return offloadSnapshotReports({
    meetingResult: ctx.meetingResult,
    specResult: ctx.specResult,
    taskPlan: ctx.taskPlan,
    planSchedule: ctx.planSchedule,
    scheduleMarkdown: ctx.scheduleMarkdown,
    architectureMarkdown: ctx.architectureMarkdown,
    tasksMarkdown: ctx.tasksMarkdown,
    planReview: ctx.planReview,
    designReview: ctx.designReview,
    designBaseline: ctx.designBaseline ?? null,
    invalidatedDesignReviews: ctx.invalidatedDesignReviews ?? [],
    testCases: ctx.testCases ?? [],
    riskRegister: ctx.riskRegister ?? null,
    changeImpact: ctx.changeImpact ?? null,
    ...captureCodingState(ctx),
    acceptanceSnapshot: buildSerializableAcceptanceSnapshot(ctx.lastAcceptance),
    reworkPlan: ctx.reworkPlan,
    acceptanceBlockedState: ctx.acceptanceBlockedState ?? null,
    persistedFragments: ctx.persistedFragments ?? [],
    fragmentStore: ctx.fragmentStore ?? {},
    coverageBaseline: ctx.coverageBaseline ?? null,
    bugTracker: ctx.bugTracker ?? [],
    attempts: ctx.attempts ?? [],
  }, ctx.tracer.listArtifacts());
}

export async function emitStageSnapshot(ctx, stageId) {
  if (typeof ctx.onStageSnapshot !== 'function') return;
  try {
    await Promise.resolve(ctx.onStageSnapshot(stageId, {
      ...collectRoutingFields(ctx),
      greenfieldSnapshot: captureStageSnapshot(ctx),
      priorReceipts: ctx.allReceipts,
      priorDurationMs: ctx.priorDurationMs + (Date.now() - ctx.startedAt),
      priorNodeTraces: ctx.tracer.snapshot(),
      priorArtifacts: ctx.tracer.listArtifacts(),
    }));
  } catch (err) {
    if (ctx.reworkPlan) throw err;
    ctx.tracer.log(stageId, 'warn', 'stage_snapshot_failed', `阶段检查点持久化失败：${err?.message || 'unknown error'}`);
  }
}

function serializeRegressionSummary(ctx) {
  const baseline = ctx.regressionBaseline;
  return {
    changeImpact: ctx.changeImpact ?? null,
    regressionBaseline: baseline
      ? {
        status: baseline.status,
        unitTestCount: baseline.unitTests.length,
        hasHttpScript: Boolean(baseline.httpTestCode),
        hasBrowserScript: Boolean(baseline.browserTestCode),
      }
      : null,
    regressionCheck: ctx.lastRegressionCheck ?? null,
    regressionDetected: Boolean(ctx.lastRegressionCheck?.regressionDetected),
  };
}

function summarizeDeliveryUsage(ctx) {
  const usage = summarizeReceipts(ctx.allReceipts);
  const unreceiptedCalls = Math.max(0, (ctx.totalCalls ?? usage.calls) - usage.calls);
  usage.calls += unreceiptedCalls;
  usage.unknownUsageCalls += unreceiptedCalls;
  return usage;
}

function collectPlanningEvidence(ctx) {
  return {
    meeting: ctx.meetingResult ? {
      ...(ctx.meetingResult.mode === 'source' && { mode: 'source', sourceHash: ctx.meetingResult.baseline.sourceHash }),
      round: ctx.meetingResult.round ?? 1, prd: ctx.meetingResult.prd, prdHash: ctx.meetingResult.prdHash,
      seats: ctx.meetingResult.seatOutputs, minutesMarkdown: ctx.meetingResult.minutesMarkdown, prdMarkdown: ctx.meetingResult.prdMarkdown,
    } : null,
    designBaseline: ctx.designBaseline ?? null,
    invalidatedDesignReviews: ctx.invalidatedDesignReviews ?? [],
    testCases: ctx.testCases ?? [],
    designReview: ctx.designReview ? {
      verdict: ctx.designReview.verdict, summary: ctx.designReview.summary, checklist: ctx.designReview.checklist,
      blockingFindings: ctx.designReview.blockingFindings, testPlan: ctx.designReview.testPlan, risks: ctx.designReview.risks,
      designReviewHash: ctx.designReview.designReviewHash, revisedBeforeCoding: Boolean(ctx.designReview.revisedBeforeCoding),
      incomplete: ctx.designReview.incomplete, testPlanReview: ctx.designReview.testPlanReview,
      baseline: ctx.designReview.baseline, versionSummary: ctx.designReview.versionSummary,
      invalidatedBaselines: ctx.designReview.invalidatedBaselines, revisionRound: ctx.designReview.revisionRound,
    } : null,
  };
}

const elapsedDeliveryMs = ctx => (ctx.priorDurationMs ?? 0) + (Date.now() - ctx.startedAt);

function reportedSpec(ctx) {
  const result = ctx.assembledSpec ?? ctx.specResult;
  return { spec: result?.spec ?? null, specHash: result?.specHash ?? null,
    ...(ctx.assembledSpec && { outlineHash: ctx.specResult.specHash }) };
}

export function collectDeliveryResult(ctx, extra = {}) {
  const durationMs = elapsedDeliveryMs(ctx);
  const usage = summarizeDeliveryUsage(ctx);
  if (['completed', 'conditional_passed', 'failed', 'cancelled'].includes(extra.status) && !extra.summaryArtifact) {
    registerExecutiveSummary(ctx, { ...extra, durationMs, usage });
  }
  const { summaryArtifact, ...result } = extra;
  return {
    workflowTemplate: ctx.template,
    ...collectRoutingFields(ctx),
    requirePrdApproval: ctx.prdGateEnabled,
    projectId: ctx.projectId,
    runId: ctx.runId,
    ...collectPlanningEvidence(ctx),
    ...reportedSpec(ctx),
    taskPlan: ctx.taskPlan,
    schedule: ctx.planSchedule,
    riskRegister: ctx.riskRegister
      ? {
        phase: ctx.riskRegister.phase,
        reworkRounds: ctx.riskRegister.reworkRounds,
        summary: ctx.riskRegister.summary,
        risks: ctx.riskRegister.risks,
        snapshots: ctx.riskRegister.snapshots,
      }
      : null,
    estimateDeviation: ctx.estimateDeviation ?? null,
    planReview: ctx.planReview,
    ...serializeRegressionSummary(ctx),
    staticAudit: ctx.lastStaticAudit,
    bugTracker: ctx.bugTracker,
    reworkPlan: ctx.reworkPlan,
    taskStatuses: ctx.latestTaskStatuses,
    layerCommits: ctx.allLayerCommits,
    rtm: ctx.rtmReport ? { rows: ctx.rtmReport.rows, summary: ctx.rtmReport.summary } : null,
    integrationReport: ctx.integrationReport
      ? {
        layers: ctx.integrationReport.layers,
        latencyStats: ctx.integrationReport.latencyStats,
        exitEvaluations: ctx.integrationReport.exitEvaluations,
        overallPassed: ctx.integrationReport.overallPassed,
      }
      : null,
    psp: ctx.pspReport
      ? {
        size: ctx.pspReport.size,
        effort: ctx.pspReport.effort,
        quality: ctx.pspReport.quality,
        scheduleCost: ctx.pspReport.scheduleCost,
        pipRecommendations: ctx.pspReport.pipRecommendations,
      }
      : null,
    artifacts: ctx.tracer.listArtifacts(),
    nodeTraces: ctx.tracer.snapshot(),
    attempts: ctx.attempts,
    usage,
    receipts: ctx.allReceipts,
    durationMs: summaryArtifact?.durationMs ?? durationMs,
    ...result,
  };
}

export function registerExecutiveSummary(ctx, { status, phase, releaseGate, releaseVerification, error, aborted = false,
  durationMs = elapsedDeliveryMs(ctx), usage = summarizeDeliveryUsage(ctx),
  nodeTraces = ctx.tracer.snapshot(),
} = {}) {
  const attempts = ctx.attempts ?? [];
  const integrationReport = ctx.integrationReport ?? buildIntegrationTestReport({ attempts, releaseVerification });
  const content = buildExecutiveSummaryReport({
    runId: ctx.runId, status: aborted ? 'cancelled' : status, phase, releaseGate,
    ...collectRoutingFields(ctx),
    rtmReport: ctx.rtmReport, integrationReport, pspReport: ctx.pspReport,
    attempts, bugTracker: ctx.bugTracker, usage, durationMs, nodeTraces, error,
    risks: ctx.riskRegister?.risks ?? ctx.designReview?.risks ?? [],
  });
  const artifact = ctx.tracer.registerArtifact({
    nodeId: 'release', name: 'executive-summary.md', title: '交付执行摘要', stageId: 'export', kind: 'markdown', content,
  });
  return { ...artifact, durationMs };
}

export function pauseAtSafeBoundary(ctx, nextNodeId) {
  ctx.onProgress({
    phase: 'paused',
    workflowTemplate: ctx.template,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    usage: summarizeReceipts(ctx.allReceipts),
    message: `已在节点 ${nextNodeId} 前安全暂停并保存检查点，可随时恢复执行。`,
  });
  return collectDeliveryResult(ctx, {
    status: 'paused',
    phase: nextNodeId,
    currentNodeId: nextNodeId,
    greenfieldSnapshot: captureStageSnapshot(ctx),
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: null,
  });
}

export function pauseForHumanGate(ctx, nodeId) {
  ctx.tracer.finishNode(nodeId, {
    status: 'awaiting_approval',
    summary: `节点「${nodeId}」已完成，按自定义工作流人工门禁配置暂停等待人工确认。`,
  });
  ctx.onProgress({
    phase: 'awaiting_human',
    workflowTemplate: ctx.template,
    pendingHumanNodeId: nodeId,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    usage: summarizeReceipts(ctx.allReceipts),
    message: `节点 ${nodeId} 已完成，暂停等待人工确认或提出修订意见。`,
  });
  return collectDeliveryResult(ctx, {
    status: 'awaiting_human',
    phase: 'awaiting_human',
    pendingHumanNodeId: nodeId,
    greenfieldSnapshot: captureStageSnapshot(ctx),
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: null,
  });
}

export async function cleanupDeliveryContext(ctx) {
  clearTimeout(ctx.timer);
  ctx.signal?.removeEventListener('abort', ctx.onAbort);
  if (ctx.combinedSignal.aborted) {
    if (ctx.localAcceptanceDir) ctx.workspacesToClean.push(ctx.localAcceptanceDir);
    const resumeBundle = ctx.taskPlan?.planningPolicy === 'vertical_slices' && ctx.codingRecoveryState?.candidateBundle;
    const retainedDirectory = resumeBundle ? path.dirname(resumeBundle) : null;
    const disposableBundles = (ctx.codingBundleDirs ?? []).filter(dir => dir !== retainedDirectory);
    ctx.workspacesToClean.push(path.join(ctx.rootDir, 'task-ledger.json'), ...disposableBundles);
  }
  await Promise.allSettled(ctx.workspacesToClean.map(dir => cleanupWorkspace(dir)));
}
