import { mkdir, writeFile } from 'node:fs/promises';
import { updateStageStatus } from '../planning.mjs';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { MAX_PRD_REVISIONS, appendEvent, jsonPretty } from './service-state.mjs';
import { handleProgressEvent } from './progress-tracker.mjs';
import { offloadSnapshotReports, persistCheckpointArtifacts } from './checkpoint-artifacts.mjs';
import { deliveryRoutingSnapshot } from '../complexity-router.mjs';
import { writeAtomicFile } from '../coder/task-ledger.mjs';

async function writeGateCheckpointFile(paths, taskCtx, extra) {
  const priorArtifacts = await persistCheckpointArtifacts(paths.dir, extra.priorArtifacts);
  return writeAtomicFile(
    paths.gateCheckpoint,
    jsonPretty({
      version: 1,
      projectId: taskCtx.projectId,
      runId: taskCtx.runId,
      requirements: taskCtx.requirements,
      workflowTemplate: taskCtx.workflowTemplate,
      workflowGraph: taskCtx.workflowGraph,
      approvedGates: taskCtx.approvedGates,
      initialFiles: taskCtx.initialFiles,
      iterationFeedback: taskCtx.iterationFeedback,
      parentRunId: taskCtx.parentRunId,
      regressionBaseline: taskCtx.regressionBaseline ?? null,
      previousDeliveryCommit: taskCtx.previousDeliveryCommit,
      ...extra,
      priorArtifacts,
    }),
  );
}

async function buildPrdCheckpointPayload(taskCtx, result, meetingRound, paths) {
  const payload = {
    version: 1,
    savedAt: new Date().toISOString(),
    requirements: taskCtx.requirements,
    workflowTemplate: taskCtx.workflowTemplate,
    initialFiles: taskCtx.initialFiles,
    iterationFeedback: taskCtx.iterationFeedback,
    parentRunId: taskCtx.parentRunId,
    previousDeliveryCommit: taskCtx.previousDeliveryCommit,
    meetingResult: {
      round: meetingRound,
      prd: result.meeting?.prd ?? null,
      prdHash: result.meeting?.prdHash ?? null,
      seatOutputs: result.meeting?.seats ?? [],
      minutesMarkdown: result.meeting?.minutesMarkdown ?? '',
      prdMarkdown: result.meeting?.prdMarkdown ?? '',
    },
    priorReceipts: result.receipts ?? [],
    priorDurationMs: result.durationMs ?? 0,
    priorNodeTraces: result.nodeTraces ?? null,
    priorArtifacts: result.artifacts ?? [],
  };
  const { meetingResult } = offloadSnapshotReports({ meetingResult: payload.meetingResult }, payload.priorArtifacts);
  return { ...payload, meetingResult, priorArtifacts: await persistCheckpointArtifacts(paths.dir, payload.priorArtifacts) };
}

function applyPrdPauseMutation(run, result, meetingRound, ts) {
  if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
  if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
  const prev = run.automaticDelivery?.prdApproval ?? {};
  const nextApproval = {
    required: true, status: 'pending', round: meetingRound,
    revisionCount: Math.max(0, Number(prev.revisionCount ?? (meetingRound - 1))),
    maxRevisions: MAX_PRD_REVISIONS, prdHash: result.meeting?.prdHash ?? null,
    approvedAt: null, approvedBy: null, note: null,
    history: Array.isArray(prev.history) ? prev.history : [],
  };
  run.automaticDelivery.prdApproval = nextApproval;
  run.prdApproval = nextApproval;
  appendEvent(run, {
    level: 'info',
    stageId: 'spec',
    message: `第 ${meetingRound} 轮需求会议收敛 PRD（SHA-256 ${String(result.meeting?.prdHash || '').slice(0, 12)}），暂停等待人工确认。`,
    time: ts,
  });
}

async function settlePrdPause(state, taskCtx, paths, result) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  const meetingRound = result.meeting?.round ?? 1;
  const checkpoint = await buildPrdCheckpointPayload(taskCtx, result, meetingRound, paths);
  await writeFile(paths.prdCheckpoint, jsonPretty(checkpoint), 'utf8');
  state.activeRuns.delete(runId);
  await state.persistRunState(projectId, runId, {
    ...deliveryRoutingSnapshot(result),
    status: 'awaiting_prd_approval',
    workflowTemplate,
    requirePrdApproval: true,
    phase: 'awaiting_prd_approval',
    progress: { phase: 'awaiting_prd_approval', workflowTemplate, message: `第 ${meetingRound} 轮多角色需求会议已收敛 PRD 基线，等待人工确认或提出修订意见。` },
    meeting: result.meeting ? { round: meetingRound, prd: result.meeting.prd, prdHash: result.meeting.prdHash } : null,
    usage: result.usage,
    durationMs: result.durationMs,
    error: null,
  }, (run, ts) => applyPrdPauseMutation(run, result, meetingRound, ts));
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, 'meeting', {
    ...deliveryRoutingSnapshot(result), status: 'awaiting_prd_approval', message: 'PRD 待人工确认',
  });
}

function buildResultCheckpointFields(result, extra) {
  return {
    ...extra,
    greenfieldSnapshot: result.greenfieldSnapshot,
    priorReceipts: result.receipts ?? [],
    priorDurationMs: result.durationMs ?? 0,
    priorNodeTraces: result.nodeTraces ?? null,
    priorArtifacts: result.artifacts ?? [],
  };
}

function applyHumanGateMutation(run, result, ts) {
  run.pendingHumanNodeId = result.pendingHumanNodeId;
  if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
  if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
  if (result.spec) run.spec = result.spec;
  if (result.taskPlan?.tasks) {
    run.tasks = result.taskPlan.tasks;
    run.schedule = result.schedule ?? result.taskPlan.schedule ?? null;
  }
  if (result.designReview) run.designReview = result.designReview;
  appendEvent(run, {
    level: 'info',
    stageId: result.pendingHumanNodeId,
    message: `自定义人工门禁：节点 ${result.pendingHumanNodeId} 已完成，等待人工拍板继续或修订。`,
    time: ts,
  });
}

async function settleResumableRun(state, taskCtx, paths, result) {
  const { projectId, runId } = taskCtx;
  const { status } = result;
  const blocked = status === 'blocked';
  const nodeId = result.currentNodeId || result.phase || null;
  const message = blocked
    ? result.routing === 'rework_blocked'
      ? `逐项修复受阻（${result.blockedState?.reason}），已保存通过验证的提交与修复进度，可从检查点继续。`
      : '独立验收脚本生成受阻，已保存候选及通过校验的测试，可从检查点继续。'
    : '已在阶段检查点安全暂停，可随时恢复执行。';
  state.pausedRuns.delete(runId);
  await writeGateCheckpointFile(paths, taskCtx, buildResultCheckpointFields(result, {
    lastStageId: nodeId,
    pendingHumanNodeId: null,
  }));
  await state.persistRunState(projectId, runId, {
    ...deliveryRoutingSnapshot(result),
    status, phase: result.phase || status, usage: result.usage, durationMs: result.durationMs, error: result.error ?? null,
    ...(blocked && { routing: result.routing, resumable: true, blockedState: result.blockedState, attempts: result.attempts }),
  }, (run, ts) => {
    run.status = status;
    run.currentNodeId = nodeId;
    if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
    if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
    appendEvent(run, { level: 'warn', stageId: nodeId || 'spec', message, time: ts });
  });
  state.activeRuns.delete(runId);
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, nodeId, {
    ...deliveryRoutingSnapshot(result), status, message,
    ...(blocked && { routing: result.routing, resumable: true }),
  });
}

async function settleHumanGateRun(state, taskCtx, paths, result) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  await writeGateCheckpointFile(paths, taskCtx, buildResultCheckpointFields(result, {
    pendingHumanNodeId: result.pendingHumanNodeId,
  }));
  state.activeRuns.delete(runId);
  await state.persistRunState(projectId, runId, {
    ...deliveryRoutingSnapshot(result),
    status: 'awaiting_human', workflowTemplate, phase: 'awaiting_human', usage: result.usage, durationMs: result.durationMs, error: null,
  }, (run, ts) => applyHumanGateMutation(run, result, ts));
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, result.pendingHumanNodeId, {
    ...deliveryRoutingSnapshot(result),
    status: 'awaiting_human', pendingNodeId: result.pendingHumanNodeId, message: `节点 ${result.pendingHumanNodeId} 等待人工审批确认`,
  });
}

async function settlePausedOrHumanGate(state, taskCtx, paths, result, finalStatus) {
  if (result.status === 'paused' || finalStatus === 'blocked') {
    await settleResumableRun(state, taskCtx, paths, result);
    return true;
  }
  if (result.status === 'awaiting_human' && result.pendingHumanNodeId) {
    await settleHumanGateRun(state, taskCtx, paths, result);
    return true;
  }
  return false;
}

function applyTerminalSpecAndPlan(run, result) {
  if (result.spec) {
    run.spec = result.spec;
    if (result.specHash) run.specRevision = result.specHash;
  }
  if (result.taskPlan?.tasks) {
    run.tasks = result.taskPlan.tasks;
    run.schedule = result.schedule ?? result.taskPlan.schedule ?? null;
    run.planRevision = result.taskPlan.planRevision;
    run.engineeringPlan = result.taskPlan.architecture;
  }
  if (result.planReview) run.review = result.planReview;
  if (result.designReview) run.designReview = result.designReview;
}

function applyTerminalReportsAndTraces(run, result) {
  if (result.releaseGate) run.releaseGate = result.releaseGate;
  if (result.rtm) run.rtm = result.rtm;
  if (result.integrationReport) run.integrationReport = result.integrationReport;
  if (result.psp) run.psp = result.psp;
  if (result.taskStatuses && Object.keys(result.taskStatuses).length) run.taskStatuses = result.taskStatuses;
  if (Array.isArray(result.layerCommits) && result.layerCommits.length) run.layerCommits = result.layerCommits;
  if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
  if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
}

function applyTerminalStageOutcome(run, finalStatus, result, ts) {
  if (finalStatus === 'completed') {
    const stageNodes = { spec: 'spec', architecture: 'planning', tasks: 'planning', review: 'review', export: 'release' };
    for (const [stage, nodeId] of Object.entries(stageNodes)) {
      const skipped = result.nodeTraces?.[nodeId]?.status === 'skipped';
      updateStageStatus(run.stages, stage, skipped ? 'skipped' : 'succeeded', ts);
    }
    appendEvent(run, { level: 'success', stageId: 'export', message: `交付完成并已封存 ZIP（共 ${result.usage?.calls ?? 0} 次模型调用，耗时 ${((result.durationMs ?? 0) / 1000).toFixed(1)} 秒）。`, time: ts });
    return;
  }
  const failedStage = result.phase === 'spec' ? 'spec' : result.phase === 'planning' ? 'tasks' : 'export';
  updateStageStatus(run.stages, failedStage, 'failed', ts, result.error);
  appendEvent(run, { level: 'error', stageId: failedStage, message: finalStatus === 'stopped' ? '用户已停止自动交付。' : (result.error || '自动交付未通过。'), time: ts });
}

async function settleTerminalResult(state, taskCtx, finalStatus, result) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  state.activeRuns.delete(runId);
  await state.persistRunState(projectId, runId, {
    ...deliveryRoutingSnapshot(result),
    status: finalStatus, workflowTemplate, phase: result.phase, spec: result.spec, attempts: result.attempts,
    usage: result.usage, delivery: result.delivery, releaseVerification: result.releaseVerification,
    durationMs: result.durationMs, error: result.error,
  }, (run, ts) => {
    applyTerminalSpecAndPlan(run, result);
    applyTerminalReportsAndTraces(run, result);
    applyTerminalStageOutcome(run, finalStatus, result, ts);
  });
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, null, {
    ...taskCtx.routing, ...deliveryRoutingSnapshot(result), status: finalStatus, phase: result.phase,
  });
}

async function persistStageSnapshot(state, taskCtx, paths, stageId, snap) {
  const { projectId, runId } = taskCtx;
  const routing = deliveryRoutingSnapshot(snap);
  taskCtx.routing = routing;
  await state.applyRunMutation(projectId, runId, run => {
    Object.assign(run, routing);
    Object.assign(run.automaticDelivery, routing);
  });
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.NODE_STATUS, stageId, { status: 'running', phase: stageId, ...routing });
  await writeGateCheckpointFile(paths, taskCtx, { ...snap, lastStageId: stageId, pendingHumanNodeId: null });
}

/**
 * Spawn background execution of a delivery run and persist progress/settlement.
 * @param {Object} state
 * @param {Object} taskParams
 */
export function executeDeliveryTask(state, taskParams) {
  const baselineKey = taskParams.parentRunId ? `${taskParams.projectId}:${taskParams.parentRunId}` : null;
  const stashedBaseline = baselineKey ? (state.pendingIterationBaselines?.get(baselineKey) ?? null) : null;
  if (baselineKey && stashedBaseline) state.pendingIterationBaselines.delete(baselineKey);
  const taskCtx = {
    workflowGraph: null,
    approvedGates: [],
    requirePrdApproval: false,
    initialFiles: [],
    iterationFeedback: null,
    parentRunId: null,
    regressionBaseline: stashedBaseline,
    previousDeliveryCommit: null,
    resumeFrom: null,
    ...taskParams,
  };
  const { projectId, runId, workflowTemplate } = taskCtx;
  taskCtx.routing = deliveryRoutingSnapshot(state.store.getRun(projectId, runId).run);
  const assessment = taskCtx.routing.complexityAssessment;
  const ac = new AbortController();
  const paths = state.archivePaths(runId);

  const task = (async () => {
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, 'intake', {
      status: 'running', workflowTemplate, ...taskCtx.routing,
    });
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await mkdir(state.scratchWorkDir, { recursive: true, mode: 0o700 });
    const result = await state.runDelivery({
      projectId, runId,
      requirements: taskCtx.requirements,
      workflowTemplate,
      complexityTrack: assessment?.requestedTrack,
      projectProfile: assessment?.requestedProfile,
      executionMode: assessment?.executionMode,
      workflowGraph: taskCtx.workflowGraph,
      approvedGates: taskCtx.approvedGates,
      requirePrdApproval: taskCtx.requirePrdApproval,
      resumeFrom: taskCtx.resumeFrom,
      initialFiles: taskCtx.initialFiles,
      iterationFeedback: taskCtx.iterationFeedback,
      parentRunId: taskCtx.parentRunId,
      regressionBaseline: taskCtx.regressionBaseline,
      previousDeliveryCommit: taskCtx.previousDeliveryCommit,
      llmForRole: state.resolveLlm,
      rootDir: state.scratchWorkDir,
      acceptancePersistenceDir: paths.dir,
      executable: state.executable,
      useSandbox: state.useSandbox,
      startRuntime: state.startRuntime,
      launchBrowser: state.launchBrowser,
      runTests: state.runTests,
      runBrowser: state.runBrowser,
      verifyArchive: state.verifyArchive,
      coldStartCheck: state.coldStartCheck,
      budget: state.budget,
      signal: ac.signal,
      isPauseRequested: () => state.pausedRuns.has(runId),
      onStageSnapshot: (stageId, snap) => persistStageSnapshot(state, taskCtx, paths, stageId, snap),
      onCheckpoint: cp => {
        const saved = state.store.recordCheckpoint?.(runId, cp);
        state.emitSse(projectId, runId, SSE_EVENT_TYPES.CHECKPOINT_CREATED, cp.nodeId, {
          checkpointId: saved?.id, gitTag: cp.gitTag, gitCommitSha: cp.gitCommitSha,
        });
      },
      onProgress: progress => handleProgressEvent(state, taskCtx, progress),
    });

    if (result.zipBytes && result.delivery?.sha256 && (result.status === 'completed' || result.phase === 'verifying_archive')) {
      await writeFile(paths.zip, result.zipBytes);
    }
    const storable = { ...result };
    delete storable.zipBytes;
    await writeFile(paths.report, jsonPretty(storable), 'utf8');

    const finalStatus = ac.signal.aborted && !['completed', 'awaiting_prd_approval'].includes(result.status) ? 'stopped' : result.status;
    if (finalStatus === 'awaiting_prd_approval') {
      await settlePrdPause(state, taskCtx, paths, result);
      return;
    }
    if (await settlePausedOrHumanGate(state, taskCtx, paths, result, finalStatus)) return;
    await settleTerminalResult(state, taskCtx, finalStatus, result);
  })().catch(async cause => {
    await state.persistRunState(projectId, runId, {
      status: 'failed', phase: 'error', error: cause?.message ?? 'Agentic delivery crashed.',
    }, (run, ts) => {
      updateStageStatus(run.stages, 'export', 'failed', ts, cause?.message);
      appendEvent(run, { level: 'error', stageId: 'export', message: cause?.message ?? 'Agentic delivery crashed.', time: ts });
    });
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, null, {
      ...taskCtx.routing, status: 'failed', phase: 'error',
    });
  }).finally(() => {
    state.activeRuns.delete(runId);
    state.persistQueues.delete(runId);
    state.inFlightTasks.delete(task);
  });

  state.inFlightTasks.add(task);
  state.activeRuns.set(runId, { controller: ac, promise: task, projectId });
}
