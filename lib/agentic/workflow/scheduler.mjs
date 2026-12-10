import { isDeepStrictEqual } from 'node:util';
import { validateWorkflowGraph } from '../workflow-validator.mjs';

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
    };
  }
  const layers = defaultOrder.map(id => [id]);
  return { layers, orderedIds: [...defaultOrder], validation: null };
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

async function runHandler(current, handler) {
  if (!handler) return current;
  if (handler.shouldRun(current)) return handler.run(current);
  return handler.onSkip ? handler.onSkip(current) : current;
}

async function executeScheduledNode({ current, nodeId, resolveHandler, beforeNode, afterNode, shouldStop }) {
  if (typeof beforeNode === 'function') {
    const proceed = await beforeNode(current, nodeId);
    if (proceed === false || shouldStop(current)) return current;
  }
  const next = await runHandler(current, resolveHandler(nodeId));
  if (!shouldStop(next) && typeof afterNode === 'function') {
    await afterNode(next, nodeId);
  }
  return next;
}

function copyParallelContext(current) {
  return Object.fromEntries(Object.entries(current).map(([key, value]) => {
    try {
      const cloned = structuredClone(value);
      return [key, isDeepStrictEqual(value, cloned) ? cloned : value];
    } catch {
      // Shared services and callbacks must themselves support concurrent use.
      return [key, value];
    }
  }));
}

function mergeParallelContexts(current, branches) {
  const updates = new Map();
  for (const branch of branches) {
    for (const [key, value] of Object.entries(branch)) {
      if (isDeepStrictEqual(current[key], value)) continue;
      if (updates.has(key) && !isDeepStrictEqual(updates.get(key), value)) {
        throw new Error(`Parallel workflow handlers returned conflicting updates for "${key}".`);
      }
      updates.set(key, value);
    }
  }
  return Object.assign(current, Object.fromEntries(updates));
}

async function executeParallelLayer({ current, layerIds, handlers, beforeNode, afterNode, shouldStop }) {
  const runnable = [];
  for (const [index, nodeId] of layerIds.entries()) {
    const proceed = await beforeNode?.(current, nodeId);
    if (shouldStop(current)) return current;
    if (proceed !== false) runnable.push({ nodeId, handler: handlers[index] });
  }
  const outcomes = await Promise.all(runnable.map(async ({ handler }) => {
    try {
      return { context: await runHandler(copyParallelContext(current), handler) };
    } catch (error) {
      return { error, failed: true };
    }
  }));
  const failure = outcomes.find(outcome => outcome.failed);
  if (failure) throw failure.error;
  const next = mergeParallelContexts(current, outcomes.map(outcome => outcome.context));
  for (const { nodeId } of runnable) {
    if (shouldStop(next)) break;
    await afterNode?.(next, nodeId);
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
 */
export async function runWorkflowSchedule({
  layers,
  handlersById,
  ctx,
  beforeNode = null,
  afterNode = null,
  shouldStop = current => Boolean(current?.terminalResult),
}) {
  let current = ctx;
  const resolveHandler = id => (handlersById instanceof Map ? handlersById.get(id) : handlersById?.[id]);

  for (const layerIds of layers) {
    if (shouldStop(current)) return current;
    const handlers = layerIds.map(resolveHandler);
    if (layerIds.length >= 2 && handlers.every(handler => handler?.parallelSafe === true)) {
      current = await executeParallelLayer({ current, layerIds, handlers, beforeNode, afterNode, shouldStop });
      continue;
    }
    for (const nodeId of layerIds) {
      if (shouldStop(current)) return current;
      current = await executeScheduledNode({ current, nodeId, resolveHandler, beforeNode, afterNode, shouldStop });
      if (shouldStop(current)) return current;
    }
  }
  return current;
}
