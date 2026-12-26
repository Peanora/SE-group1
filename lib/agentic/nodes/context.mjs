import { deliveryStrategy, resolvePreparationMode, resumeStrategy } from '../workflow/strategy.mjs';
import { selectInitialTopology } from '../workflow/topology-router.mjs';
import { normalizeStagePolicy } from '../../core/stage-policy.mjs';
import { currentTestPlan } from './verification-plan.mjs';
import { windowRecord, summarizeWindows } from '../working-set.mjs';
import { assertCheckpointProfile, checkpointProfile, freezeExecution } from '../delivery/checkpoint.mjs';
import { suiteWindow } from '../acceptance/lifecycle.mjs';
import { testInventory } from '../test-inventory.mjs';
import { controllerSandbox } from '../delivery/controller-sandbox.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { createPipelineTracer, digestText } from '../context.mjs';
import { excludedVerificationNodes } from '../workflow/evidence-policy.mjs';
import { createContextTelemetry, estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { buildDeliverySummary, stripSummaryMarkdown } from '../reports.mjs';
import { buildRunFactLedger } from '../fact-store.mjs';
import { cleanupWorkspace, DEFAULT_TURNS_PER_TASK, incrementalCoderBudget } from '../coder.mjs';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { resolveProjectProfile } from '../../stacks/registry.mjs';

export const AGENTIC_BUDGET = Object.freeze({
  maxSpecCalls: 6,
  maxPreCodingCalls: 8,
  preCodingWarnCalls: 6,
  maxCodeAttempts: 3,
  maxCoderTurnsPerAttempt: 26,
  maxCoderTurnsPerTask: DEFAULT_TURNS_PER_TASK,
  maxTestRoundsPerCandidate: 2,
  maxTotalCalls: 80,
  maxTotalInputTokens: Math.max(2_000_000, Math.min(16_000_000, Number(process.env.TASKFLOW_MAX_INPUT_TOKENS) || 2_000_000)),
  timeoutMs: Math.max(900_000, Math.min(3_600_000, Number(process.env.TASKFLOW_DELIVERY_TIMEOUT_MS) || 900_000)),
});

const PRE_CODING_PURPOSE_RE = /^(?:meeting_|design_spec|design_outline|pm_task_plan|supervisor_stage_plan|wideband_delphi|design_review_|difficulty_classification)/u;

export const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

/**
 * @typedef {Object} DeliveryOptions
 * @property {string} [projectId]
 * @property {string} [runId]
 * @property {string} requirements
 * @property {string} [workflowTemplate]
 * @property {Object|null} [workflowGraph]
 * @property {string[]} [approvedGates]
 * @property {boolean} [adaptive]
 * @property {Object|null} [stagePolicy]
 * @property {Object|null} [stageControl]
 * @property {Function|null} [stageIntent]
 * @property {string} [approach]
 * @property {string} [workflowVersionId]
 * @property {boolean} [requirePrdApproval]
 * @property {Object|null} [resumeFrom]
 * @property {Array<{path: string, content: string}>} [initialFiles]
 * @property {string|null} [iterationFeedback]
 * @property {string|null} [parentRunId]
 * @property {string|null} [previousDeliveryCommit]
 * @property {(role: string) => { chat: Function }} llmForRole
 * @property {string} rootDir
 * @property {string|null} [executable]
 * @property {boolean} [useSandbox]
 * @property {Function} [startRuntime]
 * @property {Function} [launchBrowser]
 * @property {Function|null} [runTests]
 * @property {boolean} [runBrowser]
 * @property {boolean} [parallelReviewSeats]
 * @property {boolean|null} [enableRequirementsMeeting]
 * @property {boolean} [verifyArchive]
 * @property {boolean|Function} [coldStartCheck]
 * @property {Object} [budget]
 * @property {AbortSignal} [signal]
 * @property {(() => boolean)|null} [isPauseRequested]
 * @property {((stageId: string, snapshot: Object) => Promise<void>|void)|null} [onStageSnapshot]
 * @property {((checkpoint: Object) => void)|null} [onCheckpoint]
 * @property {(index: number, receipt: Object) => void} [saveReceipt]
 * @property {(event: Object) => void} [onProgress]
 */

/**
 * @typedef {Object} DeliveryNodeHandler
 * @property {string} id
 * @property {(ctx: Object) => boolean} shouldRun
 * @property {(ctx: Object) => Promise<Object>|Object} run
 * @property {(ctx: Object) => Promise<Object>|Object} [onSkip]
 */

const HEAVY_3D_STACKS = new Set(['godot4-3d-game', 'web-canvas-game']);

function resolveDeliveryLimits(options, stackProfile = null) {
  const effectiveMaxAttempts = Number.isInteger(options.workflowGraph?.maxReworkRounds)
    ? Math.max(1, Math.min(5, options.workflowGraph.maxReworkRounds))
    : undefined;
  const heavy3d = HEAVY_3D_STACKS.has(stackProfile?.id);
  return {
    ...AGENTIC_BUDGET,
    ...(heavy3d ? {
      maxTotalInputTokens: Math.max(AGENTIC_BUDGET.maxTotalInputTokens, 10_000_000),
      timeoutMs: Math.max(AGENTIC_BUDGET.timeoutMs, 3_600_000),
    } : {}),
    ...(options.budget ?? {}),
    ...(effectiveMaxAttempts ? { maxCodeAttempts: effectiveMaxAttempts } : {}),
    ...(options.stagePolicy?.failFast ? { maxCodeAttempts: 1, maxTestRoundsPerCandidate: 1 } : {}),
  };
}

function buildInitialReworkFeedback(trimmedIteration, parentRunId) {
  if (!trimmedIteration) return null;
  return {
    mode: 'user_iteration',
    parentRunId,
    instructions: trimmedIteration,
    guidance: 'The workspace is pre-populated with the previously accepted application source files. Preserve all working features unless modified by the user, apply targeted edit_file/write_file updates to fulfill every requested improvement, update tests/app.test.mjs, run run_self_check and probe_browser, then finish.',
  };
}

function recordModelReceipt(ctx, receipt, estimatedInputTokens = null) {
  if (!receipt) return;
  const hasKnownInput = Number.isSafeInteger(receipt.inputTokens) && receipt.inputTokens >= 0;
  const stored = !hasKnownInput && !receipt.error && Number.isSafeInteger(estimatedInputTokens) && estimatedInputTokens >= 0
    ? { ...receipt, estimatedInputTokens }
    : receipt;
  ctx.allReceipts.push(stored);
  try {
    ctx.saveReceipt?.(ctx.allReceipts.length, stored);
  } catch {
    // Keep the provider response in memory. Never retry a paid request for a
    // local I/O failure. The next complete checkpoint will include this call.
    ctx.tracer.log('intake', 'warn', 'usage_journal_failed', '本次模型用量暂存于内存，将随下一个检查点保存。');
  }
}

function extractSystemPrefix(opts) {
  const first = Array.isArray(opts?.messages) ? opts.messages[0] : null;
  if (first?.role !== 'system' || !first.content) return { hash: null, tokens: 0 };
  const text = String(first.content);
  return { hash: digestText(text), tokens: estimateTokens(text) };
}

function buildCallTelemetryEntry(opts, receipt, estimatedInputTokens) {
  const prefix = extractSystemPrefix(opts);
  const purpose = opts?.purpose || 'chat';
  return {
    purpose,
    estimatedInputTokens,
    native: receipt?.executor === 'native' || receipt?.transport === 'codex-app-server',
    peakContextTokens: receipt?.peakContextTokens,
    actualInputTokens: receipt?.inputTokens ?? null,
    cachedInputTokens: receipt?.cachedInputTokens ?? null,
    compacted: Boolean(opts?._compacted),
    sharded: /_shard_\d+$/u.test(purpose),
    systemPrefixHash: prefix.hash,
    systemPrefixTokens: prefix.tokens,
  };
}

function reserveLocalCallTime(ctx, timeoutMs) {
  if (!timeoutMs || ctx.budgetOverrides.timeoutMs != null) return;
  // Preserve the normal delivery window after a long local CLI invocation.
  const elapsed = Date.now() - ctx.startedAt;
  const remaining = timeoutMs + AGENTIC_BUDGET.timeoutMs;
  if (elapsed + remaining <= ctx.limits.timeoutMs) return;
  ctx.limits.timeoutMs = elapsed + remaining;
  clearTimeout(ctx.timer);
  ctx.timer = deliveryTimer(ctx.controller, remaining);
}

function withWindow(receipt, raw) {
  const contextWindow = windowRecord(raw);
  return contextWindow && receipt ? { ...receipt, contextWindow } : receipt;
}

function reserveModelInput(ctx, opts) {
  const estimatedInputTokens = estimateMessagesTokens(opts?.messages, opts?.tools);
  const explicitCap = ctx.budgetOverrides?.maxTotalInputTokens != null ? ctx.limits?.maxTotalInputTokens : 0;
  const reservation = ctx.contextTelemetry?.reserveInputBudget(estimatedInputTokens, explicitCap) ?? null;
  return { reservation, estimatedInputTokens };
}

function recordModelError(ctx, opts, signal, err, reservation, estimatedInputTokens, tracked) {
  recordModelReceipt(ctx, tracked(err?.receipt));
  if (ctx.stagePolicy?.failFast && !signal.aborted) {
    ctx.firstStageError ??= err;
    ctx.controller.abort(ctx.firstStageError);
  }
  const failedEntry = err?.receipt ? buildCallTelemetryEntry(opts, err.receipt, estimatedInputTokens) : null;
  ctx.contextTelemetry?.releaseReservation(reservation, failedEntry);
}

function enforcePreCodingBudget(ctx, opts) {
  if (!PRE_CODING_PURPOSE_RE.test(String(opts?.purpose || ''))) return;
  const enforce = ctx.preparationMode === 'efficient' || ctx.budgetOverrides?.maxPreCodingCalls != null;
  if (!enforce) return;
  const maxPre = Number(ctx.limits.maxPreCodingCalls ?? AGENTIC_BUDGET.maxPreCodingCalls);
  const warnPre = Number(ctx.limits.preCodingWarnCalls ?? AGENTIC_BUDGET.preCodingWarnCalls);
  if (maxPre > 0 && ctx.preCodingCalls >= maxPre) {
    throw Object.assign(
      new Error(`编码前准备调用已达上限（${maxPre} 次），已提前阻断避免消耗过多额度。请检查规格/评审阻塞项或显式调整预算后继续。`),
      { code: 'pre_coding_budget_exceeded' },
    );
  }
  ctx.preCodingCalls += 1;
  if (warnPre > 0 && ctx.preCodingCalls === warnPre) {
    ctx.tracer.log('intake', 'warn', 'pre_coding_budget_warn', `编码前准备调用已达 ${ctx.preCodingCalls}/${maxPre} 次，请留意前置返工开销。`);
  }
}

async function sendAndRecord(ctx, base, opts, signal) {
  signal.throwIfAborted();
  if (ctx.totalCalls >= ctx.limits.maxTotalCalls) {
    throw Object.assign(new Error(`Exceeded delivery call budget (${ctx.limits.maxTotalCalls}).`), { code: 'budget_exceeded' });
  }
  enforcePreCodingBudget(ctx, opts);
  const { reservation, estimatedInputTokens } = reserveModelInput(ctx, opts);
  const intent = ctx.stageIntent ? { dispatchId: randomUUID(), role: opts.role, purpose: opts.purpose, model: base.model } : null;
  const tracked = (receipt) => intent ? {
    ...intent, ...(receipt ?? { usageKnown: false, unconfirmed: true }), dispatchId: intent.dispatchId,
  } : receipt;
  if (intent) ctx.stageIntent(intent);
  ctx.totalCalls++;
  reserveLocalCallTime(ctx, base.localTimeoutMs);
  try {
    const { _contextWindow, ...request } = opts;
    const result = await base.chat({ ...request, signal, ...(ctx.stagePolicy?.failFast ? { transportRetry: false } : {}) });
    recordModelReceipt(ctx, tracked(withWindow(result?.receipt, _contextWindow)), estimatedInputTokens);
    ctx.contextTelemetry?.settleReservation(reservation, buildCallTelemetryEntry(opts, result?.receipt, estimatedInputTokens));
    return result;
  } catch (err) {
    recordModelError(ctx, opts, signal, err, reservation, estimatedInputTokens, tracked);
    throw err;
  }
}

function retryableConnection(err, code) {
  const retryable = [
    'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
    'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EAI_AGAIN',
  ];
  return retryable.includes(code) || (err instanceof TypeError && err.message === 'fetch failed');
}

function createGuardedLlmFactory(ctx) {
  return (role, tier, scope) => {
    const base = ctx.llmForRole(role, tier, scope);
    return {
      model: base.model,
      baseUrl: base.baseUrl,
      reasoningEffort: base.reasoningEffort,
      hasCallBudget: () => ctx.totalCalls < ctx.limits.maxTotalCalls,
      ...(base.nativeAgent ? { nativeAgent: true } : {}),
      async chat(opts) {
        const signal = opts.signal ? AbortSignal.any([ctx.combinedSignal, opts.signal]) : ctx.combinedSignal;
        try {
          return await sendAndRecord(ctx, base, opts, signal);
        } catch (err) {
          // Avoid double-retrying when createAgenticLlm already completed transport retries.
          const code = err?.cause?.code;
          if (ctx.stagePolicy?.failFast || base.nativeAgent || err?.transportRetriesHandled || signal.aborted
            || err?.httpStatus || !retryableConnection(err, code)) throw err;
          ctx.onProgress({ phase: 'model_reconnect', role, purpose: opts.purpose, reason: code || 'fetch_failed' });
          return sendAndRecord(ctx, base, opts, signal);
        }
      },
    };
  };
}

function deliveryTimer(controller, timeoutMs) {
  return setTimeout(() => controller.abort(new Error('delivery_timeout')), timeoutMs);
}

function createAbortBundle(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = deliveryTimer(controller, timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return { controller, timer, onAbort, combinedSignal: controller.signal };
}

// Reserve one task's worth of time for integration repairs. Resuming a large
// project must never shrink the already allocated downstream time window.
function resolveInputTokenCap() {
  const envCap = Number(process.env.AGENTIC_MAX_TOTAL_INPUT_TOKENS);
  return Number.isFinite(envCap) && envCap > 0 ? envCap : 12_000_000;
}

function expandInputTokenBudget(ctx, extraTokens) {
  const snap = ctx.contextTelemetry?.snapshot?.();
  const priorTokens = snap?.totalEffectiveInputTokens ?? snap?.totalActualInputTokens ?? snap?.totalEstimatedInputTokens ?? 0;
  const target = Math.max(
    ctx.limits.maxTotalInputTokens,
    AGENTIC_BUDGET.maxTotalInputTokens + extraTokens,
    priorTokens + Math.max(AGENTIC_BUDGET.maxTotalInputTokens, extraTokens),
  );
  ctx.limits.maxTotalInputTokens = Math.min(resolveInputTokenCap(), target);
}

function replayWindow(ctx) {
  const script = ctx.previousScripts?.httpTestCode;
  if (!script) return 0;
  return suiteWindow({ http: testInventory(script).testCount });
}

export function allocateCodingBudget(ctx, taskCount) {
  if (!taskCount && !ctx.codingDraft && !ctx.previousFiles?.length && !ctx.reworkFeedback) {
    return { maxTurns: ctx.limits.maxCoderTurnsPerAttempt };
  }
  const overrides = ctx.budgetOverrides;
  const coding = incrementalCoderBudget(Math.max(1, taskCount), {
    maxTurnsPerTask: overrides.maxCoderTurnsPerTask,
    maxTurns: overrides.maxCoderTurnsPerAttempt,
  });
  if (overrides.maxTotalCalls == null) {
    const reserve = AGENTIC_BUDGET.maxTotalCalls - AGENTIC_BUDGET.maxCoderTurnsPerAttempt;
    ctx.limits.maxTotalCalls = Math.max(ctx.limits.maxTotalCalls, ctx.totalCalls + coding.maxTurns + reserve);
  }
  if (overrides.maxTotalInputTokens == null && taskCount > 1) {
    expandInputTokenBudget(ctx, (taskCount - 1) * 400_000);
  }
  if (overrides.timeoutMs == null) {
    // Include a sealed HTTP suite replay in the default repair window.
    // Neither the call allowance nor an explicit deadline changes.
    coding.timeoutMs += replayWindow(ctx);
    ctx.limits.timeoutMs = Math.max(ctx.limits.timeoutMs, AGENTIC_BUDGET.timeoutMs + coding.timeoutMs);
    clearTimeout(ctx.timer);
    ctx.timer = deliveryTimer(ctx.controller, Math.max(1, ctx.startedAt + ctx.limits.timeoutMs - Date.now()));
  }
  return coding;
}

// A browser-stage retry may bypass incremental coding entirely. Allocate
// authoring time to the actual UI plan in that case too. HTTP-only matrix rows
// are batched and must not multiply the interactive browser allowance.
function remainingJourneys(ctx) {
  const rows = currentTestPlan(ctx)?.testMatrix ?? [];
  const journeys = ctx.specResult?.spec?.sliceOutline?.journeys ?? [];
  const draft = ctx.acceptanceStage?.draft;
  const planned = Math.max(rows.filter(r => r.viewport && r.viewport !== 'api').length,
    journeys.length, draft?.scenarios?.length ?? 0);
  return planned - (draft?.blocks?.length ?? 0);
}

export function allocateVerificationBudget(ctx) {
  if (!ctx.runBrowser || ctx.acceptanceStage?.nodeId === 'e2e_test') return;
  const count = remainingJourneys(ctx);
  if (count < 2) return;
  const work = incrementalCoderBudget(count);
  if (ctx.budgetOverrides.maxTotalCalls == null) {
    ctx.limits.maxTotalCalls = Math.max(ctx.limits.maxTotalCalls, ctx.totalCalls + work.maxTurns + AGENTIC_BUDGET.maxTotalCalls);
  }
  if (ctx.budgetOverrides.maxTotalInputTokens == null) {
    expandInputTokenBudget(ctx, (count - 1) * 350_000);
  }
  if (ctx.budgetOverrides.timeoutMs != null) return;
  const elapsed = Date.now() - ctx.startedAt;
  const deadline = Math.floor(elapsed / 60_000) * 60_000 + work.timeoutMs + AGENTIC_BUDGET.timeoutMs;
  if (deadline <= ctx.limits.timeoutMs) return;
  ctx.limits.timeoutMs = deadline;
  clearTimeout(ctx.timer);
  ctx.timer = deliveryTimer(ctx.controller, deadline - elapsed);
}

function resolveWorkflowFlags(options, template) {
  const graphNodeById = new Map((options.workflowGraph?.nodes || []).map(n => [n.id, n]));
  const nodeEnabled = (id, fallback) => (
    graphNodeById.has(id) ? graphNodeById.get(id).enabled !== false : fallback
  );
  const approvedGateSet = new Set(Array.isArray(options.approvedGates) ? options.approvedGates : []);
  const needsHumanGate = id => Boolean((graphNodeById.get(id)?.requireHumanApproval || graphNodeById.get(id)?.kind === 'human_gate') && !approvedGateSet.has(id));
  const preset = options.workflowPreset ?? options.workflowGraph?.workflowPreset ?? null;
  const isSingleDevMvp = preset === 'single_dev_mvp';
  const prdGateEnabled = Boolean(options.requirePrdApproval || needsHumanGate('meeting'));
  const defaultCeremony = !isSingleDevMvp && template === 'standard';
  const runMeeting = options.enableRequirementsMeeting
    ?? (nodeEnabled('meeting', defaultCeremony) || prdGateEnabled);
  const runDesignReview = nodeEnabled('design_review', defaultCeremony);
  return { graphNodeById, nodeEnabled, approvedGateSet, needsHumanGate, prdGateEnabled, runMeeting, runDesignReview };
}

function resolveExecutionConfig(options) {
  const executable = options.executable === undefined ? defaultSandboxExecutable() : options.executable;
  return {
    executable,
    useSandbox: options.useSandbox ?? Boolean(executable),
    startRuntime: options.startRuntime ?? startWebRuntime,
    launchBrowser: options.launchBrowser,
    runTests: options.runTests ?? null,
    runBrowser: options.runBrowser ?? true,
    parallelReviewSeats: options.parallelReviewSeats ?? false,
    maxParallelDevs: options.maxParallelDevs ?? null,
    stagePolicy: options.stagePolicy ?? null,
    stageControl: options.stageControl ?? null,
    stageIntent: options.stageIntent ?? null,
    verifyArchive: options.verifyArchive ?? true,
    coldStartCheck: options.coldStartCheck ?? Boolean(executable),
  };
}

function resolveRequirementInputs(options, stackProfile = null) {
  const trimmedIteration = typeof options.iterationFeedback === 'string' && options.iterationFeedback.trim()
    ? options.iterationFeedback.trim()
    : null;
  const effectiveRequirements = trimmedIteration
    ? `${options.requirements.trim()}\n\n## 用户增量修改与优化要求（基于上一版交付继续迭代）\n${trimmedIteration}`
    : options.requirements;
  let initialFiles = [];
  if (Array.isArray(options.initialFiles) && options.initialFiles.length) {
    initialFiles = stackProfile && !stackProfile.isLegacyNodeWeb
      ? options.initialFiles
      : validateWebDeliverySources(options.initialFiles);
  }
  return { trimmedIteration, effectiveRequirements, initialFiles };
}

function resolveResumeState(options) {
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
  const gfResume = resumeFrom.mode === 'resume_greenfield_gate' ? (resumeFrom.greenfieldSnapshot || {}) : null;
  const priorDurationMs = Number.isFinite(resumeFrom.priorDurationMs) ? Math.max(0, resumeFrom.priorDurationMs) : 0;
  return {
    resumeFrom,
    allReceipts,
    gfResume,
    priorDurationMs,
    priorNodeTraces: resumeFrom.priorNodeTraces ?? null,
    priorArtifacts: resumeFrom.priorArtifacts ?? null,
  };
}

function resolveContextHooks(options) {
  return {
    isPauseRequested: options.isPauseRequested ?? null,
    onStageSnapshot: options.onStageSnapshot ?? null,
    onCheckpoint: options.onCheckpoint ?? null,
    saveReceipt: options.saveReceipt,
    onProgress: options.onProgress ?? (() => {}),
  };
}

function restoreDesignState(gfResume) {
  return {
    designReview: gfResume.designReview ?? null,
    designRevision: gfResume.designRevision ?? null,
    priorDesignReviewFindings: Array.isArray(gfResume.priorDesignReviewFindings) ? gfResume.priorDesignReviewFindings : [],
    preliminaryReview: gfResume.preliminaryReview ?? null,
    designReviewFindings: gfResume.preliminaryReview?.blockingFindings ?? [],
    riskRegister: gfResume.riskRegister ?? null,
  };
}

function restoreCodingProgress(gfResume) {
  return {
    bugTracker: gfResume.bugTracker ?? [],
    latestTaskStatuses: gfResume.latestTaskStatuses ?? {},
    parallelIntegration: gfResume.parallelIntegration ?? null,
    taskActuals: gfResume.taskActuals ?? {},
    allLayerCommits: gfResume.allLayerCommits ?? [],
    previousScripts: gfResume.codingDraft?.scripts ?? null,
  };
}

function restoreResumeArtifacts(gfResume) {
  return {
    nodeNotes: gfResume.nodeNotes ?? {},
    codingDraft: gfResume.codingDraft ?? null,
    browserMemory: gfResume.browserMemory ?? null,
    increments: gfResume.increments ?? null,
    attempts: gfResume.attempts ?? [],
    meetingResult: gfResume.meetingResult ?? null,
    meetingDraft: gfResume.meetingDraft ?? null,
    specResult: gfResume.specResult ?? null,
    requirementCoverage: gfResume.specResult?.requirementCoverage ?? null,
    ...restoreCodingProgress(gfResume),
  };
}

function buildInitialDeliveryState(resume, initialFiles, trimmedIteration, parentRunId) {
  const gfResume = resume ?? {};
  return {
    workspacesToClean: [],
    ...restoreResumeArtifacts(gfResume),
    taskPlan: null,
    planSchedule: null,
    scheduleMarkdown: null,
    ...restoreDesignState(gfResume),
    estimateCalibration: null,
    estimateDeviation: null,
    lastStaticAudit: null,
    rtmReport: null,
    integrationReport: null,
    pspReport: null,
    planReview: null,
    architectureMarkdown: null,
    tasksMarkdown: null,
    lastDefectSig: gfResume.lastDefectSig ?? null,
    lastAcceptancePassed: Number.isFinite(gfResume.lastAcceptancePassed) ? gfResume.lastAcceptancePassed : null,
    blockerLedger: [...(gfResume.blockerLedger ?? [])],
    lastVerifiedCandidate: gfResume.lastVerifiedCandidate ?? null,
    recoveries: [...(gfResume.recoveries ?? [])],
    decisions: [...(gfResume.decisions ?? [])],
    previousFiles: initialFiles,
    previousCommit: null,
    previousWorkspace: null,
    reworkFeedback: buildInitialReworkFeedback(trimmedIteration, parentRunId),
    coderUserPreview: '',
    attemptNumber: 0,
    attemptId: '',
    lastCoding: null,
    lastAcceptance: null,
    terminalResult: null,
  };
}

const optionalTrimmed = value => (typeof value === 'string' && value.trim() ? value.trim() : null);

function greenfieldEvidenceScope(options, resumeState, flags, stackProfile, requirements) {
  const runId = options.runId ?? resumeState.priorNodeTraces?.intake?.evidence?.runId ?? randomUUID();
  const excluded = excludedVerificationNodes(stackProfile);
  if (!flags.runMeeting) excluded.push('meeting');
  if (!flags.runDesignReview) excluded.push('design_review');
  return { runId, mode: 'greenfield', requirements, graph: options.workflowGraph, excluded,
    gateApprovals: options.gateApprovals };
}

function selectedStack(options) {
  const stackProfile = resolveProjectProfile(options.appProfile ?? null);
  const savedProfile = options.resumeFrom?.greenfieldSnapshot?.appProfile;
  if (savedProfile) assertCheckpointProfile(stackProfile, savedProfile);
  return stackProfile;
}

function supportsStageProfile(stackProfile, options) {
  if (!stackProfile || stackProfile.isLegacyNodeWeb) return true;
  if (Array.isArray(stackProfile.verificationEngines) && stackProfile.verificationEngines.length > 0) return true;
  return Boolean(options.projectManifest && options.projectManifest.capabilities && options.projectManifest.capabilities.supportsStageCoordination);
}

function assertStageCompatibility(options, template, trimmedIteration, initialFiles, stackProfile) {
  if (options.stagePolicy && (template !== 'standard' || options.workflowGraph || trimmedIteration || initialFiles.length || !supportsStageProfile(stackProfile, options)))
    throw new Error('当前阶段工作流需要具备可执行验证能力的标准项目目标。');
  const originalPolicy = options.resumeFrom?.greenfieldSnapshot?.stagePolicy;
  if (originalPolicy && JSON.stringify(originalPolicy) !== JSON.stringify(options.stagePolicy))
    throw new Error('阶段配置已变化，请重新确认计划后再开始。');
}

function resolvePresetMeta(options) {
  const workflowPreset = options.workflowPreset || (options.workflowGraph && options.workflowGraph.workflowPreset) || null;
  const manifest = options.projectManifest || null;
  const topologyDecision = selectInitialTopology({
    tasks: [],
    coupledBugFix: workflowPreset === 'single_dev_mvp',
    hasSharedContracts: Boolean(manifest && Array.isArray(manifest.contractFiles) && manifest.contractFiles.length > 0),
    contractsFrozen: false,
    isUnfamiliarRepo: Boolean((options.parentRunId || options.initialFiles?.length) && !manifest),
  });
  return { workflowPreset, topologyDecision };
}

function countPreCodingReceipts(receipts) {
  return receipts.filter(r => PRE_CODING_PURPOSE_RE.test(String(r?.purpose || ''))).length;
}

function resolveContextPreparationMode(normalizedOptions, gfResume) {
  return resolvePreparationMode({
    ...normalizedOptions,
    preparationMode: normalizedOptions.preparationMode ?? gfResume?.preparationMode ?? null,
  });
}

/**
 * Construct the shared mutable DeliveryContext replacing loose local variables.
 * @param {DeliveryOptions} [options]
 */
export async function createDeliveryContext(options = {}) {
  const normalizedOptions = options.stagePolicy ? { ...options, stagePolicy: normalizeStagePolicy(options.stagePolicy) } : options;
  const template = normalizeWorkflowTemplate(normalizedOptions.workflowTemplate ?? 'standard');
  const flags = resolveWorkflowFlags(normalizedOptions, template);
  const { executable: initialExecutable, ...execConfig } = resolveExecutionConfig(normalizedOptions);
  let executable = initialExecutable;
  const stackProfile = selectedStack(normalizedOptions);
  const { trimmedIteration, effectiveRequirements, initialFiles } = resolveRequirementInputs(normalizedOptions, stackProfile);
  assertStageCompatibility(normalizedOptions, template, trimmedIteration, initialFiles, stackProfile);
  const limits = resolveDeliveryLimits(normalizedOptions, stackProfile);
  const abortBundle = createAbortBundle(normalizedOptions.signal, limits.timeoutMs);
  const resumeState = resolveResumeState(normalizedOptions);
  const hooks = resolveContextHooks(normalizedOptions);

  await mkdir(normalizedOptions.rootDir, { recursive: true, mode: 0o700 });

  let liveUsage = { usage: summarizeReceipts(resumeState.allReceipts), windows: summarizeWindows(resumeState.allReceipts) };
  const evidenceScope = greenfieldEvidenceScope(normalizedOptions, resumeState, flags, stackProfile, effectiveRequirements);
  const tracer = createPipelineTracer({
    evidenceScope,
    initialNodeTraces: resumeState.priorNodeTraces,
    savePrompt: normalizedOptions.savePrompt,
    saveLog: normalizedOptions.saveLog,
    initialArtifacts: resumeState.priorArtifacts,
    onUpdate: ({ nodeTraces, artifacts }) => {
      if (liveUsage.usage.calls !== ctx.allReceipts.length)
        liveUsage = { usage: summarizeReceipts(ctx.allReceipts), windows: summarizeWindows(ctx.allReceipts) };
      hooks.onProgress({
        phase: 'trace_update', workflowTemplate: template, nodeTraces, artifacts,
        strategy: ctx.strategy, windows: liveUsage.windows, recoveries: [...ctx.recoveries],
        usage: liveUsage.usage, durationMs: ctx.priorDurationMs + (Date.now() - ctx.startedAt),
      });
    },
  });

  const parentRunId = optionalTrimmed(normalizedOptions.parentRunId);
  const previousDeliveryCommit = optionalTrimmed(normalizedOptions.previousDeliveryCommit);
  const reqHash = digestText(effectiveRequirements);
  const presetMeta = resolvePresetMeta(normalizedOptions);
  const ctx = {
    projectId: normalizedOptions.projectId ?? 'project',
    runId: evidenceScope.runId,
    memoryStore: normalizedOptions.memoryStore,
    appProfile: {
      archetypeId: stackProfile.archetypeId,
      stackId: stackProfile.stackId,
      runtimeMode: stackProfile.runtimeMode,
      effectiveRuntimeMode: stackProfile.effectiveRuntimeMode,
    },
    stackProfile,
    requirements: normalizedOptions.requirements,
    effectiveRequirements,
    trimmedIteration,
    reqHash,
    preparationMode: resolveContextPreparationMode(normalizedOptions, resumeState.gfResume),
    strategy: resumeStrategy(deliveryStrategy(normalizedOptions, stackProfile, template), resumeState.gfResume, reqHash),
    ...presetMeta,
    parentRunId,
    previousDeliveryCommit,
    template,
    workflowGraph: normalizedOptions.workflowGraph ?? null,
    ...flags,
    ...execConfig,
    // A WindowsApps update can retire the binary while the model is planning.
    get executable() {
      if (executable) executable = controllerSandbox(executable);
      return executable;
    },
    rootDir: normalizedOptions.rootDir,
    reviewDataDir: normalizedOptions.reviewDataDir ?? normalizedOptions.rootDir,
    estimateHistoryDir: normalizedOptions.estimateHistoryDir ?? normalizedOptions.rootDir,
    llmForRole: normalizedOptions.llmForRole,
    limits,
    // The service forwards the frozen defaults when no custom budget was supplied.
    budgetOverrides: normalizedOptions.budget === AGENTIC_BUDGET ? {} : (normalizedOptions.budget ?? {}),
    startedAt: Date.now(),
    priorDurationMs: resumeState.priorDurationMs,
    signal: normalizedOptions.signal,
    ...abortBundle,
    resumeFrom: resumeState.resumeFrom,
    gfResume: resumeState.gfResume,
    ...hooks,
    allReceipts: resumeState.allReceipts,
    totalCalls: resumeState.allReceipts.length,
    preCodingCalls: countPreCodingReceipts(resumeState.allReceipts),
    contextTelemetry: createContextTelemetry(),
    tracer,
    ...buildInitialDeliveryState(resumeState.gfResume, initialFiles, trimmedIteration, parentRunId),
    stageState: resumeState.gfResume?.stageState ?? null,
  };
  ctx.contextTelemetry.seedFromReceipts(
    resumeState.allReceipts,
    resumeState.resumeFrom?.greenfieldSnapshot?.tokenBudgetLedger ?? null,
  );
  ctx.guardedLlm = createGuardedLlmFactory(ctx);
  return ctx;
}

function coordinationSnapshot(ctx) {
  if (!ctx.stagePolicy) return {};
  return { stageState: ctx.stageState, stagePolicy: ctx.stagePolicy, stageSeed: ctx.stageControl?.seed };
}

function recoverySnapshotFields(ctx) {
  return {
    recoveries: ctx.recoveries,
    decisions: ctx.decisions ?? [],
    blockerLedger: ctx.blockerLedger ?? [],
    lastDefectSig: ctx.lastDefectSig ?? null,
    lastAcceptancePassed: ctx.lastAcceptancePassed ?? null,
    lastVerifiedCandidate: ctx.lastVerifiedCandidate ?? null,
    nodeNotes: ctx.nodeNotes ?? {},
    codingDraft: ctx.codingDraft ?? null,
  };
}

export function captureStageSnapshot(ctx) {
  return {
    ...checkpointProfile(ctx),
    intakeHash: ctx.reqHash,
    preparationMode: ctx.preparationMode,
    strategy: ctx.strategy,
    ...recoverySnapshotFields(ctx),
    ...coordinationSnapshot(ctx),
    ...(ctx.browserMemory ? { browserMemory: ctx.browserMemory } : {}),
    increments: ctx.increments ?? null,
    execution: freezeExecution(ctx), attempts: ctx.attempts, bugTracker: ctx.bugTracker,
    latestTaskStatuses: ctx.latestTaskStatuses, parallelIntegration: ctx.parallelIntegration ?? null,
    taskActuals: ctx.taskActuals, allLayerCommits: ctx.allLayerCommits,
    riskRegister: ctx.riskRegister,
    meetingResult: ctx.meetingResult,
    ...(ctx.meetingDraft ? { meetingDraft: ctx.meetingDraft } : {}),
    specResult: ctx.specResult,
    taskPlan: ctx.taskPlan,
    planSchedule: ctx.planSchedule,
    scheduleMarkdown: ctx.scheduleMarkdown,
    architectureMarkdown: ctx.architectureMarkdown,
    tasksMarkdown: ctx.tasksMarkdown,
    planReview: ctx.planReview,
    designReview: ctx.designReview,
    designRevision: ctx.designRevision,
    priorDesignReviewFindings: ctx.priorDesignReviewFindings ?? [],
    preliminaryReview: ctx.preliminaryReview,
    tokenBudgetLedger: ctx.contextTelemetry?.exportLedgerState?.(ctx.allReceipts.length) ?? null,
  };
}

export async function emitStageSnapshot(ctx, stageId) {
  if (typeof ctx.onStageSnapshot !== 'function') return;
  try {
    await Promise.resolve(ctx.onStageSnapshot(stageId, {
      approvedGates: [...(ctx.approvedGateSet ?? [])],
      greenfieldSnapshot: captureStageSnapshot(ctx),
      priorReceipts: ctx.allReceipts,
      priorDurationMs: ctx.priorDurationMs + (Date.now() - ctx.startedAt),
      priorNodeTraces: ctx.tracer.snapshot(),
      priorArtifacts: ctx.tracer.listArtifacts(),
    }));
  } catch (err) {
    if (ctx.stagePolicy && stageId === 'coding') throw err;
    ctx.tracer.log(stageId, 'warn', 'stage_snapshot_failed', `阶段检查点持久化失败：${err?.message || 'unknown error'}`);
  }
}

function meetingSnapshot(meeting) {
  if (!meeting) return null;
  return {
    sourceSegments: meeting.sourceSegments ?? [],
    approval: meeting.approval ?? null,
    round: meeting.round ?? 1,
    prd: meeting.prd,
    prdHash: meeting.prdHash,
    seats: meeting.seatOutputs,
    critiques: meeting.critiques ?? [],
    consensusVotes: meeting.consensusVotes ?? [],
    baseline: meeting.baseline ?? null,
    evidenceAudit: meeting.evidenceAudit ?? null,
    mode: meeting.mode ?? 'discussion',
    minutesMarkdown: meeting.minutesMarkdown,
    prdMarkdown: meeting.prdMarkdown,
  };
}

function resolveTerminalDeliverySummary(ctx, extra, usage, durationMs, contextTelemetry) {
  const isTerminal = ['completed', 'failed', 'stopped'].includes(extra?.status);
  if (!isTerminal) return null;
  if (ctx.deliverySummary) return stripSummaryMarkdown(ctx.deliverySummary);
  const built = buildDeliverySummary({
    status: extra.status,
    phase: extra.phase,
    error: extra.error,
    errorCode: extra.errorCode,
    currentAttempt: ctx.attemptNumber,
    executionMode: 'greenfield',
    spec: ctx.specResult?.spec ?? null,
    requirementCoverage: ctx.requirementCoverage ?? null,
    rtm: ctx.rtmReport ?? null,
    integrationReport: ctx.integrationReport ?? null,
    releaseVerification: extra.releaseVerification ?? null,
    delivery: extra.delivery ?? null,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    attempts: ctx.attempts,
    designReview: ctx.designReview ?? null,
    usage,
    durationMs,
    contextTelemetry,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'release',
    name: 'DELIVERY-SUMMARY.md',
    title: '交付总览报告（1+3 主入口）',
    stageId: 'export',
    kind: 'markdown',
    tier: 'summary',
    content: built.markdown,
  });
  return stripSummaryMarkdown(built);
}

function formatDesignReviewResult(designReview) {
  if (!designReview) return null;
  return {
    verdict: designReview.verdict,
    summary: designReview.summary,
    checklist: designReview.checklist,
    blockingFindings: designReview.blockingFindings,
    testPlan: designReview.testPlan,
    frozenContract: designReview.frozenContract,
    risks: designReview.risks,
    designReviewHash: designReview.designReviewHash,
    revisedBeforeCoding: Boolean(designReview.revisedBeforeCoding),
  };
}

function formatRiskRegisterResult(riskRegister) {
  if (!riskRegister) return null;
  return {
    phase: riskRegister.phase,
    reworkRounds: riskRegister.reworkRounds,
    summary: riskRegister.summary,
    risks: riskRegister.risks,
    snapshots: riskRegister.snapshots,
  };
}

function formatIntegrationAndPspResult(ctx) {
  const ir = ctx.integrationReport;
  const psp = ctx.pspReport;
  return {
    rtm: ctx.rtmReport ? { rows: ctx.rtmReport.rows, summary: ctx.rtmReport.summary, suiteSummary: ctx.rtmReport.suiteSummary } : null,
    integrationReport: ir
      ? {
        layers: ir.layers, verificationLevel: ir.verificationLevel ?? null, latencyStats: ir.latencyStats,
        exitEvaluations: ir.exitEvaluations, overallPassed: ir.overallPassed, overallStatus: ir.overallStatus,
        exitCriteria: ir.exitCriteria,
      }
      : null,
    psp: psp
      ? {
        size: psp.size, effort: psp.effort, quality: psp.quality,
        scheduleCost: psp.scheduleCost, pipRecommendations: psp.pipRecommendations,
      }
      : null,
  };
}

function buildDeliveryFactLedger(ctx, extra) {
  return buildRunFactLedger({
    projectId: ctx.projectId,
    runId: ctx.runId,
    requirements: ctx.effectiveRequirements,
    meeting: ctx.meetingResult,
    spec: ctx.specResult?.spec ?? null,
    requirementCoverage: ctx.requirementCoverage ?? null,
    taskPlan: ctx.taskPlan,
    candidateFiles: ctx.lastCoding?.files ?? [],
    testPlan: currentTestPlan(ctx),
    bugTracker: ctx.bugTracker,
    rtm: ctx.rtmReport,
    integrationReport: ctx.integrationReport,
    releaseVerification: extra.releaseVerification ?? null,
    delivery: extra.delivery ?? null,
  });
}

function collectDeliveryCoreState(ctx) {
  return {
    workflowTemplate: ctx.template,
    requirePrdApproval: ctx.prdGateEnabled,
    approvedGates: [...(ctx.approvedGateSet ?? [])],
    projectId: ctx.projectId,
    runId: ctx.runId,
    meeting: meetingSnapshot(ctx.meetingResult),
    spec: ctx.specResult?.spec ?? null,
    specHash: ctx.specResult?.specHash ?? null,
    requirementCoverage: ctx.requirementCoverage ?? null,
    taskPlan: ctx.taskPlan,
    preparationMode: ctx.preparationMode,
    strategy: ctx.strategy,
    recoveries: ctx.recoveries,
    decisions: ctx.decisions ?? [],
    blockerLedger: ctx.blockerLedger ?? [],
    lastDefectSig: ctx.lastDefectSig ?? null,
    lastAcceptancePassed: ctx.lastAcceptancePassed ?? null,
    lastVerifiedCandidate: ctx.lastVerifiedCandidate ?? null,
    schedule: ctx.planSchedule,
    designReview: formatDesignReviewResult(ctx.designReview),
    riskRegister: formatRiskRegisterResult(ctx.riskRegister),
    estimateDeviation: ctx.estimateDeviation ?? null,
    planReview: ctx.planReview,
    staticAudit: ctx.lastStaticAudit,
    bugTracker: ctx.bugTracker,
    taskStatuses: ctx.latestTaskStatuses,
    ...(ctx.parallelIntegration ? { parallelIntegration: ctx.parallelIntegration } : {}),
    layerCommits: ctx.allLayerCommits,
  };
}

export function collectDeliveryResult(ctx, extra = {}) {
  const usage = summarizeReceipts(ctx.allReceipts);
  const durationMs = ctx.priorDurationMs + (Date.now() - ctx.startedAt);
  const contextTelemetry = ctx.contextTelemetry?.snapshot() ?? null;
  const deliverySummary = resolveTerminalDeliverySummary(ctx, extra, usage, durationMs, contextTelemetry);
  return {
    ...collectDeliveryCoreState(ctx),
    ...formatIntegrationAndPspResult(ctx),
    deliverySummary,
    releaseReceipt: ctx.releaseReceipt ?? null,
    factLedger: buildDeliveryFactLedger(ctx, extra),
    artifacts: ctx.tracer.listArtifacts(),
    nodeTraces: ctx.tracer.snapshot(),
    attempts: ctx.attempts,
    usage,
    contextTelemetry,
    receipts: ctx.allReceipts,
    durationMs,
    ...extra,
  };
}

export async function finishBoundary(ctx, nodeId, nextNodeId) {
  await emitStageSnapshot(ctx, nodeId);
  if (ctx.needsHumanGate(nodeId)) ctx.terminalResult = pauseForHumanGate(ctx, nodeId);
  else if (ctx.isPauseRequested?.()) ctx.terminalResult = pauseAtSafeBoundary(ctx, nextNodeId);
  return ctx;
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

export function pauseForHumanGate(ctx, nodeId, title = null) {
  const message = title ? `「${title}」正在等待审批。批准后继续执行。` : '等待人工确认或修订。';
  ctx.tracer.finishNode(nodeId, {
    status: 'awaiting_approval',
    summary: nodeId === 'release' ? '独立审查通过，等待人工确认后封包并从空目录复验。' : message,
  });
  ctx.onProgress({
    phase: 'awaiting_human',
    workflowTemplate: ctx.template,
    pendingHumanNodeId: nodeId,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    usage: summarizeReceipts(ctx.allReceipts),
    message,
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
  await Promise.allSettled(ctx.workspacesToClean.map(dir => cleanupWorkspace(dir)));
}
