import { restoreExecution } from './delivery/checkpoint.mjs';
import {
  assertResumeWorkflowBinding,
  computeWorkflowGraphHash,
  resolveEffectiveApprovedGates,
} from './delivery/approval-guard.mjs';
import { AGENTIC_WORKFLOW_TEMPLATES } from './planning.mjs';
import {
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
} from './delivery/archive.mjs';
import { createAgenticDeliveryService as createBaseAgenticDeliveryService } from './delivery/service.mjs';
import {
  AGENTIC_BUDGET,
  allocateCodingBudget,
  cleanupDeliveryContext,
  collectDeliveryResult,
  emitStageSnapshot,
  createDeliveryContext,
} from './nodes/context.mjs';
import {
  EXECUTION_HANDLERS,
  NODE_HANDLERS_BY_ID,
  PRE_CODING_HANDLERS,
  createCustomHumanGateHandler,
} from './nodes/index.mjs';
import { getNodeSpec, isNodeEnabledInGraph } from './workflow/node-registry.mjs';
import { resolveScheduledLayers, runWorkflowSchedule } from './workflow/scheduler.mjs';
import { assertCurrentNodeEvidence } from './workflow/node-evidence.mjs';

export {
  AGENTIC_BUDGET,
  AGENTIC_WORKFLOW_TEMPLATES,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
};

const DEFAULT_PRE_CODING_ORDER = PRE_CODING_HANDLERS.map(h => h.id);
const DEFAULT_EXECUTION_ORDER = EXECUTION_HANDLERS.map(h => h.id);
const DEFAULT_PIPELINE_ORDER = [...DEFAULT_PRE_CODING_ORDER, ...DEFAULT_EXECUTION_ORDER];
const EXECUTION_RESET_GATE_IDS = Object.freeze(['coding', 'api_test', 'e2e_test', 'review', 'release']);

function buildGreenfieldSchedule(workflowGraph) {
  const { validation, executionPlan } = resolveScheduledLayers(workflowGraph, DEFAULT_PIPELINE_ORDER);
  if (validation && !validation.valid) {
    const detail = validation.issues
      .filter(item => item.level === 'error')
      .map(item => item.message)
      .join('；');
    throw new Error(`工作流图静态校验未通过，拒绝执行：${detail || '存在无效依赖配置。'}`);
  }
  const hasCustomGraph = Boolean(workflowGraph && Array.isArray(workflowGraph.nodes) && workflowGraph.nodes.length);
  if (hasCustomGraph && executionPlan) {
    return {
      preCodingLayers: executionPlan.preCodingLayers,
      executionLayers: executionPlan.executionLayers,
      executionCustomGateIds: executionPlan.executionCustomGateIds ?? [],
      nextNodeById: executionPlan.nextNodeById ?? {},
      executionPlan,
    };
  }
  return {
    preCodingLayers: DEFAULT_PRE_CODING_ORDER.map(id => [id]),
    executionLayers: DEFAULT_EXECUTION_ORDER.map(id => [id]),
    executionCustomGateIds: [],
    nextNodeById: {},
    executionPlan: null,
  };
}

function buildDeliveryHandlers(workflowGraph, nextNodeById) {
  const handlers = new Map(Object.entries(NODE_HANDLERS_BY_ID));
  const basePlanning = NODE_HANDLERS_BY_ID.planning;
  handlers.set('planning', {
    ...basePlanning,
    async onSkip(ctx) {
      if (ctx.taskPlan) return ctx;
      return basePlanning.onSkip(ctx);
    },
  });
  for (const node of workflowGraph?.nodes ?? []) {
    if (!node || getNodeSpec(node.id)) continue;
    if (node.kind === 'human_gate') {
      handlers.set(node.id, createCustomHumanGateHandler(node, { nextNodeId: nextNodeById[node.id] ?? null }));
    }
  }
  return handlers;
}

async function ensureDeterministicTaskPlan(ctx) {
  if (ctx.taskPlan || !ctx.specResult?.spec) return ctx;
  await NODE_HANDLERS_BY_ID.planning.onSkip(ctx);
  return ctx;
}

function filterApprovalsForGates(gateApprovals, approvedGates) {
  if (!Array.isArray(gateApprovals)) return null;
  if (!Array.isArray(approvedGates)) return [...gateApprovals];
  const allowed = new Set(approvedGates);
  return gateApprovals.filter(rec => rec?.nodeId && allowed.has(rec.nodeId));
}

function stampWorkflowMetadata(result, ctx) {
  if (!result || typeof result !== 'object') return result;
  if (result.greenfieldSnapshot && typeof result.greenfieldSnapshot === 'object') {
    result.greenfieldSnapshot = {
      ...result.greenfieldSnapshot,
      ...(ctx.workflowGraphHash ? { workflowGraphHash: ctx.workflowGraphHash } : {}),
      ...(ctx.workflowVersionId ? { workflowVersionId: ctx.workflowVersionId } : {}),
      ...(ctx.workflowVersionTag ? { workflowVersionTag: ctx.workflowVersionTag } : {}),
    };
  }
  const effectiveApprovals = filterApprovalsForGates(ctx.gateApprovals, result.approvedGates);
  return {
    ...result,
    ...(ctx.workflowGraphHash ? { workflowGraphHash: ctx.workflowGraphHash } : {}),
    ...(ctx.executionPlan ? { executionPlan: ctx.executionPlan } : {}),
    ...(Array.isArray(effectiveApprovals) ? { gateApprovals: effectiveApprovals } : {}),
  };
}

function wrapStageSnapshotHook(options, fallbackGraphHash, getCtx) {
  if (typeof options.onStageSnapshot !== 'function') return options.onStageSnapshot;
  return (stageId, snap) => {
    const currentCtx = getCtx();
    const activeHash = currentCtx?.workflowGraphHash ?? fallbackGraphHash;
    const rawApprovals = Array.isArray(currentCtx?.gateApprovals)
      ? currentCtx.gateApprovals
      : (Array.isArray(options.gateApprovals) ? options.gateApprovals : null);
    const effectiveApprovals = filterApprovalsForGates(rawApprovals, snap?.approvedGates);
    return options.onStageSnapshot(stageId, {
      ...snap,
      ...(Array.isArray(effectiveApprovals) ? { gateApprovals: effectiveApprovals } : {}),
      greenfieldSnapshot: snap?.greenfieldSnapshot
        ? {
          ...snap.greenfieldSnapshot,
          ...(activeHash ? { workflowGraphHash: activeHash } : {}),
          ...(options.workflowVersionId ? { workflowVersionId: options.workflowVersionId } : {}),
          ...(options.workflowVersionTag ? { workflowVersionTag: options.workflowVersionTag } : {}),
        }
        : snap?.greenfieldSnapshot,
    });
  };
}

function syncMeetingGateFlags(ctx, options) {
  const meetingNode = ctx.graphNodeById.get('meeting');
  const meetingDisabled = meetingNode?.enabled === false
    && !options.requirePrdApproval
    && options.enableRequirementsMeeting == null;
  if (meetingDisabled) {
    ctx.prdGateEnabled = false;
    ctx.runMeeting = false;
    return;
  }
  ctx.prdGateEnabled = Boolean(options.requirePrdApproval || ctx.needsHumanGate('meeting'));
  if (options.enableRequirementsMeeting == null) {
    const meetingEnabled = ctx.graphNodeById.has('meeting')
      ? meetingNode.enabled !== false
      : ctx.template === 'standard';
    ctx.runMeeting = Boolean(meetingEnabled || ctx.prdGateEnabled);
  }
}

function applyDeliveryContextGuards(ctx, options, schedule) {
  ctx.workflowGraphHash = schedule.executionPlan?.graphHash ?? computeWorkflowGraphHash(ctx.workflowGraph);
  ctx.workflowVersionId = options.workflowVersionId ?? null;
  ctx.workflowVersionTag = options.workflowVersionTag ?? null;
  ctx.gateApprovals = Array.isArray(options.gateApprovals) ? [...options.gateApprovals] : null;
  ctx.executionPlan = schedule.executionPlan;

  assertResumeWorkflowBinding({
    runId: ctx.runId,
    workflowGraph: ctx.workflowGraph,
    workflowGraphHash: ctx.workflowGraphHash,
    workflowVersionId: ctx.workflowVersionId,
    workflowVersionTag: ctx.workflowVersionTag,
    resumeFrom: ctx.resumeFrom,
  });

  const { validGates, rejectedGates, validApprovals } = resolveEffectiveApprovedGates({
    approvedGates: options.approvedGates,
    gateApprovals: options.gateApprovals,
    workflowGraph: ctx.workflowGraph,
    workflowGraphHash: ctx.workflowGraphHash,
    workflowVersionId: ctx.workflowVersionId,
    workflowVersionTag: ctx.workflowVersionTag,
    runId: ctx.runId,
  });
  ctx.approvedGateSet.clear();
  for (const id of validGates) ctx.approvedGateSet.add(id);
  ctx.gateApprovals = Array.isArray(options.gateApprovals) || validApprovals.length ? validApprovals : null;
  syncMeetingGateFlags(ctx, options);
  if (rejectedGates.length) {
    ctx.tracer.log(
      'intake',
      'warn',
      'approval_version_mismatch',
      `已忽略无效、未绑定或与当前工作流版本/运行不匹配的审批记录：${rejectedGates.join(', ')}。`,
    );
  }
}

function resetAttemptGateApprovals(current, resetGateIds) {
  const resetSet = new Set(resetGateIds);
  for (const id of resetGateIds) current.approvedGateSet.delete(id);
  if (Array.isArray(current.gateApprovals)) {
    current.gateApprovals = current.gateApprovals.filter(rec => !resetSet.has(rec?.nodeId));
  }
}

async function runExecutionAttempts(ctx, executionLayers, handlersById, executionCustomGateIds) {
  let current = ctx;
  await ensureDeterministicTaskPlan(current);
  const restored = ctx.gfResume?.execution;
  if (restored || ctx.codingDraft) allocateCodingBudget(ctx, ctx.taskPlan?.tasks?.length ?? 0);
  const first = restored?.attemptNumber ?? 1;
  const resetGateIds = [...EXECUTION_RESET_GATE_IDS, ...executionCustomGateIds];
  for (let attemptNumber = first; attemptNumber <= current.limits.maxCodeAttempts; attemptNumber += 1) {
    current.combinedSignal.throwIfAborted();
    current.attemptNumber = attemptNumber;
    current.attemptId = `attempt-${attemptNumber}`;
    current.lastCoding = null;
    current.lastAcceptance = null;
    current.lastSelf = null;
    current.acceptanceStage = null;
    current.httpDraft = null;
    if (restored && attemptNumber === first) restoreExecution(current, restored);
    if (attemptNumber > first) resetAttemptGateApprovals(current, resetGateIds);
    current = await runWorkflowSchedule({
      layers: executionLayers,
      handlersById,
      ctx: current,
      shouldStop: state => Boolean(state.terminalResult || state.lastCoding?.status === 'failed'),
      afterNode: assertCurrentNodeEvidence,
      strictHandlers: true,
    });
    if (current.terminalResult) return stampWorkflowMetadata(current.terminalResult, current);
  }
  return stampWorkflowMetadata(collectDeliveryResult(current, {
    status: 'failed',
    phase: 'acceptance',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: `Reached max coding attempts (${current.limits.maxCodeAttempts}) without passing independent acceptance.`,
  }), current);
}

async function recordDeliveryFailure(ctx, cause) {
  cause = ctx.firstStageError ?? cause;
  const failedNode = Object.values(ctx.tracer.snapshot()).findLast(n => n.status === 'running')?.nodeId;
  if (failedNode) {
    ctx.tracer.finishNode(failedNode, { status: 'failed', summary: cause?.message || '执行中断' });
    await emitStageSnapshot(ctx, failedNode);
  }
  return stampWorkflowMetadata(collectDeliveryResult(ctx, {
    status: 'failed',
    phase: failedNode || cause?.nodeId || 'error',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: cause?.message ?? 'Agentic delivery failed.',
    errorCode: cause?.code ?? null,
  }), ctx);
}

/**
 * Full single-authorization end-to-end white-box SE delivery pipeline scheduler.
 * Driven by compiled execution plans from `validateWorkflowGraph(workflowGraph)`
 * via the shared workflow scheduling loop in `lib/agentic/workflow/scheduler.mjs`.
 *
 * @param {import('./nodes/context.mjs').DeliveryOptions} [options]
 * @returns {Promise<Object>}
 */
export async function runAgenticDelivery(options = {}) {
  const workflowGraphHash = computeWorkflowGraphHash(options.workflowGraph);
  let activeCtx = null;
  const ctx = await createDeliveryContext({
    ...options,
    onStageSnapshot: wrapStageSnapshotHook(options, workflowGraphHash, () => activeCtx),
  });
  activeCtx = ctx;
  try {
    const schedule = buildGreenfieldSchedule(ctx.workflowGraph);
    applyDeliveryContextGuards(ctx, options, schedule);
    const handlersById = buildDeliveryHandlers(ctx.workflowGraph, schedule.nextNodeById);
    const planningDisabled = !isNodeEnabledInGraph(ctx.workflowGraph, 'planning', true);

    const afterPreCoding = await runWorkflowSchedule({
      layers: schedule.preCodingLayers,
      handlersById,
      ctx,
      afterNode: assertCurrentNodeEvidence,
      strictHandlers: true,
      async beforeNode(current, nodeId) {
        if (nodeId === 'design_review' && planningDisabled) {
          await ensureDeterministicTaskPlan(current);
        }
        return true;
      },
    });
    if (afterPreCoding.terminalResult) return stampWorkflowMetadata(afterPreCoding.terminalResult, afterPreCoding);
    await ensureDeterministicTaskPlan(afterPreCoding);
    if (afterPreCoding.preliminaryReview && afterPreCoding.taskPlan) {
      await handlersById.get('design_review').run(afterPreCoding);
      if (afterPreCoding.terminalResult) return stampWorkflowMetadata(afterPreCoding.terminalResult, afterPreCoding);
    }
    return await runExecutionAttempts(
      afterPreCoding,
      schedule.executionLayers,
      handlersById,
      schedule.executionCustomGateIds,
    );
  } catch (cause) {
    return await recordDeliveryFailure(ctx, cause);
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
    budget: AGENTIC_BUDGET,
    ...options,
    runDelivery: options.runDelivery ?? runAgenticDelivery,
  });
}
