import { rm } from 'node:fs/promises';
import { AGENTIC_WORKFLOW_TEMPLATES, normalizeSpec, renderSpecMarkdown } from './planning.mjs';
import {
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
} from './delivery/archive.mjs';
import { createAgenticDeliveryService as createBaseAgenticDeliveryService } from './delivery/service.mjs';
import {
  AGENTIC_BUDGET,
  cleanupDeliveryContext,
  collectDeliveryResult,
  createDeliveryContext,
  emitStageSnapshot,
} from './nodes/context.mjs';
import { EXECUTION_HANDLERS, NODE_HANDLERS_BY_ID, PRE_CODING_HANDLERS } from './nodes/index.mjs';
import { createAttemptVerification, VERIFICATION_NODE_IDS } from './nodes/acceptance.mjs';
import { runReviewItemClosure } from './review/item-closure.mjs';
import { filterScheduledLayers, resolveScheduledLayers, runWorkflowSchedule } from './workflow/scheduler.mjs';

export {
  AGENTIC_BUDGET,
  AGENTIC_WORKFLOW_TEMPLATES,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
};

const DEFAULT_PRE_CODING_ORDER = PRE_CODING_HANDLERS.map(h => h.id);
const PRE_CODING_ID_SET = new Set(DEFAULT_PRE_CODING_ORDER);
const DEFAULT_EXECUTION_ORDER = EXECUTION_HANDLERS.map(h => h.id);
const DEFAULT_PIPELINE_ORDER = [...DEFAULT_PRE_CODING_ORDER, ...DEFAULT_EXECUTION_ORDER];
const VERIFICATION_ID_SET = new Set(VERIFICATION_NODE_IDS);

function appendMissingLayers(filteredLayers, defaultOrder, disabled) {
  const present = new Set(filteredLayers.flat());
  const missing = defaultOrder.filter(id => !present.has(id) && !disabled.has(id)).map(id => [id]);
  return [...filteredLayers, ...missing];
}

function buildGreenfieldSchedule(workflowGraph) {
  const { layers, validation } = resolveScheduledLayers(workflowGraph, DEFAULT_PIPELINE_ORDER);
  if (validation && !validation.valid) {
    const detail = validation.issues
      .filter(item => item.level === 'error')
      .map(item => item.message)
      .join('；');
    throw new Error(`工作流图静态校验未通过，拒绝执行：${detail || '存在无效依赖配置。'}`);
  }
  const disabled = new Set(workflowGraph?.nodes?.filter(node => node.enabled === false).map(node => node.id));
  const enabledLayers = layers.map(layer => layer.filter(id => !disabled.has(id)));
  return {
    disabled,
    preCodingLayers: appendMissingLayers(filterScheduledLayers(enabledLayers, PRE_CODING_ID_SET), DEFAULT_PRE_CODING_ORDER, disabled),
    // The acceptance gates are ordered by their evidence dependencies. Disabled gates still record their skips.
    executionLayers: DEFAULT_EXECUTION_ORDER.filter(id => !disabled.has(id) || VERIFICATION_ID_SET.has(id)).map(id => [id]),
  };
}

function recordDisabledNodes(ctx, disabled) {
  for (const id of disabled) {
    if (VERIFICATION_ID_SET.has(id)) continue;
    ctx.tracer.finishNode(id, { status: 'skipped', summary: '此节点已按工作流配置跳过。' });
  }
  if (disabled.has('spec') && !ctx.specResult) {
    const { spec, specHash } = normalizeSpec(null, ctx.effectiveRequirements);
    ctx.specResult = { spec, specHash, specMarkdown: renderSpecMarkdown(spec, ctx.effectiveRequirements) };
  }
}

function checkCancellation(ctx, nodeId) {
  ctx.combinedSignal.throwIfAborted();
  ctx.activeNodeId = nodeId;
}

async function runAttemptSchedule(ctx, executionLayers) {
  const shouldStop = current => Boolean(
    current.terminalResult || current.attemptShortCircuited || current.attemptVerification.retry || current.reworkPlan,
  );
  const run = layers => runWorkflowSchedule({ layers, handlersById: NODE_HANDLERS_BY_ID, ctx, beforeNode: checkCancellation, shouldStop });
  await run(executionLayers);
  ctx.combinedSignal.throwIfAborted();
  const verificationLayers = executionLayers.filter(layer => !layer.includes('coding'));
  while (ctx.attemptVerification.retry) {
    ctx.combinedSignal.throwIfAborted();
    ctx.attemptVerification.retry = false;
    await run(verificationLayers);
  }
  if (ctx.reworkPlan) return finishReviewItemClosure(ctx, executionLayers);
  if (ctx.terminalResult?.routing !== 'design_review_blocked') {
    await emitStageSnapshot(ctx, ctx.lastAcceptance ? 'acceptance' : 'coding');
  }
}

async function finishReviewItemClosure(ctx, executionLayers, resumed = false) {
  await runReviewItemClosure(ctx, { resumed });
  if (ctx.terminalResult) return ctx.terminalResult;
  const releaseLayers = executionLayers.filter(layer => layer.includes('release')).map(() => ['release']);
  await runWorkflowSchedule({
    layers: releaseLayers, handlersById: NODE_HANDLERS_BY_ID, ctx, beforeNode: checkCancellation,
  });
  return ctx.terminalResult ?? collectDeliveryResult(ctx, {
    status: 'failed', phase: 'release', error: 'The workflow has no release node for the accepted candidate.',
  });
}

function resetAttemptState(ctx, attemptNumber) {
  ctx.attemptNumber = attemptNumber;
  ctx.attemptId = `attempt-${attemptNumber}`;
  ctx.partialCodingRecoveryPending = false;
  ctx.lastCoding = null;
  ctx.lastAcceptance = null;
  ctx.lastSelf = null;
  ctx.attemptShortCircuited = null;
  ctx.attemptVerifyWorkspace = null;
  if (!ctx.resumedCodingSnapshot) {
    ctx.fragmentStore = {};
    ctx.persistedFragments = [];
  }
  ctx.attemptVerification = createAttemptVerification(ctx.previousScripts);
  if (ctx.acceptanceBlockedState?.round) ctx.attemptVerification.round = ctx.acceptanceBlockedState.round;
}

async function runExecutionAttempts(ctx, executionLayers) {
  let attemptNumber = ctx.acceptanceBlockedState?.attempt ?? 1;
  while (attemptNumber <= ctx.limits.maxCodeAttempts) {
    ctx.combinedSignal.throwIfAborted();
    resetAttemptState(ctx, attemptNumber);
    try {
      const reworkResult = await runAttemptSchedule(ctx, executionLayers);
      if (reworkResult) return reworkResult;
      if (ctx.terminalResult) return ctx.terminalResult;
      if (!ctx.lastAcceptance) ctx.lastDefectSig = null;
    } finally {
      if (ctx.attemptVerifyWorkspace) {
        await rm(ctx.attemptVerifyWorkspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        ctx.attemptVerifyWorkspace = null;
      }
    }
    if (!ctx.partialCodingRecoveryPending) attemptNumber += 1;
  }
  return collectDeliveryResult(ctx, {
    status: 'failed',
    phase: ctx.lastAcceptance?.routedBy ?? 'acceptance',
    routing: ctx.lastAcceptance?.routing ?? null,
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: `Reached max coding attempts (${ctx.limits.maxCodeAttempts}) without passing independent acceptance.`,
  });
}

function failedPhase(ctx, aborted) {
  return aborted || ctx.stopOnFirstFailure ? ctx.activeNodeId ?? 'error' : 'error';
}

async function resumeReviewItemClosure(ctx, executionLayers) {
  ctx.attemptNumber = ctx.reworkPlan.attempt;
  ctx.attemptId = `attempt-${ctx.attemptNumber}`;
  ctx.attemptVerification = createAttemptVerification(ctx.reworkPlan.scripts);
  return finishReviewItemClosure(ctx, executionLayers, true);
}

/**
 * Full single-authorization end-to-end white-box SE delivery pipeline scheduler.
 * Driven by topological layers from `validateWorkflowGraph(workflowGraph).layers`
 * via the shared workflow scheduling loop in `lib/agentic/workflow/scheduler.mjs`.
 *
 * @param {import('./nodes/context.mjs').DeliveryOptions} [options]
 * @returns {Promise<Object>}
 */
export async function runAgenticDelivery(options = {}) {
  const ctx = await createDeliveryContext(options);
  try {
    const { disabled, preCodingLayers, executionLayers } = buildGreenfieldSchedule(ctx.workflowGraph);
    recordDisabledNodes(ctx, disabled);
    const afterPreCoding = await runWorkflowSchedule({
      layers: preCodingLayers,
      handlersById: NODE_HANDLERS_BY_ID,
      ctx,
      beforeNode: checkCancellation,
    });
    ctx.combinedSignal.throwIfAborted();
    if (afterPreCoding.terminalResult) return afterPreCoding.terminalResult;
    if (afterPreCoding.reworkPlan) return await resumeReviewItemClosure(afterPreCoding, executionLayers);
    return await runExecutionAttempts(afterPreCoding, executionLayers);
  } catch (cause) {
    const aborted = Boolean(ctx.signal?.aborted);
    const error = cause?.message ?? (typeof cause === 'string' ? cause : 'Agentic delivery failed.');
    const nodeId = ctx.activeNodeId;
    if (nodeId && ctx.tracer.snapshot()[nodeId]?.status === 'running') {
      ctx.tracer.finishNode(nodeId, { status: 'failed', summary: error });
    }
    return collectDeliveryResult(ctx, {
      status: 'failed',
      phase: failedPhase(ctx, aborted),
      ...(aborted ? { aborted } : {}),
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error,
    });
  } finally {
    await cleanupDeliveryContext(ctx);
  }
}

/**
 * Create the stateful agentic delivery service bound to `runAgenticDelivery`.
 * @param {Object} [options]
 */
export function createAgenticDeliveryService(options = {}) {
  return createBaseAgenticDeliveryService({
    ...options,
    runDelivery: options.runDelivery ?? runAgenticDelivery,
  });
}
