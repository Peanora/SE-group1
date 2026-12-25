import { validatePrdDecision } from '../requirements-context.mjs';
import { approveNodeEvidence } from '../workflow/node-evidence.mjs';
import { buildCheckpointResumeTask, resetRewoundRun, rewindCheckpoint, verifyExecution } from './checkpoint.mjs';
import {
  assertCheckpointWorkflowBinding,
  collectConsumedChallengeIds,
  computeWorkflowGraphHash,
  createBoundGateApproval,
} from './approval-guard.mjs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { MAX_PRD_REVISIONS, appendEvent, jsonPretty } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';

async function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, payload) {
  const tmp = filePath + '.tmp';
  await writeFile(tmp, jsonPretty(payload), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

function findArtifactContent(artifacts, name) {
  return (artifacts || []).find(a => a.name === name)?.content ?? '';
}

function resolvePrdRequirements(checkpoint, project) {
  const rawSource = project.source?.content ?? project.source?.text ?? '';
  const requirements = typeof checkpoint?.requirements === 'string' && checkpoint.requirements.trim()
    ? checkpoint.requirements
    : String(rawSource).trim();
  if (!requirements) {
    throw Object.assign(new Error('缺少原始需求基线，无法继续执行。'), { status: 409 });
  }
  return requirements;
}

function firstDefined(...values) {
  return values.find(v => v !== undefined && v !== null);
}

function buildFallbackMeetingResult(ad, run, currentRound, currentPrdHash) {
  return {
    round: currentRound,
    prd: ad.meeting?.prd ?? null,
    prdHash: currentPrdHash,
    seatOutputs: [],
    minutesMarkdown: findArtifactContent(run.artifacts, 'meeting-minutes.md'),
    prdMarkdown: findArtifactContent(run.artifacts, 'prd.md'),
  };
}

function resolveMeetingSnapshot(checkpoint, ad, run, prevApproval) {
  const cpMeeting = checkpoint?.meetingResult;
  const adMeeting = ad.meeting;
  const currentRound = Math.max(1, Number(firstDefined(prevApproval.round, cpMeeting?.round, adMeeting?.round, 1)));
  const currentPrdHash = firstDefined(prevApproval.prdHash, cpMeeting?.prdHash, adMeeting?.prdHash) ?? null;
  const meetingResult = cpMeeting?.prd
    ? cpMeeting
    : buildFallbackMeetingResult(ad, run, currentRound, currentPrdHash);
  if (!meetingResult.prd) {
    throw Object.assign(new Error('未找到当前轮次的 PRD 基线快照，无法继续。'), { status: 409 });
  }
  return { currentRound, currentPrdHash, meetingResult };
}

function resolveWorkflowBinding(cp, run) {
  const workflowGraph = cp.workflowGraph ?? run.workflowGraph ?? null;
  return {
    workflowGraph,
    workflowGraphHash: cp.workflowGraphHash ?? computeWorkflowGraphHash(workflowGraph),
    workflowVersionId: cp.workflowVersionId ?? run.workflowVersionId ?? null,
    workflowVersionTag: cp.workflowVersionTag ?? run.workflowVersionTag ?? null,
  };
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolvePriorGateState(cp, run) {
  let gateApprovals = null;
  if (Array.isArray(cp.gateApprovals) && cp.gateApprovals.length) gateApprovals = [...cp.gateApprovals];
  else if (Array.isArray(run.gateApprovals) && run.gateApprovals.length) gateApprovals = [...run.gateApprovals];
  else if (Array.isArray(cp.gateApprovals) || Array.isArray(run.gateApprovals)) gateApprovals = [];

  const approvedGates = Array.isArray(cp.approvedGates)
    ? [...cp.approvedGates]
    : (Array.isArray(gateApprovals)
      ? gateApprovals.filter(item => item?.action === 'approve' && item?.nodeId).map(item => item.nodeId)
      : []);
  return { approvedGates, gateApprovals };
}

function resolvePriorExecutionState(checkpoint, ad, run) {
  const cp = checkpoint ?? {};
  const priorArtifacts = Array.isArray(cp.priorArtifacts) && checkpoint.priorArtifacts.length
    ? checkpoint.priorArtifacts
    : (run.artifacts ?? []);
  const { approvedGates, gateApprovals } = resolvePriorGateState(cp, run);
  return {
    ...resolveWorkflowBinding(cp, run),
    approvedGates,
    gateApprovals,
    priorReceipts: Array.isArray(cp.priorReceipts) ? checkpoint.priorReceipts : [],
    priorDurationMs: Number.isFinite(cp.priorDurationMs) ? checkpoint.priorDurationMs : (ad.durationMs ?? 0),
    priorNodeTraces: cp.priorNodeTraces ?? run.nodeTraces ?? null,
    priorArtifacts,
  };
}

function stageSeedOf(checkpoint) {
  return checkpoint?.stageSeed ?? checkpoint?.greenfieldSnapshot?.stageSeed ?? null;
}

function resolveCheckpointLineage(checkpoint, ad) {
  return {
    initialFiles: Array.isArray(checkpoint?.initialFiles) ? checkpoint.initialFiles : [],
    stageSeed: stageSeedOf(checkpoint),
    iterationFeedback: checkpoint?.iterationFeedback ?? ad.iterationFeedback ?? null,
    parentRunId: checkpoint?.parentRunId ?? ad.parentRunId ?? null,
    previousDeliveryCommit: checkpoint?.previousDeliveryCommit ?? ad.previousDeliveryCommit ?? null,
  };
}

function assertChallengeTokenUsable(cp, run, {
  expectedChallenge,
  cpChallenge,
  submittedChallenge,
  mismatchMessage,
  staleMessage,
}) {
  if (expectedChallenge && cpChallenge && expectedChallenge !== cpChallenge) {
    throw Object.assign(new Error(staleMessage), { status: 409 });
  }
  const activeChallenge = cpChallenge ?? expectedChallenge;
  if (submittedChallenge && (!activeChallenge || submittedChallenge !== activeChallenge)) {
    throw Object.assign(new Error(mismatchMessage), { status: 409 });
  }
  const consumedChallenges = collectConsumedChallengeIds(cp, run);
  if (activeChallenge && consumedChallenges.has(activeChallenge)) {
    throw Object.assign(new Error('该审批令牌已被消费，禁止重复使用以越过下一道门禁。'), { status: 409 });
  }
  if (submittedChallenge && consumedChallenges.has(submittedChallenge)) {
    throw Object.assign(new Error('提交的审批令牌已被消费，拒绝重复使用。'), { status: 409 });
  }
}

function assertPrdCheckpointUsable(checkpoint, ad, run, input = null) {
  if (!checkpoint) return;
  if (checkpoint.consumed === true) {
    throw Object.assign(new Error('当前轮次 PRD 审批已被消费，请勿重复提交。'), { status: 409 });
  }
  assertCheckpointWorkflowBinding(checkpoint, run);
  assertChallengeTokenUsable(checkpoint, run, {
    expectedChallenge: nonEmptyString(ad.prdApproval?.challengeId ?? run.prdApproval?.challengeId),
    cpChallenge: nonEmptyString(checkpoint.prdChallengeId),
    submittedChallenge: nonEmptyString(input?.challengeId),
    staleMessage: 'PRD 审批令牌已失效，请刷新最新会议结果后重试。',
    mismatchMessage: '提交的 PRD 审批令牌与当前会议轮次不匹配，拒绝重复消费。',
  });
}

async function loadPrdCheckpointData(state, project, run, input = null) {
  const ad = run.automaticDelivery;
  const checkpoint = await readJsonIfPresent(state.archivePaths(run.id).prdCheckpoint);
  assertPrdCheckpointUsable(checkpoint, ad, run, input);
  const requirements = resolvePrdRequirements(checkpoint, project);
  const prevApproval = ad.prdApproval ?? run.prdApproval ?? {};
  const { currentRound, currentPrdHash, meetingResult } = resolveMeetingSnapshot(checkpoint, ad, run, prevApproval);
  return {
    checkpoint,
    requirements,
    workflowTemplate: normalizeWorkflowTemplate(checkpoint?.workflowTemplate ?? ad.workflowTemplate ?? run.workflowTemplate),
    preparationMode: checkpoint?.preparationMode ?? run.preparationMode ?? null,
    currentRound,
    revisionCount: Math.max(0, Number(prevApproval.revisionCount ?? (currentRound - 1))),
    currentPrdHash,
    history: Array.isArray(prevApproval.history) ? [...prevApproval.history] : [],
    meetingResult,
    ...resolvePriorExecutionState(checkpoint, ad, run),
    ...resolveCheckpointLineage(checkpoint, ad),
  };
}

async function handlePrdRevise(state, ctx, input, statusFn) {
  const { projectId, runId, actor, now, data } = ctx;
  const feedback = typeof input?.feedback === 'string' ? input.feedback.trim() : '';
  if (!feedback || feedback.length > 4000) {
    throw Object.assign(new Error('请填写 1 至 4000 字的 PRD 修订意见后再提交。'), { status: 400 });
  }
  if (data.revisionCount >= MAX_PRD_REVISIONS) {
    throw Object.assign(new Error(`PRD 人工修订已达上限（${MAX_PRD_REVISIONS} 轮），请批准当前基线或新建运行调整原始需求。`), { status: 409 });
  }
  const nextRound = data.currentRound + 1;
  const nextRevisionCount = data.revisionCount + 1;
  data.history.push({ round: data.currentRound, action: 'revise', feedback, prdHash: data.currentPrdHash, at: now, actor });
  const nextApproval = {
    required: true, status: 'revising', round: nextRound, revisionCount: nextRevisionCount,
    maxRevisions: MAX_PRD_REVISIONS, prdHash: data.currentPrdHash,
    approvedAt: null, approvedBy: null, note: null, history: data.history,
  };
  const preservedApprovedGates = data.approvedGates.filter(id => id !== 'meeting');
  const preservedGateApprovals = Array.isArray(data.gateApprovals)
    ? data.gateApprovals.filter(item => item?.nodeId !== 'meeting')
    : data.gateApprovals;
  if (data.checkpoint) {
    await writeJsonAtomic(state.archivePaths(runId).prdCheckpoint, {
      ...data.checkpoint,
      consumed: true,
      consumedAction: 'revise',
      consumedAt: now,
      consumedChallengeId: data.checkpoint.prdChallengeId ?? null,
    });
  }
  await state.persistRunState(projectId, runId, {
    status: 'running', phase: 'meeting', requirePrdApproval: true, prdApproval: nextApproval,
    progress: { phase: 'meeting', workflowTemplate: data.workflowTemplate, message: `已收到人工修订意见，正在启动第 ${nextRound} 轮多角色需求讨论会…` },
    error: null,
  }, (targetRun, ts) => {
    targetRun.prdApproval = nextApproval;
    if (Array.isArray(preservedGateApprovals)) targetRun.gateApprovals = preservedGateApprovals;
    if (!Array.isArray(targetRun.decisions)) targetRun.decisions = [];
    targetRun.decisions.push({
      action: 'revise_prd',
      round: data.currentRound,
      revision: data.currentPrdHash,
      challengeId: data.checkpoint?.prdChallengeId ?? null,
      feedback,
      actor,
      at: ts,
    });
    appendEvent(targetRun, { level: 'info', stageId: 'spec', message: `${actor} 提交第 ${nextRevisionCount}/${MAX_PRD_REVISIONS} 轮 PRD 修订意见，重开需求讨论会：${feedback.slice(0, 120)}`, time: ts });
  });
  executeDeliveryTask(state, {
    projectId, runId, requirements: data.requirements, workflowTemplate: data.workflowTemplate,
    ...(data.preparationMode ? { preparationMode: data.preparationMode } : {}),
    workflowGraph: data.workflowGraph, workflowGraphHash: data.workflowGraphHash,
    workflowVersionId: data.workflowVersionId, workflowVersionTag: data.workflowVersionTag,
    approvedGates: preservedApprovedGates, gateApprovals: preservedGateApprovals,
    requirePrdApproval: true, initialFiles: data.initialFiles, iterationFeedback: data.iterationFeedback, stageSeed: data.stageSeed,
    parentRunId: data.parentRunId,
    previousDeliveryCommit: data.previousDeliveryCommit,
    resumeFrom: {
      mode: 'revise_meeting', runId, round: nextRound, revisionFeedback: feedback, previousPrd: data.meetingResult.prd,
      workflowGraphHash: data.workflowGraphHash, workflowVersionId: data.workflowVersionId, workflowVersionTag: data.workflowVersionTag,
      parentBaselineId: data.meetingResult.baseline?.baselineId,
      priorReceipts: data.priorReceipts, priorDurationMs: data.priorDurationMs,
      priorNodeTraces: data.priorNodeTraces, priorArtifacts: data.priorArtifacts,
    },
  });
  const updated = state.store.getRun(projectId, runId);
  return { run: updated.run, automaticDelivery: await statusFn(updated.project, updated.run) };
}

async function syncGateCheckpointAfterPrdApprove(state, {
  projectId, runId, now, data, approvalRecord, nextApprovedGates, nextGateApprovals, actor,
}) {
  const gatePath = state.archivePaths(runId).gateCheckpoint;
  const existing = await readJsonIfPresent(gatePath);
  const traces = data.priorNodeTraces ? structuredClone(data.priorNodeTraces) : null;
  if (traces?.meeting) {
    approveNodeEvidence(traces.meeting, nextGateApprovals.find(entry => entry.nodeId === 'meeting') ?? approvalRecord);
    traces.meeting.summary = `${actor} 已批准第 ${data.currentRound} 轮 PRD 基线，进入设计规格阶段。`;
  }
  await writeJsonAtomic(gatePath, {
    version: 2,
    ...(existing ?? {}),
    requirePrdApproval: true,
    savedAt: now,
    projectId,
    runId,
    requirements: data.requirements,
    workflowTemplate: data.workflowTemplate,
    ...(data.preparationMode ? { preparationMode: data.preparationMode } : {}),
    workflowGraph: data.workflowGraph,
    workflowGraphHash: data.workflowGraphHash,
    workflowVersionId: data.workflowVersionId,
    workflowVersionTag: data.workflowVersionTag,
    approvedGates: nextApprovedGates,
    gateApprovals: nextGateApprovals,
    initialFiles: data.initialFiles,
    iterationFeedback: data.iterationFeedback,
    parentRunId: data.parentRunId,
    previousDeliveryCommit: data.previousDeliveryCommit,
    lastStageId: 'meeting',
    pendingHumanNodeId: null,
    gateChallengeId: null,
    consumed: true,
    consumedAction: 'approve',
    consumedAt: now,
    consumedChallengeId: data.checkpoint?.prdChallengeId ?? null,
    greenfieldSnapshot: {
      ...(existing?.greenfieldSnapshot ?? {}),
      ...(data.stageSeed ? { stageSeed: data.stageSeed } : {}),
      meetingResult: { ...data.meetingResult, approval: approvalRecord },
      ...(data.workflowGraphHash ? { workflowGraphHash: data.workflowGraphHash } : {}),
      ...(data.workflowVersionId ? { workflowVersionId: data.workflowVersionId } : {}),
      ...(data.workflowVersionTag ? { workflowVersionTag: data.workflowVersionTag } : {}),
    },
    priorReceipts: data.priorReceipts,
    priorDurationMs: data.priorDurationMs,
    priorNodeTraces: traces,
    priorArtifacts: data.priorArtifacts,
  });
}

async function handlePrdApprove(state, ctx, input, statusFn) {
  const { projectId, runId, actor, now, data } = ctx;
  const note = validatePrdDecision(input, data);
  data.history.push({ round: data.currentRound, action: 'approve', note: note || null, prdHash: data.currentPrdHash, at: now, actor });
  const approvalRecord = { revision: data.currentPrdHash, round: data.currentRound, approvedAt: now, approvedBy: actor, note: note || null };
  const nextApproval = {
    required: true, status: 'approved', round: data.currentRound, revisionCount: data.revisionCount,
    maxRevisions: MAX_PRD_REVISIONS, prdHash: data.currentPrdHash,
    approvedAt: now, approvedBy: actor, note: note || null, history: data.history,
  };
  const meetingGateApproval = createBoundGateApproval({
    nodeId: 'meeting',
    runId,
    challengeId: data.checkpoint?.prdChallengeId ?? null,
    workflowGraphHash: data.workflowGraphHash,
    workflowVersionId: data.workflowVersionId,
    workflowVersionTag: data.workflowVersionTag,
    actor,
    action: 'approve',
    feedback: note || '',
    at: now,
  });
  const baseGateApprovals = Array.isArray(data.gateApprovals) ? data.gateApprovals : [];
  const nextGateApprovals = [...baseGateApprovals.filter(item => item?.nodeId !== 'meeting'), meetingGateApproval];
  const nextApprovedGates = [...new Set([...data.approvedGates, 'meeting'])];
  if (data.checkpoint) {
    await writeJsonAtomic(state.archivePaths(runId).prdCheckpoint, {
      ...data.checkpoint,
      consumed: true,
      consumedAction: 'approve',
      consumedAt: now,
      consumedChallengeId: data.checkpoint.prdChallengeId ?? null,
      approvedGates: nextApprovedGates,
      gateApprovals: nextGateApprovals,
    });
  }
  await syncGateCheckpointAfterPrdApprove(state, {
    projectId, runId, now, data, approvalRecord, nextApprovedGates, nextGateApprovals, actor,
  });
  await state.persistRunState(projectId, runId, {
    status: 'running', phase: 'spec', requirePrdApproval: true, prdApproval: nextApproval,
    progress: { phase: 'spec', workflowTemplate: data.workflowTemplate, message: 'PRD 已获人工批准，正在进入设计规格阶段…' },
    error: null,
  }, (targetRun, ts) => {
    targetRun.prdApproval = nextApproval;
    targetRun.gateApprovals = nextGateApprovals;
    targetRun.approvals = { ...(targetRun.approvals ?? {}), prd: approvalRecord };
    if (!Array.isArray(targetRun.decisions)) targetRun.decisions = [];
    targetRun.decisions.push({
      action: 'approve_prd',
      round: data.currentRound,
      revision: data.currentPrdHash,
      challengeId: data.checkpoint?.prdChallengeId ?? null,
      ...(note ? { note } : {}),
      actor,
      at: ts,
    });
    appendEvent(targetRun, { level: 'success', stageId: 'spec', message: `${actor} 已批准第 ${data.currentRound} 轮 PRD 基线（SHA-256 ${String(data.currentPrdHash || '').slice(0, 12)}）${note ? `，备注：${note}` : ''}，继续进入设计规格阶段。`, time: ts });
  });
  executeDeliveryTask(state, {
    projectId, runId, requirements: data.requirements, workflowTemplate: data.workflowTemplate,
    ...(data.preparationMode ? { preparationMode: data.preparationMode } : {}),
    workflowGraph: data.workflowGraph, workflowGraphHash: data.workflowGraphHash,
    workflowVersionId: data.workflowVersionId, workflowVersionTag: data.workflowVersionTag,
    approvedGates: nextApprovedGates,
    gateApprovals: nextGateApprovals,
    requirePrdApproval: true, initialFiles: data.initialFiles, iterationFeedback: data.iterationFeedback, stageSeed: data.stageSeed,
    parentRunId: data.parentRunId,
    previousDeliveryCommit: data.previousDeliveryCommit,
    resumeFrom: {
      mode: 'approve_prd', runId, meetingResult: data.meetingResult, approval: approvalRecord,
      workflowGraphHash: data.workflowGraphHash, workflowVersionId: data.workflowVersionId, workflowVersionTag: data.workflowVersionTag,
      priorReceipts: data.priorReceipts, priorDurationMs: data.priorDurationMs,
      priorNodeTraces: data.priorNodeTraces, priorArtifacts: data.priorArtifacts,
    },
  });
  const updated = state.store.getRun(projectId, runId);
  return { run: updated.run, automaticDelivery: await statusFn(updated.project, updated.run) };
}

function resolveGateDecision(cp, run, { targetNode, action, actor, feedback, now }) {
  if (action === 'revise') cp = rewindCheckpoint(cp, targetNode, feedback);
  else verifyExecution(cp.greenfieldSnapshot?.execution);
  const nextGateApprovals = buildNextGateApprovals(cp, run, { targetNode, action, actor, feedback, now });
  const trace = cp.priorNodeTraces?.[targetNode];
  if (trace && action === 'approve') {
    approveNodeEvidence(trace, nextGateApprovals.at(-1));
    trace.summary = actor + ' 已批准此步骤。';
  }
  const prevApproved = cp.approvedGates || [];
  const nextApproved = action === 'approve'
    ? [...new Set([...prevApproved, targetNode])]
    : prevApproved.filter(id => id !== targetNode);
  const nextSnapshot = cp.greenfieldSnapshot;
  const nextRequirements = cp.requirements;
  return { cp, nextRequirements, nextApproved, nextSnapshot, nextGateApprovals };
}

function buildGateDecisionMessage(subject, action, targetNode) {
  const actorName = subject?.displayName || '负责人';
  if (action === 'approve') return `${actorName} 批准节点 ${targetNode}，继续执行后续阶段。`;
  return `${actorName} 提交修订意见，重新执行节点 ${targetNode}。`;
}

function assertAwaitingPrdApproval(run, isActive) {
  const ad = run.automaticDelivery;
  if (!ad || ad.engine !== 'agentic' || ad.status !== 'awaiting_prd_approval' || isActive) {
    throw Object.assign(new Error('当前运行不处于等待人工确认 PRD 的状态，无法执行审批或修订。'), { status: 409 });
  }
}

function parsePrdApprovalAction(input) {
  const action = typeof input?.action === 'string' ? input.action.trim() : '';
  if (action !== 'approve' && action !== 'revise') {
    throw Object.assign(new Error('action 必须为 approve（批准）或 revise（提交修订意见）。'), { status: 400 });
  }
  return action;
}

function resolvePrdActor(subject) {
  return subject?.displayName || subject?.name || subject?.id || 'Product Owner';
}

function validateNodeGateAction(action, feedback) {
  if (!['approve', 'revise', 'reject'].includes(action)) {
    throw Object.assign(new Error('action 必须为 approve、revise 或 reject。'), { status: 400 });
  }
  if (action === 'revise' && !String(feedback || '').trim()) {
    throw Object.assign(new Error('选择修订（revise）时必须填写具体意见 feedback。'), { status: 400 });
  }
}

function assertNodeGateCheckpoint(cp, run, targetNode, challengeId) {
  if (!cp) throw Object.assign(new Error('未找到该节点的检查点快照，无法恢复。'), { status: 409 });
  if (cp.consumed === true || !cp.pendingHumanNodeId) {
    throw Object.assign(new Error('该人工审批已被消费或已失效，请勿重复提交。'), { status: 409 });
  }
  assertCheckpointWorkflowBinding(cp, run);
  if (targetNode !== cp.pendingHumanNodeId || targetNode !== run.pendingHumanNodeId) {
    throw Object.assign(new Error('当前待审批节点已变化，请刷新后确认。'), { status: 409 });
  }
  if (run.pendingGateChallenge?.nodeId && run.pendingGateChallenge.nodeId !== targetNode) {
    throw Object.assign(new Error('审批令牌绑定节点与当前待审批节点不一致，请刷新后确认。'), { status: 409 });
  }
  assertChallengeTokenUsable(cp, run, {
    expectedChallenge: nonEmptyString(run.pendingGateChallenge?.challengeId),
    cpChallenge: nonEmptyString(cp.gateChallengeId),
    submittedChallenge: nonEmptyString(challengeId),
    staleMessage: '审批令牌已失效或已被消费，请刷新后确认。',
    mismatchMessage: '提交的审批令牌与当前待审批节点不匹配，拒绝重复消费。',
  });
}

function buildNextGateApprovals(cp, run, { targetNode, action, actor, feedback, now }) {
  const existing = Array.isArray(cp.gateApprovals) ? cp.gateApprovals : [];
  if (action !== 'approve') return existing.filter(item => item?.nodeId !== targetNode);
  const entry = createBoundGateApproval({
    nodeId: targetNode,
    runId: run.id,
    challengeId: cp.gateChallengeId ?? null,
    workflowGraphHash: cp.workflowGraphHash ?? computeWorkflowGraphHash(cp.workflowGraph ?? run.workflowGraph),
    workflowVersionId: cp.workflowVersionId ?? run.workflowVersionId ?? null,
    workflowVersionTag: cp.workflowVersionTag ?? run.workflowVersionTag ?? null,
    actor,
    action,
    feedback,
    at: now,
  });
  return [...existing.filter(item => item?.nodeId !== targetNode), entry];
}

async function handleNodeGateReject(state, { projectId, runId, gatePath, cp, run, targetNode, record, actor, now }) {
  const rejectEntry = createBoundGateApproval({
    nodeId: targetNode,
    runId: run.id,
    challengeId: cp.gateChallengeId ?? null,
    workflowGraphHash: record.workflowGraphHash,
    workflowVersionId: record.workflowVersionId,
    workflowVersionTag: cp.workflowVersionTag ?? run.workflowVersionTag ?? null,
    actor,
    action: 'reject',
    feedback: record.feedback,
    at: now,
  });
  const nextApproved = (cp.approvedGates || []).filter(id => id !== targetNode);
  const nextGateApprovals = [...(Array.isArray(cp.gateApprovals) ? cp.gateApprovals : []), rejectEntry];
  await writeJsonAtomic(gatePath, {
    ...cp,
    pendingHumanNodeId: null,
    consumed: true,
    consumedAction: 'reject',
    consumedAt: now,
    consumedChallengeId: cp.gateChallengeId ?? null,
    approvedGates: nextApproved,
    gateApprovals: nextGateApprovals,
  });
  await state.persistRunState(projectId, runId, { status: 'stopped', phase: 'stopped', error: null }, (r, ts) => {
    r.pendingHumanNodeId = null;
    r.pendingGateChallenge = null;
    r.gateApprovals = nextGateApprovals;
    if (r.nodeTraces?.[targetNode]) {
      r.nodeTraces[targetNode].status = 'failed';
      r.nodeTraces[targetNode].finishedAt = ts;
      r.nodeTraces[targetNode].summary = `${actor} 驳回该人工门禁${record.feedback ? `：${record.feedback}` : ''}，运行已终止。`;
    }
    r.decisions = [...(r.decisions ?? []), record];
    appendEvent(r, { level: 'warn', stageId: targetNode, message: `人工驳回节点 ${targetNode}，已停止运行。`, time: ts });
  });
  return state.store.getRun(projectId, runId).run;
}

/**
 * Create PRD approval and custom workflow node human-gate handlers.
 * @param {Object} state
 * @param {Function} statusFn
 */
export function createPrdApprovalHandlers(state, statusFn) {
  const inFlightDecisions = new Set();

  async function withDecisionLock(runId, fn) {
    if (inFlightDecisions.has(runId)) {
      throw Object.assign(new Error('当前运行的审批正在处理中，请勿重复提交。'), { status: 409 });
    }
    inFlightDecisions.add(runId);
    try {
      return await fn();
    } finally {
      inFlightDecisions.delete(runId);
    }
  }

  return {
    async approveNodeGate(projectId, runId, { nodeId, action, feedback = '', challengeId = null } = {}, subject = null) {
      return withDecisionLock(runId, async () => {
        validateNodeGateAction(action, feedback);
        const { run } = state.store.getRun(projectId, runId);
        if (run.status !== 'awaiting_human' || state.activeRuns.has(runId)) {
          throw Object.assign(new Error('当前绿地运行不处于自定义节点人工等待状态。'), { status: 409 });
        }
        const gatePath = state.archivePaths(runId).gateCheckpoint;
        let cp = await readJsonIfPresent(gatePath);
        const targetNode = String(nodeId || cp?.pendingHumanNodeId || run.pendingHumanNodeId || '');
        assertNodeGateCheckpoint(cp, run, targetNode, challengeId);

        const actor = resolvePrdActor(subject);
        const now = new Date().toISOString();
        const record = {
          actor,
          action,
          nodeId: targetNode,
          challengeId: cp.gateChallengeId ?? null,
          workflowGraphHash: cp.workflowGraphHash ?? computeWorkflowGraphHash(cp.workflowGraph ?? run.workflowGraph),
          workflowVersionId: cp.workflowVersionId ?? run.workflowVersionId ?? null,
          feedback: String(feedback).trim(),
          at: now,
        };
        if (action === 'reject') {
          return handleNodeGateReject(state, { projectId, runId, gatePath, cp, run, targetNode, record, actor, now });
        }

        const decision = resolveGateDecision(cp, run, { targetNode, action, actor, feedback, now });
        cp = decision.cp;
        const { nextRequirements, nextApproved, nextSnapshot, nextGateApprovals } = decision;
        const consumedCheckpoint = {
          ...cp,
          pendingHumanNodeId: null,
          consumed: true,
          consumedAction: action,
          consumedAt: now,
          consumedChallengeId: cp.gateChallengeId ?? null,
          approvedGates: nextApproved,
          gateApprovals: nextGateApprovals,
        };
        await writeJsonAtomic(gatePath, consumedCheckpoint);

        await state.persistRunState(projectId, runId, { status: 'running', phase: targetNode, error: null }, (r, ts) => {
          r.pendingHumanNodeId = null;
          r.pendingGateChallenge = null;
          r.gateApprovals = nextGateApprovals;
          if (action === 'revise') resetRewoundRun(r, cp, targetNode);
          else r.nodeTraces = cp.priorNodeTraces;
          r.decisions = [...(r.decisions ?? []), record];
          r.controlMetrics = { ...r.controlMetrics, humanGates: (r.controlMetrics?.humanGates ?? 0) + 1 };
          if (['spec', 'planning'].includes(targetNode)) {
            const key = targetNode === 'spec' ? 'spec' : 'plan';
            const revision = key === 'spec' ? r.specRevision : r.planRevision;
            r.approvals = { ...r.approvals, [key]: action === 'approve' ? { ...record, revision } : null };
          }
          appendEvent(r, { level: 'info', stageId: targetNode, message: buildGateDecisionMessage(subject, action, targetNode), time: ts });
        });
        executeDeliveryTask(state, buildCheckpointResumeTask(projectId, runId, consumedCheckpoint, {
          requirements: nextRequirements, approvedGates: nextApproved, greenfieldSnapshot: nextSnapshot,
        }));
        return state.store.getRun(projectId, runId).run;
      });
    },

    async approvePrd(projectId, runId, input = {}, subject = null) {
      return withDecisionLock(runId, async () => {
        const { project, run } = state.store.getRun(projectId, runId);
        assertAwaitingPrdApproval(run, state.activeRuns.has(runId));
        const action = parsePrdApprovalAction(input);
        const data = await loadPrdCheckpointData(state, project, run, input);
        const ctx = { projectId, runId, actor: resolvePrdActor(subject), now: new Date().toISOString(), data };
        return action === 'revise'
          ? handlePrdRevise(state, ctx, input, statusFn)
          : handlePrdApprove(state, ctx, input, statusFn);
      });
    },
  };
}
