import { buildHandoffContract } from '../context.mjs';
import { emitStageSnapshot, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';

function applyGateTraceMeta(trace, title) {
  if (!trace) return;
  trace.title = title;
  trace.agentRole = '人工审批门禁';
  trace.mode = 'human_gate';
}

function buildGateHandoff(nodeId, title, nextNodeId, workflowGraphHash) {
  if (!nextNodeId) return null;
  return buildHandoffContract({
    fromNode: nodeId,
    toNode: nextNodeId,
    summary: `人工审批门禁「${title}」已放行，交接至下游节点「${nextNodeId}」。`,
    artifactHashes: workflowGraphHash ? { workflowGraphHash } : {},
  });
}

function ensureApprovedGateTrace(ctx, { nodeId, title, nodeConfig, nextNodeId }) {
  const existing = ctx.tracer.snapshot()[nodeId];
  if (existing?.status === 'passed') return;
  if (!existing?.startedAt) {
    const started = ctx.tracer.startNode(nodeId, {
      attempt: Math.max(1, ctx.attemptNumber || 1),
      summary: `人工审批门禁「${title}」已验证批准，准备继续执行。`,
      inputContext: {
        kind: 'human_gate',
        dependsOn: nodeConfig.dependsOn ?? [],
        nextNodeId,
        workflowGraphHash: ctx.workflowGraphHash ?? null,
      },
    });
    applyGateTraceMeta(started, title);
  }
  const finished = ctx.tracer.finishNode(nodeId, {
    status: 'passed',
    summary: `人工审批门禁「${title}」已批准，继续执行后续阶段。`,
    handoffToNext: buildGateHandoff(nodeId, title, nextNodeId, ctx.workflowGraphHash),
  });
  applyGateTraceMeta(finished, title);
}

/**
 * Create an executable handler for a custom greenfield `human_gate` node.
 * Guarantees real pausing with white-box trace before downstream nodes run,
 * and clean resumption along the original graph after approval.
 *
 * @param {Object} nodeConfig
 * @param {{ nextNodeId?: string|null }} [options]
 * @returns {import('./context.mjs').DeliveryNodeHandler}
 */
export function createCustomHumanGateHandler(nodeConfig, { nextNodeId = null } = {}) {
  const nodeId = nodeConfig.id;
  const title = nodeConfig.title || nodeId;

  return {
    id: nodeId,

    shouldRun(ctx) {
      if (ctx.terminalResult) return false;
      return nodeConfig.enabled !== false;
    },

    onSkip(ctx) {
      if (nodeConfig.enabled === false) {
        const trace = ctx.tracer.finishNode(nodeId, {
          status: 'skipped',
          summary: `已按工作流配置跳过人工审批门禁「${title}」。`,
        });
        applyGateTraceMeta(trace, title);
      }
      return ctx;
    },

    async run(ctx) {
      if (!ctx.needsHumanGate(nodeId)) {
        ensureApprovedGateTrace(ctx, { nodeId, title, nodeConfig, nextNodeId });
        if (ctx.isPauseRequested?.() && nextNodeId) {
          await emitStageSnapshot(ctx, nodeId);
          ctx.terminalResult = pauseAtSafeBoundary(ctx, nextNodeId);
        }
        return ctx;
      }

      const note = ctx.nodeNotes?.[nodeId] ?? null;
      const started = ctx.tracer.startNode(nodeId, {
        attempt: Math.max(1, ctx.attemptNumber || 1),
        summary: `到达人工审批门禁「${title}」，等待人工确认后继续。`,
        inputContext: {
          kind: 'human_gate',
          dependsOn: nodeConfig.dependsOn ?? [],
          nextNodeId,
          workflowGraphHash: ctx.workflowGraphHash ?? null,
          ...(note ? { note } : {}),
        },
      });
      applyGateTraceMeta(started, title);
      await emitStageSnapshot(ctx, nodeId);
      ctx.terminalResult = pauseForHumanGate(ctx, nodeId, title);
      return ctx;
    },
  };
}
