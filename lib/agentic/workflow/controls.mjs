import {advanceSupervisorHumanDecision} from './supervisor-human-gate.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { clearReviewSnapshot } from '../review/snapshot-store.mjs';
import { GIT_COMMIT_SHA_RE, SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft } from '../../core/contracts.mjs';
import { validatePrdDecision } from '../requirements-context.mjs';
import { HttpError } from '../../core/documents.mjs';
import { diffSinceCommit, isCommitAncestor, mergeWorktreeBranch, rewindToCheckpoint } from '../../runtime/git-worktree.mjs';
import { analyzeChangeImpact } from '../workflow-validator.mjs';
import { executeBrownfieldStateMachine, orderedNodeIds } from './brownfield-runner.mjs';
import { deriveCodingRetryFeedback } from './brownfield-nodes.mjs';
import { inspectWorktreeVerificationState } from './brownfield-verification.mjs';
import { assertReleasePrerequisites } from './node-registry.mjs';
import { approveNodeEvidence } from './node-evidence.mjs';
import { storedEvidenceAvailable } from './evidence-policy.mjs';
import { assertCandidateRevisionReleaseSafe, transitionCandidateRevision } from './candidate-revision.mjs';
import { prepareRework, recordRework } from './test-rework.mjs';
import { repositoryDefaultsForRetry } from './repository-defaults.mjs';
import { requested as windowsDeliveryRequested, shouldDeferWindowsDelivery, verifyDelivery } from './windows-delivery.mjs';

function resolveRunWorktreeContext(run) {
  const bf = run?.brownfieldState?.brownfield ?? {};
  return {
    worktreePath: run?.worktreePath || bf.worktreePath || null,
    baseCommitSha: run?.baseCommitSha || bf.baseCommitSha || null,
    verifyCommandOverride: bf.verifyCommandOverride || null,
  };
}

async function inspectRunWorktree(engine, run) {
  const { worktreePath, baseCommitSha, verifyCommandOverride } = resolveRunWorktreeContext(run);
  if (!worktreePath) return null;
  const inspectFn = engine.inspectWorktree || inspectWorktreeVerificationState;
  return inspectFn({
    worktreePath,
    baseCommitSha,
    verifyCommandOverride,
    includeDiff: false,
  });
}

async function stopRun(engine, projectId, runId) {
  const { run } = engine.store.getRun(projectId, runId);
  const active = engine.activeControllers.get(runId);
  if (run.executionMode !== 'brownfield' || run.status !== 'running' || !active || active.signal.aborted) {
    throw new HttpError(409, '当前仓库任务没有正在执行的步骤。');
  }
  active.abort(new Error('user_stop'));
  engine.pauseRequested.delete(runId);
  await engine.persistRun(projectId, runId, current => {
    if (current.status !== 'running') return;
    current.status = 'stopping';
    current.pauseRequested = false;
    if (current.automaticDelivery) current.automaticDelivery.status = 'stopping';
  });
  return engine.store.getRun(projectId, runId).run;
}

async function pauseRun(engine, projectId, runId) {
  const { store, pauseRequested, deliveryController, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (run.status !== 'running' && run.automaticDelivery?.status !== 'running') {
    throw new HttpError(409, '仅运行中的任务支持暂停。');
  }
  const isBrownfield = run.executionMode === 'brownfield';
  const idleRepository = isBrownfield && !engine.activeControllers?.has(runId);
  if (run.pauseRequested || pauseRequested?.has(runId)) return run;
  await persistRun(projectId, runId, r => {
    if (idleRepository) r.status = 'paused';
    r.pauseRequested = true;
    r.controlMetrics = {
      ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
      pauses: (r.controlMetrics?.pauses || 0) + 1,
    };
    if (r.automaticDelivery && idleRepository) r.automaticDelivery.status = 'paused';
  });
  pauseRequested?.add(runId);
  if (!isBrownfield && deliveryController?.available) {
    deliveryController.requestPause(projectId, runId);
  }
  emitSse?.({
    projectId,
    runId,
    eventType: SSE_EVENT_TYPES.RUN_STATUS,
    data: idleRepository
      ? { status: 'paused', pauseRequested: false, message: '已暂停，可随时从断点恢复。' }
      : { status: 'running', pauseRequested: true, message: '已请求暂停，当前步骤结束后停在安全检查点。' },
  });
  return store.getRun(projectId, runId).run;
}

async function resumeGreenfieldViaController(engine, projectId, runId) {
  const { store, pauseRequested, deliveryController } = engine;
  const hadPause = Boolean(pauseRequested?.has(runId));
  pauseRequested?.delete(runId);
  try {
    await deliveryController.resumeFromCheckpoint(projectId, runId);
  } catch (error) {
    if (hadPause) pauseRequested?.add(runId);
    throw error;
  }
  return store.getRun(projectId, runId).run;
}

function isNativeStep(selection, id) {
  if (id==='coding' && Object.values(selection?.capabilityOverrides||{}).some(b=>b.executor==='native')) return true;
  if (selection?.nodes) return selection.nodes[id]?.executor === 'native';
  return id === 'coding' && selection?.executor === 'native';
}

// App-server threads are ephemeral. A hard shutdown may leave the last turn
// unacknowledged, so never re-submit an uncertain write as a normal resume.
async function resumeNode(engine, run) {
  const id = run.currentNodeId;
  if (run.status !== 'interrupted_recoverable' || !isNativeStep(run.modelSelection, id)) return id;
  const status = run.nodeTraces?.[id]?.status;
  if (status === 'pending') return id;
  if (run.executionMode === 'brownfield' && id === 'api_test' && run.brownfieldState?.behaviorPlan) return id;
  if (run.executionMode === 'brownfield' && status === 'passed' && run.workflowGraph) {
    return resumeAfterCompletedNode(engine, run, id);
  }
  throw new HttpError(409, '原生会话已中断，最后一轮的结果或用量尚未确认。请核对变更和调用记录，选择「返工」重建该步骤。');
}

function resumeDirected(run) {
  return run.dispatchPolicy==='supervisor-v1' && run.brownfieldState?.directorPending?.length;
}

async function resumeAfterCompletedNode(engine, run, id) {
  const sequence = orderedNodeIds(run.workflowGraph);
  const index = sequence.indexOf(id);
  const node = run.workflowGraph.nodes.find(entry => entry.id === id);
  if (index < 0 || !sequence[index + 1] || node?.requireHumanApproval) {
    throw new HttpError(409, '请先复核上次完成的节点与审批记录，再选择返工。');
  }
  if (['coding', 'api_test', 'review'].includes(id)) {
    const live = await inspectRunWorktree(engine, run);
    const expected = run.brownfieldState?.brownfield?.headCommitSha;
    if (!expected || live?.headCommitSha !== expected || live.dirty !== false) {
      throw new HttpError(409, '当前工作区与原生任务保存的提交不一致，请核对变更后返工。');
    }
  }
  return resumeDirected(run) ? id : sequence[index + 1];
}

async function resumeRun(engine, projectId, runId, { awaitCompletion = false } = {}) {
  const { store, pauseRequested, deliveryController, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (engine.activeControllers?.has(runId) || !['paused', 'interrupted_recoverable'].includes(run.status)) {
    throw new HttpError(409, `当前状态（${run.status}）不可恢复执行。`);
  }
  const next = await resumeNode(engine, run);
  if (run.executionMode !== 'brownfield' && deliveryController?.available) {
    return resumeGreenfieldViaController(engine, projectId, runId);
  }
  await persistRun(projectId, runId, r => {
    r.status = 'running';
    r.pauseRequested = false;
    if (r.automaticDelivery) r.automaticDelivery.status = 'running';
  });
  pauseRequested?.delete(runId);
  if (run.executionMode === 'brownfield') {
    const p = executeBrownfieldStateMachine(engine, { projectId, runId, startFromNodeId: next || null, resumeDirector:true });
    if (awaitCompletion) await p;
  }
  emitSse?.({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', message: '已从断点恢复执行。' } });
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

function normalizeOptionalToken(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function assertExpectedToken(submitted, active, message) {
  if (submitted && active && submitted !== active) {
    throw new HttpError(409, message);
  }
}

async function delegatePrdApprovalDecision(engine, projectId, runId, run, { action, feedback, challengeId, expectedPrdHash }, subject) {
  const { store, deliveryController } = engine;
  const activePrdChallenge = normalizeOptionalToken(run.automaticDelivery?.prdApproval?.challengeId ?? run.prdApproval?.challengeId);
  assertExpectedToken(challengeId, activePrdChallenge, '提交的审批令牌与当前待审批 PRD 版本不匹配，请刷新后重试。');
  const activePrdHash = normalizeOptionalToken(run.automaticDelivery?.prdApproval?.prdHash ?? run.prdApproval?.prdHash);
  assertExpectedToken(expectedPrdHash, activePrdHash, 'PRD 基线版本已变化，请刷新页面核对最新 PRD 后再提交。');
  if (action === 'reject') {
    await deliveryController.stop(projectId, runId);
    return store.getRun(projectId, runId).run;
  }
  await deliveryController.approvePrd(
    projectId,
    runId,
    {
      action,
      feedback,
      note: feedback,
      ...(expectedPrdHash ? { expectedPrdHash } : {}),
      ...(challengeId ? { challengeId } : {}),
    },
    subject,
  );
  return store.getRun(projectId, runId).run;
}

async function tryDelegateGreenfieldDecision(
  engine,
  projectId,
  runId,
  run,
  { nodeId, action, feedback, challengeId = null, expectedPrdHash = null },
  subject,
) {
  const { deliveryController } = engine;
  if (!deliveryController.available) return { handled: false, run: null };
  if (run.status === 'awaiting_prd_approval') {
    const updated = await delegatePrdApprovalDecision(engine, projectId, runId, run, { action, feedback, challengeId, expectedPrdHash }, subject);
    return { handled: true, run: updated };
  }
  if (run.status === 'awaiting_human' && run.executionMode !== 'brownfield') {
    const updated = await deliveryController.approveNodeGate(
      projectId,
      runId,
      {
        nodeId,
        action,
        feedback,
        ...(challengeId ? { challengeId } : {}),
      },
      subject,
    );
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
    if (action === 'approve' && r.nodeTraces?.[targetNodeId]) {
      const decision = { runId, nodeId: targetNodeId, action, at: new Date().toISOString(),
        ...(approved ? r.brownfieldState.meeting.approval : { feedback }) };
      approveNodeEvidence(r.nodeTraces[targetNodeId], decision);
      r.gateApprovals = [...(r.gateApprovals || []).filter(a => a.nodeId !== targetNodeId), decision];
    }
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

function parseHumanDecisionOptions(options = {}) {
  const input = options && typeof options === 'object' ? options : {};
  return {
    nodeId: input.nodeId,
    action: input.action,
    feedback: input.feedback ?? '',
    challengeId: normalizeOptionalToken(input.challengeId ?? input.expectedChallenge),
    expectedPrdHash: normalizeOptionalToken(input.expectedPrdHash),
    awaitCompletion: Boolean(input.awaitCompletion),
  };
}

function assertPendingHumanTarget(run, nodeId, challengeId) {
  if (run.status !== 'awaiting_human') {
    throw new HttpError(409, `当前运行状态为 ${run.status}，未处于等待人工决策状态。`);
  }
  const targetNodeId = String(nodeId || run.pendingHumanNodeId || '');
  if (!targetNodeId || targetNodeId !== run.pendingHumanNodeId) {
    throw new HttpError(409, '待确认节点已更新，请刷新后查看最新结果。');
  }
  assertExpectedToken(
    challengeId,
    normalizeOptionalToken(run.pendingGateChallenge?.challengeId),
    '提交的审批令牌与当前待审批节点不匹配，拒绝重复消费。',
  );
  return targetNodeId;
}

async function humanDecision(engine, projectId, runId, options = {}, subject = null) {
  const { store } = engine;
  const { run } = store.getRun(projectId, runId);
  const { nodeId, action, feedback, challengeId, expectedPrdHash, awaitCompletion } = parseHumanDecisionOptions(options);
  validateHumanDecisionInput(action, feedback);

  const delegated = await tryDelegateGreenfieldDecision(
    engine,
    projectId,
    runId,
    run,
    { nodeId, action, feedback, challengeId, expectedPrdHash },
    subject,
  );
  if (delegated.handled) return delegated.run;

  const targetNodeId = assertPendingHumanTarget(run, nodeId, challengeId);
  if (run.brownfieldState?.pendingSupervisorDecision) return advanceSupervisorHumanDecision(engine,projectId,runId,{...options,challengeId});
  if (action === 'reject') {
    return rejectHumanDecision(engine, projectId, runId, targetNodeId);
  }
  if (run.executionMode === 'brownfield') {
    await advanceBrownfieldHumanDecision(engine, projectId, runId, run, { targetNodeId, action, feedback, awaitCompletion });
  }
  return store.getRun(projectId, runId).run;
}

function assertNoSupervisorQuestion(run){
  if(run.brownfieldState?.pendingSupervisorDecision) throw new HttpError(409,'请先答复主管问题');
}

function requireRetryConfirmation(target, confirmed) {
  if (target !== 'release' && confirmed !== true) {
    throw new HttpError(400, '从此节点继续可能调用模型，请先确认本次用量（modelUsageConfirmed: true）。');
  }
}

function abortActiveFollowUpWavesOnCodingRetry(state, target) {
  if (target !== 'coding' || !state) return;
  for (const wave of state.followUpWaves || []) {
    if (wave && ['queued', 'running'].includes(wave.status)) wave.status = 'failed';
  }
  delete state.teamAssignment;
  delete state.brownfieldLayerProgress;
}

function clearReleaseRetryState(r, target, resetIds, deferredWindows) {
  if (!resetIds.has('release')) return;
  delete r.mergedBranchInfo;
  delete r.verificationWarnings;
  if (r.brownfieldState) delete r.brownfieldState.releaseVerification;
  if (target === 'release' && deferredWindows && r.brownfieldState) {
    delete r.brownfieldState.windowsPlayer;
    if (r.brownfieldState.brownfield) delete r.brownfieldState.brownfield.windowsReceipt;
  }
}

function resetRetryRunState(r, target, resetIds, { deferredWindows = false } = {}) {
  r.status = 'running';
  r.currentNodeId = target;
  r.pendingHumanNodeId = null;
  r.deliverySummary = null;
  if (r.automaticDelivery) Object.assign(r.automaticDelivery, { status: 'running', phase: target, error: null });
  r.pauseRequested = false;
  r.controlMetrics = {
    ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
    retries: (r.controlMetrics?.retries || 0) + 1,
  };
  for (const id of resetIds) {
    if (r.nodeTraces?.[id]) {
      r.nodeTraces[id].status = 'pending';
      r.nodeTraces[id].finishedAt = null;
      delete r.nodeTraces[id].testCommitSha;
      delete r.nodeTraces[id].testCommand;
      delete r.nodeTraces[id].evidence;
      delete r.nodeTraces[id].releasedCommitSha;
    }
  }
  abortActiveFollowUpWavesOnCodingRetry(r.brownfieldState, target);
  if (resetIds.has('api_test') && r.brownfieldState?.brownfield) {
    delete r.brownfieldState.brownfield.independentTest;
    r.brownfieldState.brownfield.testResult = null;
    r.brownfieldState.brownfield.ok = false;
  }
  if (resetIds.has('review') && r.brownfieldState) {
    delete r.brownfieldState.review;
  }
  clearReleaseRetryState(r, target, resetIds, deferredWindows);
}

function deliveryGateContext(store, project, run) {
  const bfState = run.brownfieldState || {};
  return {
    store,
    graph: run.workflowGraph,
    run,
    requirements: String(project?.source?.content || ''),
    state: {
      ...bfState,
      ...(bfState.brownfield ? { brownfield: { ...bfState.brownfield } } : {}),
    },
  };
}

async function assertRetryReleaseReady(engine, project, run) {
  assertCandidateRevisionReleaseSafe(run);
  const liveSnapshot = run.executionMode === 'brownfield' ? await inspectRunWorktree(engine, run) : null;
  const allowDeferredWindowsDelivery = run.executionMode === 'brownfield'
    && shouldDeferWindowsDelivery(deliveryGateContext(engine.store, project, run));
  assertReleasePrerequisites(run, { liveSnapshot, allowDeferredWindowsDelivery });
  if (!await storedEvidenceAvailable(run, engine.store)) throw new HttpError(409, '节点验收文件缺失或内容已变化，不能重试发布。');
}

function resolveRetryTargetGraph(run, projectId, nodeId) {
  const target = String(nodeId || '').trim();
  const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({ projectId, executionMode: run.executionMode || 'greenfield' });
  if (!graph.nodes.some(n => n.id === target)) {
    throw new HttpError(404, `工作流中不存在节点：${target}`);
  }
  return { target, graph };
}

function retryGraph(store, run, target, { modelSelection, modelUsageConfirmed }) {
  const graph = repositoryDefaultsForRetry(store, run);
  const allowed = ['intake', 'meeting', 'spec', 'planning', 'design_review', 'coding', 'api_test'];
  if (!graph || modelUsageConfirmed !== true || !modelSelection || !allowed.includes(target)) {
    throw new HttpError(409, '只可从仓库测试或更早的节点修复旧版默认流程，请核对工作流。');
  }
  return graph;
}

function resolveRetryFeedback(run, target, feedback) {
  if (run.executionMode !== 'brownfield' || target !== 'coding' || String(feedback || '').trim()) {
    return feedback;
  }
  return deriveCodingRetryFeedback(run.brownfieldState) || '';
}

async function retryNode(engine, projectId, runId, options = {}) {
  const { nodeId, awaitCompletion, modelUsageConfirmed, reportSelection, modelSelection, useRepositoryDefaults } = options;
  let { feedback = '' } = options;
  const { store, activeControllers, deliveryController, emitSse, persistRun } = engine;
  const { project, run } = store.getRun(projectId, runId);
  if (activeControllers?.has(runId)) {
    throw new HttpError(409, '当前运行正在执行中，请先暂停或等待结束再重试节点。');
  }
  assertNoSupervisorQuestion(run);
  const { target, graph: currentGraph } = resolveRetryTargetGraph(run, projectId, nodeId);
  const graph = useRepositoryDefaults ? retryGraph(store, run, target, options) : currentGraph;
  let rework;
  if (reportSelection !== undefined) {
    requireRetryConfirmation(target, modelUsageConfirmed);
    ({ rework, feedback } = prepareRework(run, target, feedback, reportSelection));
  }
  if (run.executionMode !== 'brownfield' && deliveryController?.available) {
    requireRetryConfirmation(target, modelUsageConfirmed);
    await deliveryController.retryStageNode(projectId, runId, { nodeId: target, feedback, rework, modelSelection });
    return store.getRun(projectId, runId).run;
  }
  if (target === 'release') {
    await assertRetryReleaseReady(engine, project, run);
  }
  feedback = resolveRetryFeedback(run, target, feedback);
  const impact = analyzeChangeImpact(graph, graph, [target]);
  const resetIds = new Set([target, ...impact.affectedDownstreamIds]);
  await persistRun(projectId, runId, r => {
    recordRework(r, rework);
    if (modelSelection) r.modelSelection = modelSelection;
    if (useRepositoryDefaults) {
      r.repositoryDefaultsRepair = { at: new Date().toISOString(), nodeId: target, previousGraph: currentGraph };
      r.workflowGraph = graph;
      resetIds.add('e2e_test');
    }
    const deferredWindows = r.executionMode === 'brownfield'
      && shouldDeferWindowsDelivery(deliveryGateContext(store, project, r));
    resetRetryRunState(r, target, resetIds, { deferredWindows });
  });
  emitSse?.({ projectId, runId, nodeId: target, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'pending', resetDownstream: [...resetIds], message: `重置节点 ${target} 及其下游（共 ${resetIds.size} 节点）准备重试。` } });
  if (run.executionMode === 'brownfield') {
    const p = executeBrownfieldStateMachine(engine, { projectId, runId, startFromNodeId: target, humanFeedback: feedback || null });
    if (awaitCompletion) await p;
  }
  return store.getRun(projectId, runId).run;
}

async function filterWavesForRestoredCommit(worktreePath, waves, restoredCommitSha) {
  if (!Array.isArray(waves) || !waves.length) return [];
  const kept = [];
  for (const wave of waves) {
    const completed = wave?.status === 'completed' || (!wave?.status && Boolean(wave?.resultCommit));
    if (!completed || !GIT_COMMIT_SHA_RE.test(String(wave.resultCommit || ''))) continue;
    if (await isCommitAncestor(worktreePath, wave.resultCommit, restoredCommitSha)) {
      kept.push(wave);
    }
  }
  return kept;
}

function clearRollbackTransientState(r, retainedFollowUpWaves = null) {
  delete r.blockedMilestone;
  const state = r.brownfieldState;
  if (!state) return;
  for (const key of ['teamAssignment', 'brownfieldLayerProgress', 'pendingRecovery', 'blockedMilestone', 'windowsPlayer', 'windowsFault']) {
    delete state[key];
  }
  if (state.brownfield) {
    for (const key of ['blockedMilestone', 'milestoneGateStatus', 'milestoneSummaries', 'windowsReceipt', 'runtimeProof', 'runtimeProofStatus']) {
      delete state.brownfield[key];
    }
  }
  if (Array.isArray(state.followUpWaves)) {
    state.followUpWaves = Array.isArray(retainedFollowUpWaves) ? retainedFollowUpWaves : [];
  }
}

function applyRollbackState(r, { cp, rewound, rollbackId, rollbackAt, refreshedDiff, retainedFollowUpWaves }) {
  r.controlMetrics = {
    ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
    rollbacks: (r.controlMetrics?.rollbacks || 0) + 1,
  };
  r.lastRollback = {
    id: rollbackId,
    checkpointId: cp.id,
    rescueRef: rewound.rescueRef,
    restoredCommitSha: rewound.restoredCommitSha,
    at: rollbackAt,
  };
  clearRollbackTransientState(r, retainedFollowUpWaves);
  transitionCandidateRevision(r, {
    newHeadCommit: rewound.restoredCommitSha,
    reason: 'rollback',
    refreshedDiff,
    actor: 'local-owner',
    summary: '工作区已回滚，旧验收结果已失效，需重新执行验收。',
  });
}

async function rollbackCheckpoint(engine, projectId, runId, { checkpointId } = {}) {
  const { store, activeControllers, emitSse, persistRun } = engine;
  const { run } = store.getRun(projectId, runId);
  if (activeControllers?.has(runId)) {
    throw new HttpError(409, '当前运行正在执行中，请先暂停或等待结束后再回滚检查点。');
  }
  assertNoSupervisorQuestion(run);
  const cp = store.getCheckpoint(runId, String(checkpointId || '').trim());
  if (!run.worktreePath) {
    throw new HttpError(409, '该运行未关联隔离 Git Worktree，无法执行工作区检查点回滚。');
  }
  const rewindFn = engine.rewindToCheckpoint || rewindToCheckpoint;
  const diffFn = engine.diffSinceCommit || diffSinceCommit;
  const rewound = await rewindFn({ worktreePath: run.worktreePath, runId, targetCommitSha: cp.gitCommitSha });
  const retainedFollowUpWaves = await filterWavesForRestoredCommit(run.worktreePath, run.brownfieldState?.followUpWaves, rewound.restoredCommitSha);
  let refreshedDiff = null;
  if (run.baseCommitSha && GIT_COMMIT_SHA_RE.test(String(run.baseCommitSha))) {
    try {
      refreshedDiff = await diffFn({ worktreePath: run.worktreePath, baseCommitSha: run.baseCommitSha });
    } catch {
      refreshedDiff = null;
    }
  }
  const rollbackId = `rb-${randomUUID().slice(0, 8)}`;
  const rollbackAt = new Date().toISOString();
  if (engine.worktreesRoot) {
    await clearReviewSnapshot(path.join(engine.worktreesRoot, '_reviews', projectId), runId);
  }
  await persistRun(projectId, runId, r => applyRollbackState(r, { cp, rewound, rollbackId, rollbackAt, refreshedDiff, retainedFollowUpWaves }));
  store.recordCheckpoint?.(runId, { ...cp, rescueRef: rewound.rescueRef });
  emitSse?.({
    projectId, runId, nodeId: cp.nodeId, eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED,
    data: { checkpointId: cp.id, gitTag: cp.gitTag, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha, message: `已安全回滚到检查点 ${cp.gitTag}，失败现场已保存至 ${rewound.rescueRef}，旧测试与审查记录已清空，请重新验证。` },
  });
  return { run: store.getRun(projectId, runId).run, rescueRef: rewound.rescueRef, restoredCommitSha: rewound.restoredCommitSha };
}

function assertMergeableBrownfieldRun(run, liveSnapshot = null) {
  if (run.executionMode !== 'brownfield' || !run.targetRepoPath || !run.gitBranch) {
    throw new HttpError(409, '该运行未关联存量仓库候选分支，无法执行合并。');
  }
  assertCandidateRevisionReleaseSafe(run);
  if (run.status !== 'completed') {
    throw new HttpError(409, `仅已完成验收的增量运行允许合并分支（当前状态：${run.status}）。`);
  }
  assertReleasePrerequisites(run, { requireCompletedRelease: true, liveSnapshot });
}

async function assertMergeWindowsDelivery(store, project, run) {
  const deliveryCtx = deliveryGateContext(store, project, run);
  if (!windowsDeliveryRequested(deliveryCtx)) return;
  try {
    await verifyDelivery(deliveryCtx);
  } catch (error) {
    throw new HttpError(409, `Windows 交付文件校验失败，禁止合并：${error.message}`);
  }
}

async function mergeBranch(engine, projectId, runId, { targetBranch = null, expectedHeadCommit = null } = {}) {
  const { store, emitSse, persistRun } = engine;
  const { project, run } = store.getRun(projectId, runId);
  const liveSnapshot = await inspectRunWorktree(engine, run);
  assertMergeableBrownfieldRun(run, liveSnapshot);
  if (!await storedEvidenceAvailable(run, store)) throw new HttpError(409, '节点验收文件缺失或内容已变化，不能合并。');
  await assertMergeWindowsDelivery(store, project, run);
  if (run.mergedBranchInfo?.mergeCommitSha) return { run, merge: run.mergedBranchInfo };
  const expectedBranchCommit = run.brownfieldState?.brownfield?.headCommitSha || null;
  const mergeFn = engine.mergeWorktreeBranch || mergeWorktreeBranch;
  const merge = await mergeFn({
    repoPath: run.targetRepoPath,
    branchName: run.gitBranch,
    targetBranch: targetBranch || null,
    expectedHeadCommit: expectedHeadCommit || null,
    expectedBranchCommit,
  });
  const mergedInfo = { ...merge, mergedAt: new Date().toISOString() };
  await persistRun(projectId, runId, r => { r.mergedBranchInfo = mergedInfo; });
  store.appendAuditEvent?.({ projectId, runId, eventType: 'brownfield.branch_merged', actor: 'local-owner', payload: mergedInfo });
  emitSse?.({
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
    canStopRun: runId => engine.activeControllers?.get(runId)?.signal.aborted === false,
    stopRun: (projectId, runId) => stopRun(engine, projectId, runId),
    pauseRun: (projectId, runId) => pauseRun(engine, projectId, runId),
    resumeRun: (projectId, runId, opts) => resumeRun(engine, projectId, runId, opts),
    humanDecision: (projectId, runId, opts, subject) => humanDecision(engine, projectId, runId, opts, subject),
    retryNode: (projectId, runId, opts) => retryNode(engine, projectId, runId, opts),
    rollbackCheckpoint: (projectId, runId, opts) => rollbackCheckpoint(engine, projectId, runId, opts),
    mergeBranch: (projectId, runId, opts) => mergeBranch(engine, projectId, runId, opts),
  };
}
