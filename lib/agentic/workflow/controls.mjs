import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft } from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { mergeWorktreeBranch, rewindToCheckpoint } from '../../runtime/git-worktree.mjs';
import { analyzeChangeImpact } from '../workflow-validator.mjs';
import { executeBrownfieldStateMachine, orderedNodeIds } from './brownfield-runner.mjs';

async function pauseRun(engine, projectId, runId) {
  const { store, pauseRequested, agenticDelivery, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (run.status !== 'running' && run.automaticDelivery?.status !== 'running') {
    throw new HttpError(409, '仅运行中的任务支持暂停。');
  }
  pauseRequested.add(runId);
  if (run.executionMode !== 'brownfield' && agenticDelivery && typeof agenticDelivery.requestPause === 'function') {
    agenticDelivery.requestPause(projectId, runId);
  }
  await persistRun(projectId, runId, r => {
    r.status = 'paused';
    r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), pauses: (r.controlMetrics?.pauses || 0) + 1 };
    if (r.automaticDelivery) r.automaticDelivery.status = 'paused';
  });
  emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'paused', message: '已请求暂停，当前步骤结束后停在安全检查点。' } });
  return store.getRun(projectId, runId).run;
}

async function resumeRun(engine, projectId, runId, { awaitCompletion = false } = {}) {
  const { store, pauseRequested, agenticDelivery, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (!['paused', 'interrupted_recoverable'].includes(run.status)) {
    throw new HttpError(409, `当前状态（${run.status}）不可恢复执行。`);
  }
  pauseRequested.delete(runId);
  await persistRun(projectId, runId, r => {
    r.status = 'running';
    if (r.automaticDelivery) r.automaticDelivery.status = 'running';
  });
  if (run.executionMode === 'brownfield') {
    const p = executeBrownfieldStateMachine(engine, { projectId, runId, startFromNodeId: run.currentNodeId || null });
    if (awaitCompletion) await p;
  } else if (agenticDelivery && typeof agenticDelivery.resumeFromCheckpoint === 'function') {
    await agenticDelivery.resumeFromCheckpoint(projectId, runId);
  }
  emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', message: '已从断点恢复执行。' } });
  return store.getRun(projectId, runId).run;
}

async function humanDecision(engine, projectId, runId, { nodeId, action, feedback = '', awaitCompletion = false } = {}, subject = null) {
  const { store, agenticDelivery, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (!['approve', 'revise', 'reject'].includes(action)) {
    throw new HttpError(400, 'action 必须为 approve、revise 或 reject。');
  }
  if (action === 'revise' && !String(feedback || '').trim()) {
    throw new HttpError(400, '选择修订（revise）时必须填写具体意见 feedback。');
  }
  if (run.status === 'awaiting_prd_approval' && agenticDelivery && typeof agenticDelivery.approvePrd === 'function') {
    if (action === 'reject') {
      await agenticDelivery.stop(projectId, runId);
      return store.getRun(projectId, runId).run;
    }
    await agenticDelivery.approvePrd(projectId, runId, { action, feedback, note: feedback }, subject);
    return store.getRun(projectId, runId).run;
  }
  if (run.status === 'awaiting_human' && run.executionMode !== 'brownfield' && agenticDelivery && typeof agenticDelivery.approveNodeGate === 'function') {
    return agenticDelivery.approveNodeGate(projectId, runId, { nodeId, action, feedback }, subject);
  }
  if (run.status !== 'awaiting_human') {
    throw new HttpError(409, `当前运行状态为 ${run.status}，未处于等待人工决策状态。`);
  }
  const targetNodeId = String(nodeId || run.pendingHumanNodeId || '');
  if (action === 'reject') {
    await persistRun(projectId, runId, r => {
      r.status = 'stopped';
      r.pendingHumanNodeId = null;
      if (r.automaticDelivery) r.automaticDelivery.status = 'stopped';
    });
    emitSse({ projectId, runId, nodeId: targetNodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'stopped', message: `人工驳回并终止节点 ${targetNodeId}。` } });
    return store.getRun(projectId, runId).run;
  }
  if (run.executionMode === 'brownfield') {
    const sequence = orderedNodeIds(run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield' }));
    const idx = sequence.indexOf(targetNodeId);
    const nextNodeId = action === 'revise' ? targetNodeId : (sequence[idx + 1] || null);
    await persistRun(projectId, runId, r => {
      r.status = 'running';
      r.pendingHumanNodeId = null;
    });
    if (nextNodeId) {
      const p = executeBrownfieldStateMachine(engine, {
        projectId, runId, startFromNodeId: nextNodeId,
        humanFeedback: action === 'revise' ? feedback : '__APPROVED__',
      });
      if (awaitCompletion) await p;
    } else {
      await persistRun(projectId, runId, r => { r.status = 'completed'; });
    }
  }
  return store.getRun(projectId, runId).run;
}

async function retryNode(engine, projectId, runId, { nodeId, feedback = '', awaitCompletion = false } = {}) {
  const { store, activeControllers, agenticDelivery, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (activeControllers.has(runId)) {
    throw new HttpError(409, '当前运行正在执行中，请先暂停或等待结束再重试节点。');
  }
  const target = String(nodeId || '').trim();
  const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: run.executionMode || 'greenfield' });
  if (!graph.nodes.some(n => n.id === target)) {
    throw new HttpError(404, `工作流中不存在节点：${target}`);
  }
  const impact = analyzeChangeImpact(graph, graph, [target]);
  const resetIds = new Set([target, ...impact.affectedDownstreamIds]);
  await persistRun(projectId, runId, r => {
    r.status = 'running';
    r.currentNodeId = target;
    r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), retries: (r.controlMetrics?.retries || 0) + 1 };
    for (const id of resetIds) {
      if (r.nodeTraces?.[id]) r.nodeTraces[id].status = 'pending';
    }
  });
  emitSse({ projectId, runId, nodeId: target, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'pending', resetDownstream: [...resetIds], message: `重置节点 ${target} 及其下游（共 ${resetIds.size} 节点）准备重试。` } });
  if (run.executionMode === 'brownfield') {
    const p = executeBrownfieldStateMachine(engine, { projectId, runId, startFromNodeId: target, humanFeedback: feedback || null });
    if (awaitCompletion) await p;
  } else if (agenticDelivery && typeof agenticDelivery.retryStageNode === 'function') {
    await agenticDelivery.retryStageNode(projectId, runId, { nodeId: target, feedback });
  }
  return store.getRun(projectId, runId).run;
}

async function rollbackCheckpoint(engine, projectId, runId, { checkpointId } = {}) {
  const { store, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  const cp = store.getCheckpoint(runId, String(checkpointId || '').trim());
  if (!run.worktreePath) {
    throw new HttpError(409, '该运行未关联隔离 Git Worktree，无法执行工作区检查点回滚。');
  }
  const rewound = await rewindToCheckpoint({ worktreePath: run.worktreePath, runId, targetCommitSha: cp.gitCommitSha });
  store.recordCheckpoint(runId, { ...cp, rescueRef: rewound.rescueRef });
  await persistRun(projectId, runId, r => {
    r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), rollbacks: (r.controlMetrics?.rollbacks || 0) + 1 };
    r.lastRollback = { checkpointId: cp.id, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha, at: new Date().toISOString() };
  });
  emitSse({
    projectId, runId, nodeId: cp.nodeId, eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED,
    data: { checkpointId: cp.id, gitTag: cp.gitTag, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha, message: `已安全回滚到检查点 ${cp.gitTag}，失败现场已保存至 ${rewound.rescueRef}。` },
  });
  return { run: store.getRun(projectId, runId).run, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha };
}

async function mergeBranch(engine, projectId, runId, { targetBranch = null, expectedHeadCommit = null } = {}) {
  const { store, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (run.executionMode !== 'brownfield' || !run.targetRepoPath || !run.gitBranch) {
    throw new HttpError(409, '该运行未关联存量仓库候选分支，无法执行合并。');
  }
  if (run.status !== 'completed') {
    throw new HttpError(409, `仅已完成验收的增量运行允许合并分支（当前状态：${run.status}）。`);
  }
  if (run.mergedBranchInfo?.mergeCommitSha) return { run, merge: run.mergedBranchInfo };
  const merge = await mergeWorktreeBranch({ repoPath: run.targetRepoPath, branchName: run.gitBranch, targetBranch: targetBranch || null, expectedHeadCommit: expectedHeadCommit || null });
  const mergedInfo = { ...merge, mergedAt: new Date().toISOString() };
  await persistRun(projectId, runId, r => { r.mergedBranchInfo = mergedInfo; });
  store.appendAuditEvent?.({ projectId, runId, eventType: 'brownfield.branch_merged', actor: 'local-owner', payload: mergedInfo });
  emitSse({
    projectId, runId, nodeId: 'release', eventType: SSE_EVENT_TYPES.RUN_STATUS,
    data: { status: 'completed', mergedBranchInfo: mergedInfo, message: `候选分支 ${merge.branchName} 已安全合并至 ${merge.targetBranch}（${merge.mergeCommitSha.slice(0, 10)}）。` },
  });
  return { run: store.getRun(projectId, runId).run, merge: mergedInfo };
}

/**
 * Bind runtime control handlers to the workflow engine instance.
 * @param {Object} engine
 */
export function createWorkflowControlHandlers(engine) {
  return {
    pauseRun: (projectId, runId) => pauseRun(engine, projectId, runId),
    resumeRun: (projectId, runId, opts) => resumeRun(engine, projectId, runId, opts),
    humanDecision: (projectId, runId, opts, subject) => humanDecision(engine, projectId, runId, opts, subject),
    retryNode: (projectId, runId, opts) => retryNode(engine, projectId, runId, opts),
    rollbackCheckpoint: (projectId, runId, opts) => rollbackCheckpoint(engine, projectId, runId, opts),
    mergeBranch: (projectId, runId, opts) => mergeBranch(engine, projectId, runId, opts),
  };
}
