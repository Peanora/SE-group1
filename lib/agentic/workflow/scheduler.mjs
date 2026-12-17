import { validateWorkflowGraph } from '../workflow-validator.mjs';
import { decideBatch, serialDecisions } from './router.mjs';
import { topologicalLayers } from './topology.mjs';

// Interactive plans are extended between turns. Validate before dispatch, including
// self-loops and missing predecessors that a partial software graph may filter out.
export function compileTaskLayers(tasks) {
  const byId = new Map(tasks.map(({ id, after }) => [id, { id, dependsOn: after }]));
  if (byId.size !== tasks.length) throw Error('节点 id 重复。');
  for (const [id, node] of byId)
    for (const dep of node.dependsOn) {
      if (dep === id) throw Error('任务依赖存在循环 · ' + id);
      if (!byId.has(dep)) throw Error('未找到依赖节点 ' + dep);
    }
  const { layers, cycleNodes } = topologicalLayers(byId);
  if (cycleNodes.length) throw Error('任务依赖存在循环 · ' + cycleNodes.join('、'));
  return layers;
}

// Same scheduler as a locked software workflow, with a live evidence frontier.
// Only disjoint worker drafts may share a wave. Local mutations and approvals
// always run alone and the next decision reads the new state.
export async function runTaskSchedule({ plan, current, signal, dispatch, waiting, eligible = () => true }) {
  const layers = compileTaskLayers([...plan.values()]);
  const waves = new Map(layers.flatMap((layer, i) => layer.map(id => [id, i])));
  const tickets = () =>
    [...plan.values()].map(node => {
      const row = current.get(node.id);
      const status =
          row.status === 'passed' ? 'completed' : ['queued', 'blocked'].includes(row.status) && eligible(node) ? 'pending' : row.status;
      return {
        id: node.id,
        deps: node.after,
        status,
        evidence: { digest: row.evidence },
        writes: (node.outputs || []).map(s => s.toLowerCase()),
        rule:
          node.kind === 'development'
            ? '等候用户确认后执行研发工作流'
            : node.after.length
              ? '前置步骤已有验收记录'
              : '没有未完成的依赖',
      };
    });
  await runSchedule({
    shouldStop: waiting,
    next() {
      signal.throwIfAborted();
      const ready = decideBatch(tickets());
      const single = ready.find(d => plan.get(d.id).kind === 'development') ?? ready.find(d => plan.get(d.id).kind !== 'worker');
      return single ? [single] : ready;
    },
    async execute(batch) {
      const nodes = batch.map(({ id, reason }) => {
        const row = current.get(id);
        row.wave = waves.get(id);
        row.reason = reason;
        return plan.get(id);
      });
      await dispatch(nodes);
      if (nodes.every(n => ['queued', 'blocked'].includes(current.get(n.id).status) && !current.get(n.id).retry))
        throw Error('任务调度没有推进。');
    },
  });
}

async function runSchedule({ shouldStop, next, execute }) {
  while (!shouldStop()) {
    const batch = next();
    if (!batch.length) break;
    await execute(batch);
  }
}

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

  const decisions = serialDecisions(layers);
  let index = 0;
  await runSchedule({
    shouldStop: () => shouldStop(current),
    next: () => index < decisions.length ? [decisions[index++]] : [],
    async execute([decision]) {
      const nodeId = decision.id;
      onRouting?.(decision);
      current?.tracer?.log?.(nodeId, 'info', 'routing', decision.reason, JSON.stringify(decision));
      current = await executeScheduledNode({ current, nodeId, resolveHandler, beforeNode, afterNode, shouldStop, strictHandlers });
    },
  });
  return current;
}
