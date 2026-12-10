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
const EXECUTION_GRAPH_TO_HANDLER = new Map([
  ['coding', 'coding'],
  ['api_test', 'acceptance'],
  ['e2e_test', 'acceptance'],
  ['review', 'acceptance'],
  ['acceptance', 'acceptance'],
  ['release', 'release'],
]);

function appendMissingLayers(filteredLayers, defaultOrder, disabled) {
  const present = new Set(filteredLayers.flat());
  const missing = defaultOrder.filter(id => !present.has(id) && !disabled.has(id)).map(id => [id]);
  return [...filteredLayers, ...missing];
}

function mapExecutionLayers(layers, disabled) {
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
  if (seen.has('release') && !seen.has('acceptance') && !disabled.has('acceptance')) {
    const releaseLayer = mapped.findIndex(layer => layer.includes('release'));
    mapped.splice(releaseLayer, 0, ['acceptance']);
  }
  return appendMissingLayers(mapped, DEFAULT_EXECUTION_ORDER, disabled);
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
    executionLayers: mapExecutionLayers(enabledLayers, disabled),
  };
}

function recordDisabledNodes(ctx, disabled) {
  for (const id of disabled) {
    if (['api_test', 'e2e_test', 'review'].includes(id)) continue;
    ctx.tracer.finishNode(id, { status: 'skipped', summary: '此节点已按工作流配置跳过。' });
  }
  if (disabled.has('spec') && !ctx.specResult) {
    const { spec, specHash } = normalizeSpec(null, ctx.effectiveRequirements);
    ctx.specResult = { spec, specHash, specMarkdown: renderSpecMarkdown(spec, ctx.effectiveRequirements) };
  }
}

async function runExecutionAttempts(ctx, executionLayers) {
  let current = ctx;
  for (let attemptNumber = 1; attemptNumber <= current.limits.maxCodeAttempts; attemptNumber += 1) {
    current.combinedSignal.throwIfAborted();
    current.attemptNumber = attemptNumber;
    current.attemptId = `attempt-${attemptNumber}`;
    current.lastCoding = null;
    current.lastAcceptance = null;
    current.lastSelf = null;
    current = await runWorkflowSchedule({
      layers: executionLayers,
      handlersById: NODE_HANDLERS_BY_ID,
      ctx: current,
    });
    await emitStageSnapshot(current, current.lastAcceptance ? 'acceptance' : 'coding');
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
    const { disabled, preCodingLayers, executionLayers } = buildGreenfieldSchedule(ctx.workflowGraph);
    recordDisabledNodes(ctx, disabled);
    const afterPreCoding = await runWorkflowSchedule({
      layers: preCodingLayers,
      handlersById: NODE_HANDLERS_BY_ID,
      ctx,
    });
    if (afterPreCoding.terminalResult) return afterPreCoding.terminalResult;
    return await runExecutionAttempts(afterPreCoding, executionLayers);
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
