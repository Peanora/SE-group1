import { restoreExecution } from './delivery/checkpoint.mjs';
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
import { EXECUTION_HANDLERS, NODE_HANDLERS_BY_ID, PRE_CODING_HANDLERS } from './nodes/index.mjs';
import { PRE_CODING_NODE_IDS } from './workflow/node-registry.mjs';
import { filterScheduledLayers, resolveScheduledLayers, runWorkflowSchedule } from './workflow/scheduler.mjs';

export {
  AGENTIC_BUDGET,
  AGENTIC_WORKFLOW_TEMPLATES,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
};

const DEFAULT_PRE_CODING_ORDER = PRE_CODING_HANDLERS.map(h => h.id);
const PRE_CODING_ID_SET = new Set(PRE_CODING_NODE_IDS);
const DEFAULT_EXECUTION_ORDER = EXECUTION_HANDLERS.map(h => h.id);
const DEFAULT_PIPELINE_ORDER = [...DEFAULT_PRE_CODING_ORDER, ...DEFAULT_EXECUTION_ORDER];
const EXECUTION_GRAPH_TO_HANDLER = new Map([
  ['coding', 'coding'],
  ['api_test', 'acceptance'],
  ['e2e_test', 'acceptance'],
  ['review', 'acceptance'],
  ['acceptance', 'acceptance'],
  ['release', 'release'],
]);

function mapExecutionLayers(layers) {
  const seen = new Set();
  const mapped = [];
  for (const layer of layers) {
    const ids = [];
    for (const graphId of layer) {
      const handlerId = EXECUTION_GRAPH_TO_HANDLER.get(graphId);
      if (handlerId && !seen.has(handlerId)) {
        seen.add(handlerId);
        ids.push(handlerId);
      }
    }
    if (ids.length) mapped.push(ids);
  }
  return mapped;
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
  const hasCustomGraph = Boolean(workflowGraph && Array.isArray(workflowGraph.nodes) && workflowGraph.nodes.length);
  const preCodingLayers = hasCustomGraph
    ? filterScheduledLayers(layers, PRE_CODING_ID_SET)
    : DEFAULT_PRE_CODING_ORDER.map(id => [id]);
  const executionLayers = hasCustomGraph
    ? mapExecutionLayers(layers)
    : DEFAULT_EXECUTION_ORDER.map(id => [id]);
  return { preCodingLayers, executionLayers };
}

async function runExecutionAttempts(ctx, executionLayers) {
  let current = ctx;
  const restored = ctx.gfResume?.execution;
  if (restored || ctx.codingDraft) allocateCodingBudget(ctx, ctx.taskPlan?.tasks?.length ?? 0);
  const first = restored?.attemptNumber ?? 1;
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
    if (attemptNumber > first) {
      for (const id of ['coding', 'api_test', 'e2e_test', 'review', 'release']) current.approvedGateSet.delete(id);
    }
    current = await runWorkflowSchedule({
      layers: executionLayers,
      handlersById: NODE_HANDLERS_BY_ID,
      ctx: current,
    });
    if (current.terminalResult) return current.terminalResult;
  }
  return collectDeliveryResult(current, {
    status: 'failed',
    phase: 'acceptance',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: `Reached max coding attempts (${current.limits.maxCodeAttempts}) without passing independent acceptance.`,
  });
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
    const { preCodingLayers, executionLayers } = buildGreenfieldSchedule(ctx.workflowGraph);
    const afterPreCoding = await runWorkflowSchedule({
      layers: preCodingLayers,
      handlersById: NODE_HANDLERS_BY_ID,
      ctx,
    });
    if (afterPreCoding.terminalResult) return afterPreCoding.terminalResult;
    if (afterPreCoding.preliminaryReview && afterPreCoding.taskPlan) {
      await NODE_HANDLERS_BY_ID.design_review.run(afterPreCoding);
      if (afterPreCoding.terminalResult) return afterPreCoding.terminalResult;
    }
    return await runExecutionAttempts(afterPreCoding, executionLayers);
  } catch (cause) {
    const failedNode = Object.values(ctx.tracer.snapshot()).findLast(n => n.status === 'running')?.nodeId;
    if (failedNode) {
      ctx.tracer.finishNode(failedNode, { status: 'failed', summary: cause?.message || '执行中断' });
      await emitStageSnapshot(ctx, failedNode);
    }
    return collectDeliveryResult(ctx, {
      status: 'failed',
      phase: failedNode || 'error',
      delivery: null,
      releaseVerification: null,
      zipBytes: null,
      error: cause?.message ?? 'Agentic delivery failed.',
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
    budget: AGENTIC_BUDGET,
    ...options,
    runDelivery: options.runDelivery ?? runAgenticDelivery,
  });
}
