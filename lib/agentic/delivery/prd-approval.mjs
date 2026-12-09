import { readFile } from 'node:fs/promises';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { MAX_PRD_REVISIONS, appendEvent } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';

async function loadPrdCheckpointData(state, project, run) {
  const ad = run.automaticDelivery;
  const paths = state.archivePaths(run.id);
  let checkpoint = null;
  try { checkpoint = JSON.parse(await readFile(paths.prdCheckpoint, 'utf8')); } catch { checkpoint = null; }

  const rawSource = project.source?.content ?? project.source?.text ?? '';
  const requirements = typeof checkpoint?.requirements === 'string' && checkpoint.requirements.trim()
    ? checkpoint.requirements
    : String(rawSource).trim();
  if (!requirements) {
    throw Object.assign(new Error('缺少原始需求基线，无法继续执行。'), { status: 409 });
  }

  const prevApproval = ad.prdApproval ?? run.prdApproval ?? {};
  const currentRound = Math.max(1, Number(prevApproval.round ?? checkpoint?.meetingResult?.round ?? ad.meeting?.round ?? 1));
  const currentPrdHash = prevApproval.prdHash ?? checkpoint?.meetingResult?.prdHash ?? ad.meeting?.prdHash ?? null;
  const meetingResult = checkpoint?.meetingResult?.prd
    ? checkpoint.meetingResult
    : {
      round: currentRound,
      prd: ad.meeting?.prd ?? null,
      prdHash: currentPrdHash,
      seatOutputs: [],
      minutesMarkdown: (run.artifacts || []).find(a => a.name === 'meeting-minutes.md')?.content ?? '',
      prdMarkdown: (run.artifacts || []).find(a => a.name === 'prd.md')?.content ?? '',
    };
  if (!meetingResult.prd) {
    throw Object.assign(new Error('未找到当前轮次的 PRD 基线快照，无法继续。'), { status: 409 });
  }

  return {
    requirements,
    workflowTemplate: normalizeWorkflowTemplate(checkpoint?.workflowTemplate ?? ad.workflowTemplate ?? run.workflowTemplate),
    currentRound,
    revisionCount: Math.max(0, Number(prevApproval.revisionCount ?? (currentRound - 1))),
    currentPrdHash,
    history: Array.isArray(prevApproval.history) ? [...prevApproval.history] : [],
    meetingResult,
    priorReceipts: Array.isArray(checkpoint?.priorReceipts) ? checkpoint.priorReceipts : [],
    priorDurationMs: Number.isFinite(checkpoint?.priorDurationMs) ? checkpoint.priorDurationMs : (ad.durationMs ?? 0),
    priorNodeTraces: checkpoint?.priorNodeTraces ?? run.nodeTraces ?? null,
    priorArtifacts: Array.isArray(checkpoint?.priorArtifacts) && checkpoint.priorArtifacts.length
      ? checkpoint.priorArtifacts
      : (run.artifacts ?? []),
    initialFiles: Array.isArray(checkpoint?.initialFiles) ? checkpoint.initialFiles : [],
    iterationFeedback: checkpoint?.iterationFeedback ?? ad.iterationFeedback ?? null,
    parentRunId: checkpoint?.parentRunId ?? ad.parentRunId ?? null,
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
    requirePrdApproval: true, initialFiles: data.initialFiles, iterationFeedback: data.iterationFeedback,
    parentRunId: data.parentRunId,
    resumeFrom: {
      mode: 'revise_meeting', round: nextRound, revisionFeedback: feedback, previousPrd: data.meetingResult.prd,
      priorReceipts: data.priorReceipts, priorDurationMs: data.priorDurationMs,
      priorNodeTraces: data.priorNodeTraces, priorArtifacts: data.priorArtifacts,
    },
  });
  const updated = state.store.getRun(projectId, runId);
  return { run: updated.run, automaticDelivery: await statusFn(updated.project, updated.run) };
}

async function handlePrdApprove(state, ctx, input, statusFn) {
  const { projectId, runId, actor, now, data } = ctx;
  const expectedPrdHash = typeof input?.expectedPrdHash === 'string' && input.expectedPrdHash.trim()
    ? input.expectedPrdHash.trim()
    : null;
  if (expectedPrdHash && data.currentPrdHash && expectedPrdHash !== data.currentPrdHash) {
    throw Object.assign(new Error('PRD 基线版本已变化，请刷新页面核对最新 PRD 后再批准。'), { status: 409 });
  }
  const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 1000) : '';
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
    requirePrdApproval: true, initialFiles: data.initialFiles, iterationFeedback: data.iterationFeedback,
    parentRunId: data.parentRunId,
    resumeFrom: {
      mode: 'approve_prd', meetingResult: data.meetingResult, approval: approvalRecord,
      priorReceipts: data.priorReceipts, priorDurationMs: data.priorDurationMs,
      priorNodeTraces: data.priorNodeTraces, priorArtifacts: data.priorArtifacts,
    },
  });
  const updated = state.store.getRun(projectId, runId);
  return { run: updated.run, automaticDelivery: await statusFn(updated.project, updated.run) };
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
      const paths = state.archivePaths(runId);
      let cp = null;
      try { cp = JSON.parse(await readFile(paths.gateCheckpoint, 'utf8')); } catch { cp = null; }
      if (!cp) throw Object.assign(new Error('未找到该节点的检查点快照，无法恢复。'), { status: 409 });

      const targetNode = String(nodeId || cp.pendingHumanNodeId || run.pendingHumanNodeId || '');
      if (action === 'reject') {
        await state.persistRunState(projectId, runId, { status: 'stopped', phase: 'stopped', error: null }, (r, ts) => {
          r.pendingHumanNodeId = null;
          appendEvent(r, { level: 'warn', stageId: targetNode, message: `人工驳回节点 ${targetNode}，已停止运行。`, time: ts });
        });
        return state.store.getRun(projectId, runId).run;
      }

      const nextApproved = action === 'approve'
        ? [...new Set([...(cp.approvedGates || []), targetNode])]
        : (cp.approvedGates || []).filter(id => id !== targetNode);
      const nextSnapshot = structuredClone(cp.greenfieldSnapshot || {});
      if (action === 'revise') {
        if (targetNode === 'spec') { nextSnapshot.specResult = null; nextSnapshot.taskPlan = null; nextSnapshot.designReview = null; }
        else if (targetNode === 'planning') { nextSnapshot.taskPlan = null; nextSnapshot.designReview = null; }
        else if (targetNode === 'design_review') { nextSnapshot.designReview = null; }
      }
      const nextRequirements = action === 'revise' && feedback.trim()
        ? `${cp.requirements}\n\n## 人工审阅修订意见（节点 ${targetNode}）\n${feedback.trim()}`
        : cp.requirements;

      await state.persistRunState(projectId, runId, { status: 'running', phase: targetNode, error: null }, (r, ts) => {
        r.pendingHumanNodeId = null;
        appendEvent(r, {
          level: 'info', stageId: targetNode,
          message: action === 'approve'
            ? `${subject?.displayName || '负责人'} 批准节点 ${targetNode}，继续执行后续阶段。`
            : `${subject?.displayName || '负责人'} 提交修订意见，重新执行节点 ${targetNode}。`,
          time: ts,
        });
      });
      executeDeliveryTask(state, {
        projectId, runId, requirements: nextRequirements, workflowTemplate: cp.workflowTemplate,
        workflowGraph: cp.workflowGraph, approvedGates: nextApproved, requirePrdApproval: false,
        initialFiles: cp.initialFiles || [], iterationFeedback: cp.iterationFeedback || null,
        parentRunId: cp.parentRunId || null,
        resumeFrom: {
          mode: 'resume_greenfield_gate', greenfieldSnapshot: nextSnapshot,
          priorReceipts: cp.priorReceipts || [], priorDurationMs: cp.priorDurationMs || 0,
          priorNodeTraces: cp.priorNodeTraces || null, priorArtifacts: cp.priorArtifacts || [],
        },
      });
      return state.store.getRun(projectId, runId).run;
    },

    async approvePrd(projectId, runId, input = {}, subject = null) {
      const { project, run } = state.store.getRun(projectId, runId);
      const ad = run.automaticDelivery;
      if (!ad || ad.engine !== 'agentic' || ad.status !== 'awaiting_prd_approval' || state.activeRuns.has(runId)) {
        throw Object.assign(new Error('当前运行不处于等待人工确认 PRD 的状态，无法执行审批或修订。'), { status: 409 });
      }
      const action = typeof input?.action === 'string' ? input.action.trim() : '';
      if (action !== 'approve' && action !== 'revise') {
        throw Object.assign(new Error('action 必须为 approve（批准）或 revise（提交修订意见）。'), { status: 400 });
      }
      const data = await loadPrdCheckpointData(state, project, run);
      const ctx = {
        projectId,
        runId,
        actor: subject?.displayName || subject?.name || subject?.id || 'Product Owner',
        now: new Date().toISOString(),
        data,
      };
      return action === 'revise'
        ? handlePrdRevise(state, ctx, input, statusFn)
        : handlePrdApprove(state, ctx, input, statusFn);
    },
  };
}
