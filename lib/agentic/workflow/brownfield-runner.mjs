import { randomUUID } from 'node:crypto';
import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft } from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { createPipelineTracer, digestText } from '../context.mjs';
import { createContextTelemetry, estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { buildDeliverySummary } from '../reports.mjs';
import { normalizeWorkflowGraphDraft, validateWorkflowGraph } from '../workflow-validator.mjs';
import { executeBrownfieldNode } from './brownfield-nodes.mjs';
import { resolveScheduledLayers, runWorkflowSchedule } from './scheduler.mjs';

const BROWNFIELD_MAX_INPUT_TOKENS = 2_000_000;

function buildBrownfieldTelemetryEntry(opts, estimatedInputTokens) {
  const first = Array.isArray(opts?.messages) ? opts.messages[0] : null;
  const prefixText = first?.role === 'system' && first.content ? String(first.content) : '';
  const purpose = opts?.purpose || 'brownfield_chat';
  return {
    purpose,
    estimatedInputTokens,
    compacted: Boolean(opts?._compacted),
    sharded: /_shard_\d+$/u.test(purpose),
    systemPrefixHash: prefixText ? digestText(prefixText) : null,
    systemPrefixTokens: prefixText ? estimateTokens(prefixText) : 0,
  };
}

function receiptUsageFields(receipt) {
  return {
    actualInputTokens: receipt?.inputTokens ?? null,
    cachedInputTokens: receipt?.cachedInputTokens ?? null,
  };
}

function createBrownfieldGuardedResolver(resolveLlm, contextTelemetry, maxTotalInputTokens = BROWNFIELD_MAX_INPUT_TOKENS) {
  return role => {
    const base = resolveLlm(role);
    return {
      ...base,
      async chat(opts) {
        const estimatedInputTokens = estimateMessagesTokens(opts?.messages, opts?.tools);
        const reservation = contextTelemetry.reserveInputBudget(estimatedInputTokens, maxTotalInputTokens);
        const baseEntry = buildBrownfieldTelemetryEntry(opts, estimatedInputTokens);
        try {
          const result = await base.chat(opts);
          contextTelemetry.settleReservation(reservation, { ...baseEntry, ...receiptUsageFields(result?.receipt) });
          return result;
        } catch (err) {
          contextTelemetry.releaseReservation(reservation, err?.receipt ? { ...baseEntry, ...receiptUsageFields(err.receipt) } : null);
          throw err;
        }
      },
    };
  };
}

export function orderedNodeIds(draft) {
  return resolveScheduledLayers(draft).orderedIds;
}

function sliceLayersFromNode(layers, startFromNodeId) {
  if (!startFromNodeId) return layers;
  const flat = layers.flat();
  const idx = flat.indexOf(startFromNodeId);
  if (idx <= 0) return layers;
  const remaining = new Set(flat.slice(idx));
  return layers.map(layer => layer.filter(id => remaining.has(id))).filter(layer => layer.length > 0);
}

async function handleBrownfieldRunError(engine, projectId, runId, tracer, error, contextTelemetry = null) {
  const msg = error?.message || String(error);
  const telSnapshot = contextTelemetry?.snapshot?.() ?? null;
  await engine.persistRun(projectId, runId, r => {
    r.status = 'failed';
    if (telSnapshot) r.contextTelemetry = telSnapshot;
    const summary = buildDeliverySummary({
      status: 'failed',
      phase: r.currentNodeId || 'coding',
      error: msg,
      errorCode: error?.code ?? null,
      executionMode: 'brownfield',
      spec: r.spec ?? null,
      nodeTraces: tracer.snapshot(),
      artifacts: tracer.listArtifacts(),
      brownfieldState: r.brownfieldState ?? null,
      gitBranch: r.gitBranch || null,
      usage: r.automaticDelivery?.usage ?? null,
      contextTelemetry: telSnapshot ?? r.contextTelemetry ?? null,
    });
    const { markdown: summaryMd, ...summaryData } = summary;
    r.deliverySummary = summaryData;
    tracer.registerArtifact({ nodeId: 'release', name: 'DELIVERY-SUMMARY.md', title: '交付总览报告（1+3 主入口）', stageId: 'export', kind: 'markdown', tier: 'summary', content: summaryMd });
    r.nodeTraces = tracer.snapshot();
    r.artifacts = tracer.listArtifacts();
    r.automaticDelivery = {
      ...(r.automaticDelivery || {}),
      engine: 'agentic',
      executionMode: 'brownfield',
      status: 'failed',
      error: msg,
    };
  });
  engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'failed', message: msg } });
  return engine.store.getRun(projectId, runId).run;
}

function createBrownfieldNodeHandlers(nodeById) {
  const handlers = new Map();
  for (const [nodeId, cfg] of nodeById.entries()) {
    handlers.set(nodeId, {
      id: nodeId,
      shouldRun(ctx) {
        if (cfg.enabled === false) return false;
        const existingTrace = ctx.tracer.snapshot()[nodeId];
        return !(!ctx.startFromNodeId && existingTrace?.status === 'passed' && nodeId !== 'intake');
      },
      async onSkip(ctx) {
        if (cfg.enabled === false) {
          ctx.tracer.finishNode(nodeId, { status: 'skipped', summary: '用户已在可编辑流程中禁用该节点，状态机自动跳过。' });
          ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'skipped' } });
          await ctx.syncNow('running', nodeId);
        }
        return ctx;
      },
      async run(ctx) {
        const existingTrace = ctx.tracer.snapshot()[nodeId];
        const attemptStartedAt = new Date().toISOString();
        const attemptId = `att-${randomUUID().slice(0, 8)}`;
        const t0 = Date.now();
        const attemptNo = (existingTrace?.attempt || 0) + 1;
        ctx.engine.store.recordNodeAttempt?.(ctx.runId, { id: attemptId, nodeId, attemptNo, status: 'running', startedAt: attemptStartedAt });
        ctx.tracer.startNode(nodeId, { attempt: attemptNo });
        ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'running', title: cfg.title } });
        await ctx.syncNow('running', nodeId);

        await executeBrownfieldNode(nodeId, cfg, {
          projectId: ctx.projectId, runId: ctx.runId, project: ctx.project, run: ctx.run, graph: ctx.graph,
          state: ctx.state, requirements: ctx.requirements, startFromNodeId: ctx.startFromNodeId, humanFeedback: ctx.humanFeedback,
          tracer: ctx.tracer, ac: ctx.ac, receipts: ctx.receipts, store: ctx.engine.store, emitSse: ctx.engine.emitSse,
          resolveLlm: ctx.guardedResolveLlm, contextTelemetry: ctx.contextTelemetry, worktreesRoot: ctx.engine.worktreesRoot,
          runRepoVerify: ctx.engine.runRepoVerify || null, inspectWorktree: ctx.engine.inspectWorktree || null,
        });

        const trace = ctx.tracer.snapshot()[nodeId];
        const summary = trace?.summary || '';
        const needsHuman = Boolean(cfg.requireHumanApproval || cfg.kind === 'human_gate' || trace?.meetingAudit?.blockers?.length);
        ctx.engine.store.recordNodeAttempt?.(ctx.runId, { id: attemptId, nodeId, attemptNo, status: 'passed', startedAt: attemptStartedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, summary });
        if (needsHuman) {
          await ctx.syncNow('awaiting_human', nodeId, r => {
            r.controlMetrics = {
              ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
              humanGates: (r.controlMetrics?.humanGates || 0) + 1,
            };
            r.pendingHumanNodeId = nodeId;
          });
          ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'passed', summary } });
          ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'awaiting_human', pendingNodeId: nodeId, message: `节点「${cfg.title}」已完成，等待人工确认或提出修订意见。` } });
          ctx.terminalResult = ctx.engine.store.getRun(ctx.projectId, ctx.runId).run;
          return ctx;
        }
        await ctx.syncNow('running', nodeId);
        ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'passed', summary } });
        return ctx;
      },
    });
  }
  return handlers;
}

function createBrownfieldSync(engine, { projectId, runId, state, receipts, tracer, contextTelemetry }) {
  return async (statusOverride = null, currentNodeId = null, extraMutate = null) => {
    await engine.persistRun(projectId, runId, r => {
      if (statusOverride) r.status = statusOverride;
      if (currentNodeId !== null) r.currentNodeId = currentNodeId;
      r.nodeTraces = tracer.snapshot();
      r.artifacts = tracer.listArtifacts();
      r.contextTelemetry = contextTelemetry.snapshot();
      r.brownfieldState = {
        ...state,
        receipts: [...receipts],
        tokenBudgetLedger: contextTelemetry.exportLedgerState(receipts.length),
      };
      if (!r.controlMetrics) r.controlMetrics = { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 };
      if (typeof extraMutate === 'function') extraMutate(r);
      r.automaticDelivery = {
        ...(r.automaticDelivery || {}),
        engine: 'agentic', executionMode: 'brownfield', status: r.status, phase: r.currentNodeId || r.status,
        usage: summarizeReceipts(receipts), updatedAt: new Date().toISOString(),
      };
    });
  };
}

function handleBrownfieldPause(engine, { projectId, runId, syncNow }) {
  return async (current, nodeId) => {
    if (!engine.pauseRequested.has(runId)) return true;
    await syncNow('paused', nodeId, r => {
      const alreadyCounted = Boolean(r.pauseRequested);
      r.pauseRequested = false;
      if (!alreadyCounted) {
        r.controlMetrics = {
          ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
          pauses: (r.controlMetrics?.pauses || 0) + 1,
        };
      }
    });
    engine.pauseRequested.delete(runId);
    engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'paused', message: `已在节点 ${nodeId} 前安全暂停，可随时恢复执行。` } });
    current.terminalResult = engine.store.getRun(projectId, runId).run;
    return false;
  };
}

function initBrownfieldExecutionState(engine, { projectId, runId, project, run, startFromNodeId, humanFeedback }) {
  const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({
    projectId, executionMode: 'brownfield', targetRepoPath: run.targetRepoPath, sourceCommit: run.baseCommitSha,
  });
  const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
  const scheduledLayers = sliceLayersFromNode(resolveScheduledLayers(graph).layers, startFromNodeId);
  const ac = new AbortController();
  engine.activeControllers.set(runId, ac);
  engine.pauseRequested.delete(runId);

  const bfState = run.brownfieldState || {};
  run.brownfieldState = bfState;
  const receipts = Array.isArray(bfState.receipts) ? [...bfState.receipts] : [];
  const contextTelemetry = createContextTelemetry();
  contextTelemetry.seedFromReceipts(receipts, bfState.tokenBudgetLedger || null);
  const guardedResolveLlm = createBrownfieldGuardedResolver(
    engine.resolveLlm, contextTelemetry, engine.maxBrownfieldInputTokens || BROWNFIELD_MAX_INPUT_TOKENS,
  );
  const tracer = createPipelineTracer({ initialNodeTraces: run.nodeTraces || null, initialArtifacts: run.artifacts || null });
  const syncNow = createBrownfieldSync(engine, { projectId, runId, state: bfState, receipts, tracer, contextTelemetry });
  return {
    nodeById,
    scheduledLayers,
    tracer,
    contextTelemetry,
    syncNow,
    ctx: {
      engine, projectId, runId, project, run, graph, state: bfState,
      requirements: String(project.source?.content || '').trim(),
      startFromNodeId, humanFeedback, tracer, ac, receipts, contextTelemetry, guardedResolveLlm, syncNow, terminalResult: null,
    },
  };
}

/**
 * Execute or resume a state-machine driven brownfield run via the shared workflow scheduler.
 * @param {Object} engine
 * @param {{ projectId: string, runId: string, startFromNodeId?: string|null, humanFeedback?: string|null }} params
 */
export async function executeBrownfieldStateMachine(engine, {
  projectId,
  runId,
  startFromNodeId = null,
  humanFeedback = null,
}) {
  const { project, run } = engine.store.getRun(projectId, runId);
  const { nodeById, scheduledLayers, tracer, contextTelemetry, syncNow, ctx } = initBrownfieldExecutionState(engine, {
    projectId, runId, project, run, startFromNodeId, humanFeedback,
  });
  engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', executionMode: 'brownfield', workflowVersionTag: run.workflowVersionTag || null } });

  try {
    await runWorkflowSchedule({
      layers: scheduledLayers,
      handlersById: createBrownfieldNodeHandlers(nodeById),
      ctx,
      beforeNode: handleBrownfieldPause(engine, { projectId, runId, syncNow }),
    });
    if (ctx.terminalResult) return ctx.terminalResult;
    await syncNow('completed', 'release', r => { r.pendingHumanNodeId = null; r.pauseRequested = false; });
    engine.emitSse({ projectId, runId, nodeId: 'release', eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'completed', message: '存量仓库增量开发全流程验收完成。' } });
    return engine.store.getRun(projectId, runId).run;
  } catch (error) {
    return handleBrownfieldRunError(engine, projectId, runId, tracer, error, contextTelemetry);
  } finally {
    engine.activeControllers.delete(runId);
  }
}

function launchGraph(engine, projectId, version, input) {
  if (version) return structuredClone(version.graph);
  const fallbackDraft = engine.getOrInitDraft(projectId);
  const graph = normalizeWorkflowGraphDraft({
      ...fallbackDraft,
      executionMode: 'brownfield',
      targetRepoPath: input.targetRepoPath ?? fallbackDraft.targetRepoPath,
      sourceCommit: input.sourceCommit ?? (input.targetRepoPath && input.targetRepoPath !== fallbackDraft.targetRepoPath ? null : fallbackDraft.sourceCommit),
    }, projectId);
  // A launch preference applies only to this copy of an unlocked draft.
  if (typeof input.requirePrdApproval === 'boolean') {
    const meeting = graph.nodes.find(n => n.id === 'meeting');
    if (meeting) {
      if (input.requirePrdApproval) meeting.enabled = true;
      meeting.requireHumanApproval = input.requirePrdApproval;
    }
  }
  return graph;
}

/**
 * Initialize and launch a brownfield run from a locked WorkflowVersion or normalized draft.
 * @param {Object} engine
 * @param {string} projectId
 * @param {Object} [input]
 */
export async function startBrownfieldRun(engine, projectId, input = {}) {
  const project = engine.store.get(projectId);
  const version = input.workflowVersionId ? engine.store.getWorkflowVersion(projectId, input.workflowVersionId) : null;
  const graph = launchGraph(engine, projectId, version, input);
  const validation = validateWorkflowGraph(graph);
  if (!validation.valid) {
    const err = new HttpError(422, `工作流校验失败：${validation.issues.find(i => i.level === 'error')?.message || '存在错误'}`);
    err.validation = validation;
    throw err;
  }
  const now = new Date().toISOString();
  const runId = randomUUID();
  const run = {
    id: runId, projectId, engine: 'agentic', executionMode: 'brownfield',
    workflowVersionId: version?.id ?? null, workflowVersionTag: version?.versionTag ?? 'draft',
    workflowGraph: graph, targetRepoPath: graph.targetRepoPath, baseCommitSha: graph.sourceCommit || null,
    status: 'running', currentNodeId: 'intake', createdAt: now, updatedAt: now,
    nodeTraces: createPipelineTracer().snapshot(), artifacts: [], events: [],
    brownfieldState: {}, controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    automaticDelivery: { engine: 'agentic', executionMode: 'brownfield', status: 'running', phase: 'intake', startedAt: now, updatedAt: now },
  };
  const prevProjectUpdatedAt = project.updatedAt;
  project.runs.push(run);
  try {
    await engine.store.save(project);
  } catch (error) {
    const idx = project.runs.lastIndexOf(run);
    if (idx >= 0) project.runs.splice(idx, 1);
    project.updatedAt = prevProjectUpdatedAt;
    throw error;
  }
  const promise = executeBrownfieldStateMachine(engine, { projectId, runId }).catch(err => {
    console.error('[workflow-engine] brownfield execution error:', err?.message || err);
  });
  if (input.awaitCompletion) {
    await promise;
    return engine.store.getRun(projectId, runId).run;
  }
  return run;
}
