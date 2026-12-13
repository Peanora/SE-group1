import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft } from '../../core/contracts.mjs';
import { validatePrdDecision } from '../requirements-context.mjs';
import { HttpError } from '../../core/documents.mjs';
import { mergeWorktreeBranch, rewindToCheckpoint } from '../../runtime/git-worktree.mjs';
import { analyzeChangeImpact } from '../workflow-validator.mjs';
import { executeBrownfieldStateMachine, orderedNodeIds } from './brownfield-runner.mjs';
import { assertReleasePrerequisites } from './node-registry.mjs';

async function pauseRun(engine, projectId, runId) {
  const { store, pauseRequested, deliveryController, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (run.status !== 'running' && run.automaticDelivery?.status !== 'running') {
    throw new HttpError(409, '仅运行中的任务支持暂停。');
  }
  pauseRequested.add(runId);
  if (run.executionMode !== 'brownfield' && deliveryController.available) {
    deliveryController.requestPause(projectId, runId);
  }
  await persistRun(projectId, runId, r => {
    if (run.executionMode === 'brownfield') r.status = 'paused';
    else r.pauseRequested = true;
    r.controlMetrics = { ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }), pauses: (r.controlMetrics?.pauses || 0) + 1 };
    if (r.automaticDelivery && run.executionMode === 'brownfield') r.automaticDelivery.status = 'paused';
  });
  emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'paused', message: '已请求暂停，当前步骤结束后停在安全检查点。' } });
  return store.getRun(projectId, runId).run;
}

async function resumeRun(engine, projectId, runId, { awaitCompletion = false } = {}) {
  const { store, pauseRequested, deliveryController, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (!['paused', 'interrupted_recoverable'].includes(run.status)) {
    throw new HttpError(409, `当前状态（${run.status}）不可恢复执行。`);
  }
  pauseRequested.delete(runId);
  if (run.executionMode !== 'brownfield' && deliveryController.available) {
    await deliveryController.resumeFromCheckpoint(projectId, runId);
    return store.getRun(projectId, runId).run;
  }
  await persistRun(projectId, runId, r => {
    r.status = 'running';
    if (r.automaticDelivery) r.automaticDelivery.status = 'running';
  });
  if (run.executionMode === 'brownfield') {
    const p = executeBrownfieldStateMachine(engine, { projectId, runId, startFromNodeId: run.currentNodeId || null });
    if (awaitCompletion) await p;
  }
  emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', message: '已从断点恢复执行。' } });
  return store.getRun(projectId, runId).run;
}

function validateHumanDecisionInput(action, feedback) {
  if (!['approve', 'revise', 'reject'].includes(action)) {
    throw new HttpError(400, 'action 必须为 approve、revise 或 reject。');
  }
  if (action === 'revise' && !String(feedback || '').trim()) {
    throw new HttpError(400, '选择修订（revise）时必须填写具体意见 feedback。');
  }
}

async function tryDelegateGreenfieldDecision(engine, projectId, runId, run, { nodeId, action, feedback }, subject) {
  const { store, deliveryController } = engine;
  if (!deliveryController.available) return { handled: false, run: null };
  if (run.status === 'awaiting_prd_approval') {
    if (action === 'reject') {
      await deliveryController.stop(projectId, runId);
      return { handled: true, run: store.getRun(projectId, runId).run };
    }
    await deliveryController.approvePrd(projectId, runId, { action, feedback, note: feedback }, subject);
    return { handled: true, run: store.getRun(projectId, runId).run };
  }
  if (run.status === 'awaiting_human' && run.executionMode !== 'brownfield') {
    const updated = await deliveryController.approveNodeGate(projectId, runId, { nodeId, action, feedback }, subject);
    return { handled: true, run: updated };
  }
  return { handled: false, run: null };
}

async function rejectHumanDecision(engine, projectId, runId, targetNodeId) {
  const { store, emitSse, persistRun } = engine;
  await persistRun(projectId, runId, r => {
    r.status = 'stopped';
    r.pendingHumanNodeId = null;
    if (r.automaticDelivery) r.automaticDelivery.status = 'stopped';
  });
  emitSse({ projectId, runId, nodeId: targetNodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'stopped', message: `人工驳回并终止节点 ${targetNodeId}。` } });
  return store.getRun(projectId, runId).run;
}

async function advanceBrownfieldHumanDecision(engine, projectId, runId, run, { targetNodeId, action, feedback, awaitCompletion }) {
  const { persistRun } = engine;
  const sequence = orderedNodeIds(run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield' }));
  const idx = sequence.indexOf(targetNodeId);
  const nextNodeId = action === 'revise' ? targetNodeId : (sequence[idx + 1] || null);
  const meeting = run.brownfieldState?.meeting;
  const approved = targetNodeId === 'meeting' && action === 'approve' && meeting;
  const note = approved ? validatePrdDecision({ note: feedback }, { meetingResult: meeting }) : '';
  await persistRun(projectId, runId, r => {
    if (approved) r.brownfieldState.meeting.approval = { note, revision: meeting.prdHash, at: new Date().toISOString() };
    r.status = 'running';
    r.pendingHumanNodeId = null;
  });
  if (nextNodeId) {
    const p = executeBrownfieldStateMachine(engine, {
      projectId, runId, startFromNodeId: nextNodeId,
      humanFeedback: action === 'revise' ? feedback : null,
    });
    if (awaitCompletion) await p;
    return;
  }
  await persistRun(projectId, runId, r => { r.status = 'completed'; });
}

async function humanDecision(engine, projectId, runId, { nodeId, action, feedback = '', awaitCompletion = false } = {}, subject = null) {
  const { store } = engine;
  const { run } = store.getRun(projectId, runId);
  validateHumanDecisionInput(action, feedback);

  const delegated = await tryDelegateGreenfieldDecision(engine, projectId, runId, run, { nodeId, action, feedback }, subject);
  if (delegated.handled) return delegated.run;

  if (run.status !== 'awaiting_human') {
    throw new HttpError(409, `当前运行状态为 ${run.status}，未处于等待人工决策状态。`);
  }
  const targetNodeId = String(nodeId || run.pendingHumanNodeId || '');
  if (!targetNodeId || targetNodeId !== run.pendingHumanNodeId) throw new HttpError(409, '待确认节点已更新，请刷新后查看最新结果。');
  if (action === 'reject') {
    return rejectHumanDecision(engine, projectId, runId, targetNodeId);
  }
  if (run.executionMode === 'brownfield') {
    await advanceBrownfieldHumanDecision(engine, projectId, runId, run, { targetNodeId, action, feedback, awaitCompletion });
  }
  return store.getRun(projectId, runId).run;
}

function requireRetryConfirmation(target, confirmed) {
  if (target !== 'release' && confirmed !== true) {
    throw new HttpError(400, '从此节点继续可能调用模型，请先确认本次用量（modelUsageConfirmed: true）。');
  }
}

async function retryNode(engine, projectId, runId, { nodeId, feedback = '', awaitCompletion = false, modelUsageConfirmed } = {}) {
  const { store, activeControllers, deliveryController, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (activeControllers.has(runId)) {
    throw new HttpError(409, '当前运行正在执行中，请先暂停或等待结束再重试节点。');
  }
  const target = String(nodeId || '').trim();
  const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: run.executionMode || 'greenfield' });
  if (!graph.nodes.some(n => n.id === target)) {
    throw new HttpError(404, `工作流中不存在节点：${target}`);
  }
  if (run.executionMode !== 'brownfield' && deliveryController.available) {
    requireRetryConfirmation(target, modelUsageConfirmed);
    await deliveryController.retryStageNode(projectId, runId, { nodeId: target, feedback });
    return store.getRun(projectId, runId).run;
  }
  if (target === 'release') {
    assertReleasePrerequisites(run);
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
    for (const staleId of ['api_test', 'e2e_test', 'review', 'release']) {
      if (r.nodeTraces?.[staleId]?.status === 'passed') {
        r.nodeTraces[staleId].status = 'pending';
        r.nodeTraces[staleId].summary = '工作区已回滚，需重新执行验收。';
      }
    }
    if (r.brownfieldState) {
      delete r.brownfieldState.review;
      if (r.brownfieldState.brownfield) r.brownfieldState.brownfield.headCommitSha = rewound.restoredCommitSha;
    }
  });
  emitSse({
    projectId, runId, nodeId: cp.nodeId, eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED,
    data: { checkpointId: cp.id, gitTag: cp.gitTag, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha, message: `已安全回滚到检查点 ${cp.gitTag}，失败现场已保存至 ${rewound.rescueRef}。` },
  });
  return { run: store.getRun(projectId, runId).run, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha };
}

function assertMergeableBrownfieldRun(run) {
  if (run.executionMode !== 'brownfield' || !run.targetRepoPath || !run.gitBranch) {
    throw new HttpError(409, '该运行未关联存量仓库候选分支，无法执行合并。');
  }
  if (run.status !== 'completed') {
    throw new HttpError(409, `仅已完成验收的增量运行允许合并分支（当前状态：${run.status}）。`);
  }
  assertReleasePrerequisites(run, { requireCompletedRelease: true });
}

async function mergeBranch(engine, projectId, runId, { targetBranch = null, expectedHeadCommit = null } = {}) {
  const { store, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  assertMergeableBrownfieldRun(run);
  if (run.mergedBranchInfo?.mergeCommitSha) return { run, merge: run.mergedBranchInfo };
  const expectedBranchCommit = run.brownfieldState?.brownfield?.headCommitSha || null;
  const merge = await mergeWorktreeBranch({
    repoPath: run.targetRepoPath,
    branchName: run.gitBranch,
    targetBranch: targetBranch || null,
    expectedHeadCommit: expectedHeadCommit || null,
    expectedBranchCommit,
  });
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
