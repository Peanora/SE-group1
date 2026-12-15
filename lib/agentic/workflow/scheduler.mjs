import { validateWorkflowGraph } from '../workflow-validator.mjs';
import { serialDecisions } from './router.mjs';

/**
 * Resolve topological execution layers from a workflowGraph using validateWorkflowGraph().
 * Falls back to single-node layers from defaultOrder when no custom workflowGraph is provided.
 *
 * @param {Object|null} workflowGraph
 * @param {string[]} [defaultOrder]
 * @returns {{ layers: string[][], orderedIds: string[], validation: Object|null }}
 */
export function resolveScheduledLayers(workflowGraph, defaultOrder = []) {
  if (workflowGraph && Array.isArray(workflowGraph.nodes) && workflowGraph.nodes.length > 0) {
    const validation = validateWorkflowGraph(workflowGraph);
    const layers = Array.isArray(validation.layers) && validation.layers.length > 0
      ? validation.layers
      : workflowGraph.nodes.map(n => [n.id]);
    return {
      layers,
      orderedIds: layers.flat(),
      validation,
      executionPlan: validation.executionPlan ?? null,
    };
  }
  const layers = defaultOrder.map(id => [id]);
  return { layers, orderedIds: [...defaultOrder], validation: null, executionPlan: null };
}

/**
 * Filter topological layers to a target subset of node IDs while preserving layer ordering.
 *
 * @param {string[][]} layers
 * @param {Set<string>} allowedIds
 * @returns {string[][]}
 */
export function filterScheduledLayers(layers, allowedIds) {
  return layers
    .map(layer => layer.filter(id => allowedIds.has(id)))
    .filter(layer => layer.length > 0);
}

async function executeScheduledNode({ current, nodeId, resolveHandler, beforeNode, afterNode, shouldStop, strictHandlers }) {
  if (typeof beforeNode === 'function') {
    const proceed = await beforeNode(current, nodeId);
    if (proceed === false || shouldStop(current)) return current;
  }
  const handler = resolveHandler(nodeId);
  if (!handler && strictHandlers) {
    throw new Error(`工作流节点「${nodeId}」缺少可执行处理器，拒绝静默跳过。`);
  }
  let next = current;
  if (handler) {
    next = handler.shouldRun(next)
      ? await handler.run(next)
      : (handler.onSkip ? await handler.onSkip(next) : next);
  }
  if (!shouldStop(next) && typeof afterNode === 'function') {
    await afterNode(next, nodeId);
  }
  return next;
}

/**
 * Shared topological workflow scheduling loop used by both greenfield and brownfield engines.
 *
 * @param {Object} options
 * @param {string[][]} options.layers
 * @param {Record<string, Object>|Map<string, Object>} options.handlersById
 * @param {Object} options.ctx
 * @param {(ctx: Object, nodeId: string) => Promise<boolean|Object>|boolean|Object} [options.beforeNode]
 * @param {(ctx: Object, nodeId: string) => Promise<void>|void} [options.afterNode]
 * @param {(ctx: Object) => boolean} [options.shouldStop]
 * @param {(decision: object) => void} [options.onRouting]
 */
export async function runWorkflowSchedule({
  layers,
  handlersById,
  ctx,
  beforeNode = null,
  afterNode = null,
  shouldStop = current => Boolean(current?.terminalResult),
  strictHandlers = false,
  onRouting = null,
}) {
  let current = ctx;
  const resolveHandler = id => (handlersById instanceof Map ? handlersById.get(id) : handlersById?.[id]);

  for (const decision of serialDecisions(layers)) {
    if (shouldStop(current)) return current;
    const nodeId = decision.id;
    onRouting?.(decision);
    current?.tracer?.log?.(nodeId, 'info', 'routing', decision.reason, JSON.stringify(decision));
    current = await executeScheduledNode({ current, nodeId, resolveHandler, beforeNode, afterNode, shouldStop, strictHandlers });
    if (shouldStop(current)) return current;
  }
  return current;
}
