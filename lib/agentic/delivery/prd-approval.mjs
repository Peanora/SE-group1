import { buildCheckpointResumeTask, rewindCheckpoint, verifyExecution } from './checkpoint.mjs';
import { readFile } from 'node:fs/promises';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { MAX_PRD_REVISIONS, appendEvent } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';

async function readJsonIfPresent(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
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

function resolvePriorExecutionState(checkpoint, ad, run) {
  const cp = checkpoint ?? {};
  const priorArtifacts = Array.isArray(cp.priorArtifacts) && checkpoint.priorArtifacts.length
    ? checkpoint.priorArtifacts
    : (run.artifacts ?? []);
  return {
    workflowGraph: cp.workflowGraph ?? run.workflowGraph ?? null,
    approvedGates: cp.approvedGates ?? [],
    priorReceipts: Array.isArray(cp.priorReceipts) ? checkpoint.priorReceipts : [],
    priorDurationMs: Number.isFinite(cp.priorDurationMs) ? checkpoint.priorDurationMs : (ad.durationMs ?? 0),
    priorNodeTraces: cp.priorNodeTraces ?? run.nodeTraces ?? null,
    priorArtifacts,
  };
}

function resolveCheckpointLineage(checkpoint, ad) {
  return {
    initialFiles: Array.isArray(checkpoint?.initialFiles) ? checkpoint.initialFiles : [],
    iterationFeedback: checkpoint?.iterationFeedback ?? ad.iterationFeedback ?? null,
    parentRunId: checkpoint?.parentRunId ?? ad.parentRunId ?? null,
    previousDeliveryCommit: checkpoint?.previousDeliveryCommit ?? ad.previousDeliveryCommit ?? null,
  };
}

async function loadPrdCheckpointData(state, project, run) {
  const ad = run.automaticDelivery;
  const checkpoint = await readJsonIfPresent(state.archivePaths(run.id).prdCheckpoint);
  const requirements = resolvePrdRequirements(checkpoint, project);
  const prevApproval = ad.prdApproval ?? run.prdApproval ?? {};
  const { currentRound, currentPrdHash, meetingResult } = resolveMeetingSnapshot(checkpoint, ad, run, prevApproval);
  return {
    requirements,
    workflowTemplate: normalizeWorkflowTemplate(checkpoint?.workflowTemplate ?? ad.workflowTemplate ?? run.workflowTemplate),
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
  await state.persistRunState(projectId, runId, {
    status: 'running', phase: 'meeting', requirePrdApproval: true, prdApproval: nextApproval,
    progress: { phase: 'meeting', workflowTemplate: data.workflowTemplate, message: `已收到人工修订意见，正在启动第 ${nextRound} 轮多角色需求讨论会…` },
    error: null,
  }, (targetRun, ts) => {
    targetRun.prdApproval = nextApproval;
    if (!Array.isArray(targetRun.decisions)) targetRun.decisions = [];
    targetRun.decisions.push({ action: 'revise_prd', round: data.currentRound, revision: data.currentPrdHash, feedback, actor, at: ts });
    appendEvent(targetRun, { level: 'info', stageId: 'spec', message: `${actor} 提交第 ${nextRevisionCount}/${MAX_PRD_REVISIONS} 轮 PRD 修订意见，重开需求讨论会：${feedback.slice(0, 120)}`, time: ts });
  });
  executeDeliveryTask(state, {
    projectId, runId, requirements: data.requirements, workflowTemplate: data.workflowTemplate,
    workflowGraph: data.workflowGraph, approvedGates: data.approvedGates,
    requirePrdApproval: true, initialFiles: data.initialFiles, iterationFeedback: data.iterationFeedback,
    parentRunId: data.parentRunId,
    previousDeliveryCommit: data.previousDeliveryCommit,
    resumeFrom: {
      mode: 'revise_meeting', round: nextRound, revisionFeedback: feedback, previousPrd: data.meetingResult.prd,
      parentBaselineId: data.meetingResult.baseline?.baselineId,
      priorReceipts: data.priorReceipts, priorDurationMs: data.priorDurationMs,
      priorNodeTraces: data.priorNodeTraces, priorArtifacts: data.priorArtifacts,
    },
  });
  const updated = state.store.getRun(projectId, runId);
  return { run: updated.run, automaticDelivery: await statusFn(updated.project, updated.run) };
}

function validatePrdDecision(input, data) {
  const expectedPrdHash = typeof input?.expectedPrdHash === 'string' && input.expectedPrdHash.trim()
    ? input.expectedPrdHash.trim()
    : null;
  if (expectedPrdHash && data.currentPrdHash && expectedPrdHash !== data.currentPrdHash) {
    throw Object.assign(new Error('PRD 基线版本已变化，请刷新页面核对最新 PRD 后再批准。'), { status: 409 });
  }
  const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 1000) : '';
  if (!data.meetingResult.prd.inScope?.length) throw Object.assign(new Error('尚无可批准的需求条款，请提交修订意见。'), { status: 409 });
  if (!note && data.meetingResult.consensusVotes?.some(row => row.hasOpposition)) {
    throw Object.assign(new Error('请说明反对意见如何处理，或提交修订意见。'), { status: 400 });
  }
  return note;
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
  await state.persistRunState(projectId, runId, {
    status: 'running', phase: 'spec', requirePrdApproval: true, prdApproval: nextApproval,
    progress: { phase: 'spec', workflowTemplate: data.workflowTemplate, message: 'PRD 已获人工批准，正在进入设计规格阶段…' },
    error: null,
  }, (targetRun, ts) => {
    targetRun.prdApproval = nextApproval;
    targetRun.approvals = { ...(targetRun.approvals ?? {}), prd: approvalRecord };
    if (!Array.isArray(targetRun.decisions)) targetRun.decisions = [];
    targetRun.decisions.push({ action: 'approve_prd', round: data.currentRound, revision: data.currentPrdHash, ...(note ? { note } : {}), actor, at: ts });
    appendEvent(targetRun, { level: 'success', stageId: 'spec', message: `${actor} 已批准第 ${data.currentRound} 轮 PRD 基线（SHA-256 ${String(data.currentPrdHash || '').slice(0, 12)}）${note ? `，备注：${note}` : ''}，继续进入设计规格阶段。`, time: ts });
  });
  executeDeliveryTask(state, {
    projectId, runId, requirements: data.requirements, workflowTemplate: data.workflowTemplate,
    workflowGraph: data.workflowGraph, approvedGates: [...new Set([...data.approvedGates, 'meeting'])],
    requirePrdApproval: true, initialFiles: data.initialFiles, iterationFeedback: data.iterationFeedback,
    parentRunId: data.parentRunId,
    previousDeliveryCommit: data.previousDeliveryCommit,
    resumeFrom: {
      mode: 'approve_prd', meetingResult: data.meetingResult, approval: approvalRecord,
      priorReceipts: data.priorReceipts, priorDurationMs: data.priorDurationMs,
      priorNodeTraces: data.priorNodeTraces, priorArtifacts: data.priorArtifacts,
    },
  });
  const updated = state.store.getRun(projectId, runId);
  return { run: updated.run, automaticDelivery: await statusFn(updated.project, updated.run) };
}

function resolveGateDecision(cp, targetNode, action, actor, feedback) {
  if (action === 'revise') cp = rewindCheckpoint(cp, targetNode);
  else verifyExecution(cp.greenfieldSnapshot?.execution);
  const trace = cp.priorNodeTraces?.[targetNode];
  if (trace && action === 'approve') {
    trace.status = 'passed';
    trace.summary = actor + ' 已批准此步骤。';
  }
  const prevApproved = cp.approvedGates || [];
  const nextApproved = action === 'approve'
    ? [...new Set([...prevApproved, targetNode])]
    : prevApproved.filter(id => id !== targetNode);
  const nextSnapshot = cp.greenfieldSnapshot;
  const nextRequirements = action === 'revise' && feedback.trim()
    ? `${cp.requirements}\n\n## 人工审阅修订意见（节点 ${targetNode}）\n${feedback.trim()}`
    : cp.requirements;
  return { cp, nextRequirements, nextApproved, nextSnapshot };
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

/**
 * Create PRD approval and custom workflow node human-gate handlers.
 * @param {Object} state
 * @param {Function} statusFn
 */
export function createPrdApprovalHandlers(state, statusFn) {
  return {
    async approveNodeGate(projectId, runId, { nodeId, action, feedback = '' } = {}, subject = null) {
      const { run } = state.store.getRun(projectId, runId);
      if (run.status !== 'awaiting_human' || state.activeRuns.has(runId)) {
        throw Object.assign(new Error('当前绿地运行不处于自定义节点人工等待状态。'), { status: 409 });
      }
      let cp = await readJsonIfPresent(state.archivePaths(runId).gateCheckpoint);
      if (!cp) throw Object.assign(new Error('未找到该节点的检查点快照，无法恢复。'), { status: 409 });

      const targetNode = String(nodeId || cp.pendingHumanNodeId || run.pendingHumanNodeId || '');
      if (targetNode !== cp.pendingHumanNodeId || targetNode !== run.pendingHumanNodeId) {
        throw Object.assign(new Error('当前待审批节点已变化，请刷新后确认。'), { status: 409 });
      }
      const actor = resolvePrdActor(subject);
      const record = { actor, action, nodeId: targetNode, feedback: String(feedback).trim(), at: new Date().toISOString() };
      if (action === 'reject') {
        await state.persistRunState(projectId, runId, { status: 'stopped', phase: 'stopped', error: null }, (r, ts) => {
          r.pendingHumanNodeId = null;
          r.decisions = [...(r.decisions ?? []), record];
          appendEvent(r, { level: 'warn', stageId: targetNode, message: `人工驳回节点 ${targetNode}，已停止运行。`, time: ts });
        });
        return state.store.getRun(projectId, runId).run;
      }

      const decision = resolveGateDecision(cp, targetNode, action, actor, feedback);
      cp = decision.cp;
      const { nextRequirements, nextApproved, nextSnapshot } = decision;
      await state.persistRunState(projectId, runId, { status: 'running', phase: targetNode, error: null }, (r, ts) => {
        r.pendingHumanNodeId = null;
        r.nodeTraces = cp.priorNodeTraces;
        r.decisions = [...(r.decisions ?? []), record];
        r.controlMetrics = { ...r.controlMetrics, humanGates: (r.controlMetrics?.humanGates ?? 0) + 1 };
        if (['spec', 'planning'].includes(targetNode)) {
          const key = targetNode === 'spec' ? 'spec' : 'plan';
          const revision = key === 'spec' ? r.specRevision : r.planRevision;
          r.approvals = { ...r.approvals, [key]: action === 'approve' ? { ...record, revision } : null };
        }
        appendEvent(r, { level: 'info', stageId: targetNode, message: buildGateDecisionMessage(subject, action, targetNode), time: ts });
      });
      executeDeliveryTask(state, buildCheckpointResumeTask(projectId, runId, cp, {
        requirements: nextRequirements, approvedGates: nextApproved, greenfieldSnapshot: nextSnapshot,
      }));
      return state.store.getRun(projectId, runId).run;
    },

    async approvePrd(projectId, runId, input = {}, subject = null) {
      const { project, run } = state.store.getRun(projectId, runId);
      assertAwaitingPrdApproval(run, state.activeRuns.has(runId));
      const action = parsePrdApprovalAction(input);
      const data = await loadPrdCheckpointData(state, project, run);
      const ctx = { projectId, runId, actor: resolvePrdActor(subject), now: new Date().toISOString(), data };
      return action === 'revise'
        ? handlePrdRevise(state, ctx, input, statusFn)
        : handlePrdApprove(state, ctx, input, statusFn);
    },
  };
}
