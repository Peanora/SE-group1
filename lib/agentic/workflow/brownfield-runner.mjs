import { randomUUID } from 'node:crypto';
import { inspectLocalGitRepo } from '../../runtime/git-worktree.mjs';
import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft, createSingleDevMvpWorkflowGraphDraft } from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { createPipelineTracer, digestText } from '../context.mjs';
import { assertCurrentNodeEvidence, NODE_EVIDENCE_VERSION } from './node-evidence.mjs';
import { createContextTelemetry, estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { buildDeliverySummary } from '../reports.mjs';
import { normalizeWorkflowGraphDraft, validateWorkflowGraph } from '../workflow-validator.mjs';
import { executeBrownfieldNode } from './brownfield-nodes.mjs';
import { recomputeRuntimeTopology } from './topology-router.mjs';
import { draftForRepository } from './repository-defaults.mjs';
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

function createBrownfieldGuardedResolver(resolveLlm, contextTelemetry, maxTotalInputTokens, observed) {
  return (role, scope) => {
    const base = resolveLlm(role, scope);
    return {
      ...base,
      async chat(opts) {
        const estimatedInputTokens = estimateMessagesTokens(opts?.messages, opts?.tools);
        const reservation = contextTelemetry.reserveInputBudget(estimatedInputTokens, maxTotalInputTokens);
        const baseEntry = buildBrownfieldTelemetryEntry(opts, estimatedInputTokens);
        try {
          const result = await base.chat(opts);
          if (result?.receipt) observed.push(result.receipt);
          contextTelemetry.settleReservation(reservation, { ...baseEntry, ...receiptUsageFields(result?.receipt) });
          return result;
        } catch (err) {
          if (err?.receipt) observed.push(err.receipt);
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

function nodeOptions(ctx, nodeId) {
  const candidate = nodeId === 'review' ? ctx.state.brownfield : null;
  const scope = {
    nodeId,
    repoPath: candidate?.worktreePath || ctx.graph.targetRepoPath,
    commit: candidate?.headCommitSha || ctx.graph.sourceCommit,
  };
  return {
    projectId: ctx.projectId, runId: ctx.runId, project: ctx.project, run: ctx.run, graph: ctx.graph,
    state: ctx.state, requirements: ctx.requirements, startFromNodeId: ctx.startFromNodeId, humanFeedback: ctx.humanFeedback,
    tracer: ctx.tracer, ac: ctx.ac, receipts: ctx.receipts, store: ctx.engine.store, emitSse: ctx.engine.emitSse,
    resolveLlm: role => ctx.guardedResolveLlm(role, scope), contextTelemetry: ctx.contextTelemetry, worktreesRoot: ctx.engine.worktreesRoot,
    memoryStore: ctx.engine.memoryStore || null,
    commandTrustStore: ctx.engine.commandTrustStore || null,
    mcpStore: ctx.engine.mcpStore || null,
    saveMeetingDraft: () => ctx.syncNow('running', 'meeting'),
    saveTestPlan: () => ctx.syncNow('running', 'api_test'),
    runRepoVerify: ctx.engine.runRepoVerify || null, inspectWorktree: ctx.engine.inspectWorktree || null,
  };
}

async function executeNodeAttempt(ctx, nodeId, cfg) {
  const existingTrace = ctx.tracer.snapshot()[nodeId];
  const attemptStartedAt = new Date().toISOString();
  const attemptId = `att-${randomUUID().slice(0, 8)}`;
  const t0 = Date.now();
  const attemptNo = (existingTrace?.attempt || 0) + 1;
  ctx.engine.store.recordNodeAttempt?.(ctx.runId, { id: attemptId, nodeId, attemptNo, status: 'running', startedAt: attemptStartedAt });
  ctx.tracer.startNode(nodeId, { attempt: attemptNo });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'running', title: cfg.title } });
  try {
    await ctx.syncNow('running', nodeId);

    ctx.ac.signal.throwIfAborted();
    await executeBrownfieldNode(nodeId, cfg, nodeOptions(ctx, nodeId));
    assertCurrentNodeEvidence(ctx, nodeId);
    ctx.ac.signal.throwIfAborted();
  } catch (error) {
    ctx.lastFailedNodeId = nodeId;
    const status = ctx.ac.signal.aborted ? 'stopped' : 'failed';
    const summary = status === 'stopped' ? '执行已中断。' : (error?.message || String(error));
    if (ctx.tracer.snapshot()[nodeId]?.status !== 'failed') ctx.tracer.finishNode(nodeId, { status, summary });
    ctx.engine.store.recordNodeAttempt?.(ctx.runId, {
      id: attemptId, nodeId, attemptNo, status, startedAt: attemptStartedAt,
      finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, summary,
    });
    ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status, summary } });
    throw error;
  }
  const trace = ctx.tracer.snapshot()[nodeId];
  const summary = trace?.summary || '';
  ctx.engine.store.recordNodeAttempt?.(ctx.runId, { id: attemptId, nodeId, attemptNo, status: 'passed', startedAt: attemptStartedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, summary });
  return trace;
}

async function waitForDecision(ctx, nodeId, summary, title) {
  await ctx.syncNow('awaiting_human', nodeId, r => {
    r.controlMetrics = {
      ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
      humanGates: (r.controlMetrics?.humanGates || 0) + 1,
    };
    r.pauseRequested = false;
    r.pendingHumanNodeId = nodeId;
  });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'passed', summary } });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'awaiting_human', pendingNodeId: nodeId, message: `节点「${title}」已完成，等待人工确认或提出修订意见。` } });
  ctx.terminalResult = ctx.engine.store.getRun(ctx.projectId, ctx.runId).run;
  return ctx;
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
          ctx.tracer.finishNode(nodeId, { status: 'skipped', summary: '当前工作流未启用此节点。' });
          ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'skipped' } });
          await ctx.syncNow('running', nodeId);
        }
        return ctx;
      },
      async run(ctx) {
        const trace = await executeNodeAttempt(ctx, nodeId, cfg);
        const summary = trace?.summary || '';
        const needsHuman = Boolean(cfg.requireHumanApproval || cfg.kind === 'human_gate' || trace?.meetingAudit?.blockers?.length);
        if (needsHuman) return waitForDecision(ctx, nodeId, summary, cfg.title);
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
        error: null,
        usage: summarizeReceipts(receipts), updatedAt: new Date().toISOString(),
      };
    });
  };
}

function handleBrownfieldPause(engine, { projectId, runId, syncNow }) {
  return async (current, nodeId) => {
    current.ac.signal.throwIfAborted();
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

  const bfState = run.brownfieldState || {};
  run.brownfieldState = bfState;
  const receipts = Array.isArray(bfState.receipts) ? [...bfState.receipts] : [];
  const contextTelemetry = createContextTelemetry();
  contextTelemetry.seedFromReceipts(receipts, bfState.tokenBudgetLedger || null);
  // Include calls made before a node failed or a parallel worker was recovered.
  const observed = [];
  const guardedResolveLlm = createBrownfieldGuardedResolver(
    (role, scope) => engine.resolveLlm(role, run, scope), contextTelemetry, engine.maxBrownfieldInputTokens || BROWNFIELD_MAX_INPUT_TOKENS, observed,
  );
  const tracer = createPipelineTracer({ initialNodeTraces: run.nodeTraces || null, initialArtifacts: run.artifacts || null,
    evidenceScope: run.nodeEvidenceVersion ? { runId, graph, mode: 'brownfield',
      requirements: String(project.source?.content || '').trim() } : null });
  const persist = createBrownfieldSync(engine, { projectId, runId, state: bfState, receipts, tracer, contextTelemetry });
  const syncNow = (...args) => {
    for (const item of observed.splice(0)) if (!receipts.includes(item)) receipts.push(item);
    return persist(...args);
  };
  if (engine.activeControllers.has(runId)) throw new HttpError(409, '此运行仍有步骤在执行。');
  const finished = Promise.withResolvers();
  engine.activeControllers.set(runId, Object.assign(ac, { finished: finished.promise }));
  engine.pauseRequested.delete(runId);
  return {
    nodeById,
    scheduledLayers,
    tracer,
    contextTelemetry,
    syncNow,
    ctx: {
      engine, projectId, runId, project, run, graph, state: bfState, finished,
      requirements: String(project.source?.content || '').trim(),
      startFromNodeId, humanFeedback, tracer, ac, receipts, contextTelemetry, guardedResolveLlm, syncNow, terminalResult: null,
    },
  };
}

const AUTO_REWORK_TRIGGER_NODES = new Set(['api_test', 'e2e_test', 'review']);

function resolveAutoReworkBudget(ctx) {
  const enabled = ctx.graph?.workflowPreset === 'single_dev_mvp' || ctx.run?.enableAutoRework === true;
  if (!enabled) return 0;
  if (Number.isInteger(ctx.run?.maxAutoReworkRounds)) {
    return Math.max(0, Math.min(2, ctx.run.maxAutoReworkRounds));
  }
  return Math.max(0, Math.min(2, Number(ctx.graph?.maxReworkRounds ?? 2) - 1));
}

function buildAutoReworkFeedback(ctx, failedNodeId, error, round) {
  const bf = ctx.state.brownfield || {};
  const testDetail = failedNodeId === 'api_test' && bf.testResult
    ? `\n测试输出：\n${String(bf.testResult.stderr || bf.testResult.stdout || '').slice(0, 2000)}`
    : '';
  const e2eDetail = failedNodeId === 'e2e_test' && ctx.state.browserE2e?.failures?.length
    ? `\n浏览器失败项：${ctx.state.browserE2e.failures.map(f => f.message).join('；')}`
    : '';
  const msg = String(error?.message || error || '未知验证失败').slice(0, 1200);
  return `第 ${round} 轮自动返工诊断（触发节点：${failedNodeId}）：${msg}${testDetail}${e2eDetail}\n请在当前工作区直接定点修复上述问题并确保测试全部通过。`;
}

function canTriggerAutoRework(ctx, failedNodeId, reworkCount, maxReworks) {
  if (reworkCount >= maxReworks || ctx.ac.signal.aborted || ctx.terminalResult) return false;
  if (!AUTO_REWORK_TRIGGER_NODES.has(failedNodeId)) return false;
  return Boolean(ctx.state.brownfield && ctx.state.brownfield.worktreePath);
}

function evaluateReworkTopology(ctx, { sameFailureCount, verificationFailures, remainingReworks }) {
  const mode = (ctx.state.topologyDecision && ctx.state.topologyDecision.mode) || 'single_agent';
  const snap = ctx.contextTelemetry ? ctx.contextTelemetry.snapshot() : null;
  const usedTokens = snap ? (snap.totalActualInputTokens || 0) : 0;
  const maxTokens = Number(ctx.graph?.maxTotalInputTokens || ctx.run?.maxTotalInputTokens || 2_000_000);
  const remainingRatio = maxTokens > 0 ? Math.max(0, (maxTokens - usedTokens) / maxTokens) : 1;
  const decision = recomputeRuntimeTopology({
    currentMode: mode,
    metrics: { sameFailureCount, verificationFailures },
    budget: { remainingRatio, remainingCalls: remainingReworks },
    maxDevelopers: Number(ctx.graph?.maxDevelopers || 2),
  });
  ctx.state.topologyDecision = decision;
  ctx.run.topologyDecision = decision;
  ctx.state.topologyHistory = [...(ctx.state.topologyHistory || []), {
    ...decision,
    sameFailureCount,
    verificationFailures,
    remainingRatio: Math.round(remainingRatio * 1000) / 1000,
    at: new Date().toISOString(),
  }];
  return decision;
}

function recordAutoReworkTransition(ctx, failedNodeId, error, reworkCount, maxReworks, topologyDecision = null) {
  const reason = String((error && error.message) || '').slice(0, 400);
  const diagNote = topologyDecision?.action === 'add_readonly_diagnostician'
    ? '\n【主管诊断指令】同一错误已连续复现，请先定位根因再修改代码，不要重复上一轮相同改动。'
    : '';
  const feedback = `${buildAutoReworkFeedback(ctx, failedNodeId, error, reworkCount)}${diagNote}`;
  ctx.state.reworkHistory = [...(ctx.state.reworkHistory || []), {
    round: reworkCount,
    failedNodeId,
    reason,
    topologyMode: topologyDecision?.mode || null,
    topologyAction: topologyDecision?.action || 'continue',
    rootCause: topologyDecision?.rootCause || 'code_defect',
    at: new Date().toISOString(),
  }];
  ctx.run.autoReworkCount = reworkCount;
  ctx.humanFeedback = feedback;
  ctx.startFromNodeId = 'coding';
  ctx.tracer.log(
    'coding',
    'warn',
    'brownfield_auto_rework',
    `节点 ${failedNodeId} 未通过，自动触发第 ${reworkCount}/${maxReworks} 轮定点返工（拓扑动作：${topologyDecision?.action || 'continue'}）。`,
  );
}

async function runBrownfieldScheduleWithAutoRework(ctx, scheduledLayers, nodeById, beforeNode) {
  const maxReworks = resolveAutoReworkBudget(ctx);
  const handlersById = createBrownfieldNodeHandlers(nodeById);
  let activeLayers = scheduledLayers;
  let reworkCount = 0;
  let verificationFailures = 0;
  let sameFailureCount = 0;
  let lastErrorSignature = '';

  while (true) {
    ctx.lastFailedNodeId = null;
    try {
      await runWorkflowSchedule({ layers: activeLayers, handlersById, ctx, beforeNode });
      return;
    } catch (error) {
      const failedNodeId = ctx.lastFailedNodeId;
      if (!canTriggerAutoRework(ctx, failedNodeId, reworkCount, maxReworks)) throw error;
      verificationFailures += 1;
      const sig = `${failedNodeId}:${String((error && error.message) || '').slice(0, 160)}`;
      sameFailureCount = sig === lastErrorSignature ? sameFailureCount + 1 : 1;
      const decision = evaluateReworkTopology(ctx, {
        sameFailureCount,
        verificationFailures,
        remainingReworks: Math.max(0, maxReworks - reworkCount),
      });
      if (decision.circuitBroken || decision.action === 'circuit_break_pause' || decision.action === 'escalate_roundtable') {
        ctx.tracer.log(failedNodeId || 'coding', 'error', 'topology_circuit_break', `动态主管终止自动返工：${decision.reason}`);
        throw new Error(`${decision.reason}（原错误：${String(error?.message || error).slice(0, 300)}）`);
      }
      reworkCount += 1;
      lastErrorSignature = sig;
      recordAutoReworkTransition(ctx, failedNodeId, error, reworkCount, maxReworks, decision);
      activeLayers = sliceLayersFromNode(scheduledLayers, 'coding');
    }
  }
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
    // After a controller restart only the blob references are in the run.
    // Restore the original bytes before comparing the SRS or building reports.
    if (engine.store.readArtifactContent) {
      for (const artifact of tracer.listArtifacts()) {
        if (!artifact.blobRef || typeof artifact.content === 'string') continue;
        const content = await engine.store.readArtifactContent(artifact);
        if (typeof content !== 'string' || digestText(content) !== artifact.sha256) {
          throw new Error('无法恢复原始产物，请检查本机数据。文件 ' + artifact.name);
        }
        artifact.content = content;
      }
    }
    await runBrownfieldScheduleWithAutoRework(
      ctx,
      scheduledLayers,
      nodeById,
      handleBrownfieldPause(engine, { projectId, runId, syncNow }),
    );
    ctx.ac.signal.throwIfAborted();
    if (ctx.terminalResult) return ctx.terminalResult;
    await syncNow('completed', 'release', r => { r.pendingHumanNodeId = null; r.pauseRequested = false; });
    engine.emitSse({ projectId, runId, nodeId: 'release', eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'completed', message: '存量仓库增量开发全流程验收完成。' } });
    return engine.store.getRun(projectId, runId).run;
  } catch (error) {
    if (ctx.ac.signal.aborted) {
      const status = ctx.ac.signal.reason?.message === 'server_shutdown' ? 'interrupted_recoverable' : 'stopped';
      await syncNow(status, null, r => { r.pauseRequested = false; r.pendingHumanNodeId = null; });
      engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status, message: '执行已中断，已保留运行记录。' } });
      return engine.store.getRun(projectId, runId).run;
    }
    await syncNow(null, null, r => { r.pauseRequested = false; });
    return handleBrownfieldRunError(engine, projectId, runId, tracer, error, contextTelemetry);
  } finally {
    engine.pauseRequested.delete(runId);
    engine.activeControllers.delete(runId);
    ctx.finished.resolve();
  }
}

function resolveTargetRepoCoords(fallbackDraft, input) {
  const targetRepoPath = input.targetRepoPath ?? fallbackDraft.targetRepoPath;
  const repoChanged = Boolean(input.targetRepoPath && input.targetRepoPath !== fallbackDraft.targetRepoPath);
  const sourceCommit = input.sourceCommit ?? (repoChanged ? null : fallbackDraft.sourceCommit);
  return { targetRepoPath, sourceCommit };
}

function launchGraph(engine, projectId, version, input) {
  if (version) return structuredClone(version.graph);
  const fallbackDraft = draftForRepository(engine, projectId);
  const { targetRepoPath, sourceCommit } = resolveTargetRepoCoords(fallbackDraft, input);
  const baseDraft = input.workflowPreset === 'single_dev_mvp'
    ? createSingleDevMvpWorkflowGraphDraft({
      projectId,
      executionMode: 'brownfield',
      targetRepoPath,
      sourceCommit,
      enableSpec: Boolean(input.enableSpec),
      enableE2e: Boolean(input.enableE2e),
      enableReview: input.enableReview !== false,
    })
    : { ...fallbackDraft, executionMode: 'brownfield', targetRepoPath, sourceCommit };
  const graph = normalizeWorkflowGraphDraft(baseDraft, projectId);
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

async function pinSource(graph, selection) {
  if (selection?.nodes && !graph.sourceCommit && graph.targetRepoPath) {
    graph.sourceCommit = (await inspectLocalGitRepo({ repoPath: graph.targetRepoPath })).sourceCommit;
  }
}

function assistantBinding(input, graph) {
  const assistantLink = input.claimDevelopment?.(graph);
  return assistantLink ? { assistantLink } : {};
}

function buildInitialBrownfieldRunRecord({ runId, projectId, version, graph, input, now }) {
  const optional = {};
  if (input.modelSelection) optional.modelSelection = input.modelSelection;
  if (typeof input.enableAutoRework === 'boolean') optional.enableAutoRework = input.enableAutoRework;
  if (Number.isInteger(input.maxAutoReworkRounds)) optional.maxAutoReworkRounds = input.maxAutoReworkRounds;
  return {
    id: runId, projectId, engine: 'agentic', executionMode: 'brownfield',
    ...assistantBinding(input, graph),
    nodeEvidenceVersion: NODE_EVIDENCE_VERSION,
    ...optional,
    workflowVersionId: version ? version.id : null,
    workflowVersionTag: version ? version.versionTag : 'draft',
    workflowGraph: graph, targetRepoPath: graph.targetRepoPath, baseCommitSha: graph.sourceCommit || null,
    status: 'running', currentNodeId: 'intake', createdAt: now, updatedAt: now,
    nodeTraces: createPipelineTracer().snapshot(), artifacts: [], events: [],
    brownfieldState: {}, controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    automaticDelivery: { engine: 'agentic', executionMode: 'brownfield', status: 'running', phase: 'intake', startedAt: now, updatedAt: now },
  };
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
  await pinSource(graph, input.modelSelection);
  const validation = validateWorkflowGraph(graph);
  if (!validation.valid) {
    const firstErr = validation.issues.find(i => i.level === 'error');
    const err = new HttpError(422, `工作流校验失败：${(firstErr && firstErr.message) || '存在错误'}`);
    err.validation = validation;
    throw err;
  }
  const now = new Date().toISOString();
  const runId = randomUUID();
  const run = buildInitialBrownfieldRunRecord({ runId, projectId, version, graph, input, now });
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
