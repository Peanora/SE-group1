import { AGENTIC_WORKFLOW_TEMPLATES } from './planning.mjs';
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
} from './nodes/context.mjs';
import { EXECUTION_HANDLERS, NODE_HANDLERS_BY_ID, PRE_CODING_HANDLERS } from './nodes/index.mjs';
import { filterScheduledLayers, resolveScheduledLayers, runWorkflowSchedule } from './workflow/scheduler.mjs';

export {
  AGENTIC_BUDGET,
  AGENTIC_WORKFLOW_TEMPLATES,
  sealAgenticDeliveryArchive,
  verifyAgenticDeliveryArchive,
};

const DEFAULT_PRE_CODING_ORDER = PRE_CODING_HANDLERS.map(h => h.id);
const PRE_CODING_ID_SET = new Set(DEFAULT_PRE_CODING_ORDER);
const EXECUTION_LAYERS = EXECUTION_HANDLERS.map(h => [h.id]);

function buildPreCodingLayers(workflowGraph) {
  const { layers } = resolveScheduledLayers(workflowGraph, DEFAULT_PRE_CODING_ORDER);
  const filtered = filterScheduledLayers(layers, PRE_CODING_ID_SET);
  const present = new Set(filtered.flat());
  const missing = DEFAULT_PRE_CODING_ORDER.filter(id => !present.has(id)).map(id => [id]);
  return [...filtered, ...missing];
}

async function runExecutionAttempts(ctx) {
  let current = ctx;
  for (let attemptNumber = 1; attemptNumber <= current.limits.maxCodeAttempts; attemptNumber += 1) {
    current.combinedSignal.throwIfAborted();
    current.attemptNumber = attemptNumber;
    current.attemptId = `attempt-${attemptNumber}`;
    current.lastCoding = null;
    current.lastAcceptance = null;
    current.lastSelf = null;
    current = await runWorkflowSchedule({
      layers: EXECUTION_LAYERS,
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
    const preCodingLayers = buildPreCodingLayers(ctx.workflowGraph);
    const afterPreCoding = await runWorkflowSchedule({
      layers: preCodingLayers,
      handlersById: NODE_HANDLERS_BY_ID,
      ctx,
    });
    if (afterPreCoding.terminalResult) return afterPreCoding.terminalResult;
    return await runExecutionAttempts(afterPreCoding);
  } catch (cause) {
    return collectDeliveryResult(ctx, {
      status: 'failed',
      phase: 'error',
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
