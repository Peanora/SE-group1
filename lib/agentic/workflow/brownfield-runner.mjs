import { randomUUID } from 'node:crypto';
import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft } from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { createPipelineTracer } from '../context.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { normalizeWorkflowGraphDraft, validateWorkflowGraph } from '../workflow-validator.mjs';
import { executeBrownfieldNode } from './brownfield-nodes.mjs';

export function orderedNodeIds(draft) {
  const val = validateWorkflowGraph(draft);
  const flat = (val.layers || []).flat();
  if (flat.length) return flat;
  return (draft.nodes || []).map(n => n.id);
}

async function handleBrownfieldRunError(engine, projectId, runId, tracer, error) {
  const msg = error?.message || String(error);
  await engine.persistRun(projectId, runId, r => {
    r.status = 'failed';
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

/**
 * Execute or resume a state-machine driven brownfield run (Git Worktree incremental dev).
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
  const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({
    projectId, executionMode: 'brownfield', targetRepoPath: run.targetRepoPath, sourceCommit: run.baseCommitSha,
  });
  const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
  const sequence = orderedNodeIds(graph);
  const ac = new AbortController();
  engine.activeControllers.set(runId, ac);
  engine.pauseRequested.delete(runId);

  const receipts = Array.isArray(run.brownfieldState?.receipts) ? [...run.brownfieldState.receipts] : [];
  const tracer = createPipelineTracer({
    initialNodeTraces: run.nodeTraces ?? null,
    initialArtifacts: run.artifacts ?? null,
    onUpdate: ({ nodeTraces, artifacts }) => {
      run.nodeTraces = nodeTraces;
      run.artifacts = artifacts;
    },
  });

  const syncNow = async (statusOverride = null, currentNodeId = null) => {
    await engine.persistRun(projectId, runId, r => {
      if (statusOverride) r.status = statusOverride;
      if (currentNodeId !== null) r.currentNodeId = currentNodeId;
      r.nodeTraces = tracer.snapshot();
      r.artifacts = tracer.listArtifacts();
      r.automaticDelivery = {
        ...(r.automaticDelivery || {}),
        engine: 'agentic',
        executionMode: 'brownfield',
        status: r.status,
        phase: r.currentNodeId || r.status,
        usage: summarizeReceipts(receipts),
        updatedAt: new Date().toISOString(),
      };
    });
  };

  const startIndex = startFromNodeId ? Math.max(0, sequence.indexOf(startFromNodeId)) : 0;
  const requirements = String(project.source?.content || '').trim();
  const state = run.brownfieldState || {};
  run.brownfieldState = state;
  run.controlMetrics = run.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 };

  engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', executionMode: 'brownfield', workflowVersionTag: run.workflowVersionTag || null } });

  try {
    for (let i = startIndex; i < sequence.length; i += 1) {
      const nodeId = sequence[i];
      const cfg = nodeById.get(nodeId);
      if (!cfg) continue;

      if (engine.pauseRequested.has(runId)) {
        run.controlMetrics.pauses += 1;
        await syncNow('paused', nodeId);
        engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'paused', message: `已在节点 ${nodeId} 前安全暂停，可随时恢复执行。` } });
        return engine.store.getRun(projectId, runId).run;
      }
      if (cfg.enabled === false) {
        tracer.finishNode(nodeId, { status: 'skipped', summary: '用户已在可编辑流程中禁用该节点，状态机自动跳过。' });
        engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'skipped' } });
        await syncNow('running', nodeId);
        continue;
      }
      const existingTrace = tracer.snapshot()[nodeId];
      if (!startFromNodeId && existingTrace?.status === 'passed' && nodeId !== 'intake') continue;

      const attemptStartedAt = new Date().toISOString();
      const attemptId = `att-${randomUUID().slice(0, 8)}`;
      const t0 = Date.now();
      const attemptNo = (existingTrace?.attempt || 0) + 1;
      engine.store.recordNodeAttempt?.(runId, { id: attemptId, nodeId, attemptNo, status: 'running', startedAt: attemptStartedAt });
      tracer.startNode(nodeId, { attempt: attemptNo });
      engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'running', title: cfg.title } });
      await syncNow('running', nodeId);

      await executeBrownfieldNode(nodeId, cfg, {
        projectId, runId, project, run, graph, state, requirements, startFromNodeId, humanFeedback,
        tracer, ac, receipts, store: engine.store, emitSse: engine.emitSse,
        resolveLlm: engine.resolveLlm, worktreesRoot: engine.worktreesRoot,
      });

      const summary = tracer.snapshot()[nodeId]?.summary || '';
      engine.store.recordNodeAttempt?.(runId, { id: attemptId, nodeId, attemptNo, status: 'passed', startedAt: attemptStartedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, summary });
      engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'passed', summary } });

      const skipGate = startFromNodeId === nodeId && humanFeedback === '__APPROVED__';
      if ((cfg.requireHumanApproval || cfg.kind === 'human_gate') && !skipGate) {
        run.controlMetrics.humanGates += 1;
        run.pendingHumanNodeId = nodeId;
        await syncNow('awaiting_human', nodeId);
        engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'awaiting_human', pendingNodeId: nodeId, message: `节点「${cfg.title}」已完成，等待人工确认或提出修订意见。` } });
        return engine.store.getRun(projectId, runId).run;
      }
    }
    run.pendingHumanNodeId = null;
    await syncNow('completed', 'release');
    engine.emitSse({ projectId, runId, nodeId: 'release', eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'completed', message: '存量仓库增量开发全流程验收完成。' } });
    return engine.store.getRun(projectId, runId).run;
  } catch (error) {
    return handleBrownfieldRunError(engine, projectId, runId, tracer, error);
  } finally {
    engine.activeControllers.delete(runId);
  }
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
  const fallbackDraft = engine.getOrInitDraft(projectId);
  const graph = version
    ? structuredClone(version.graph)
    : normalizeWorkflowGraphDraft({
      ...fallbackDraft,
      executionMode: 'brownfield',
      targetRepoPath: input.targetRepoPath ?? fallbackDraft.targetRepoPath,
      sourceCommit: input.sourceCommit ?? fallbackDraft.sourceCommit,
    }, projectId);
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
  project.runs.push(run);
  await engine.store.save(project);
  const promise = executeBrownfieldStateMachine(engine, { projectId, runId }).catch(err => {
    console.error('[workflow-engine] brownfield execution error:', err?.message || err);
  });
  if (input.awaitCompletion) {
    await promise;
    return engine.store.getRun(projectId, runId).run;
  }
  return run;
}
