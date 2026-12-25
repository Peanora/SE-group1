import { summarizeWindows } from '../working-set.mjs';
import { recordUsage, recoverUsage, recordStageInvocation } from './usage-journal.mjs';
import { archivePrompt } from './prompt-archive.mjs';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { updateStageStatus } from '../planning.mjs';
import { buildDeliverySummary, stripSummaryMarkdown } from '../reports.mjs';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { computeWorkflowGraphHash, createGateChallenge } from './approval-guard.mjs';
import { MAX_PRD_REVISIONS, appendEvent, jsonPretty } from './service-state.mjs';
import { handleProgressEvent } from './progress-tracker.mjs';
import { stageControlBridge } from './stage-control.mjs';

async function writeGateCheckpointFile(paths, taskCtx, extra) {
  const tmp = paths.gateCheckpoint + '.tmp';
  await writeFile(
    tmp,
    jsonPretty({
      version: 2,
      requirePrdApproval: taskCtx.requirePrdApproval,
      savedAt: new Date().toISOString(),
      projectId: taskCtx.projectId,
      runId: taskCtx.runId,
      requirements: taskCtx.requirements,
      workflowTemplate: taskCtx.workflowTemplate,
      ...(taskCtx.preparationMode ? { preparationMode: taskCtx.preparationMode } : {}),
      workflowGraph: taskCtx.workflowGraph,
      workflowGraphHash: taskCtx.workflowGraphHash ?? computeWorkflowGraphHash(taskCtx.workflowGraph),
      workflowVersionId: taskCtx.workflowVersionId ?? null,
      workflowVersionTag: taskCtx.workflowVersionTag ?? null,
      approvedGates: taskCtx.approvedGates,
      gateApprovals: taskCtx.gateApprovals ?? [],
      initialFiles: taskCtx.initialFiles,
      iterationFeedback: taskCtx.iterationFeedback,
      parentRunId: taskCtx.parentRunId,
      previousDeliveryCommit: taskCtx.previousDeliveryCommit,
      ...extra,
    }),
    { encoding: 'utf8', mode: 0o600, flush: true },
  );
  await rename(tmp, paths.gateCheckpoint);
}

function buildWorkflowBinding(taskCtx) {
  return {
    workflowGraph: taskCtx.workflowGraph,
    workflowGraphHash: taskCtx.workflowGraphHash ?? computeWorkflowGraphHash(taskCtx.workflowGraph),
    workflowVersionId: taskCtx.workflowVersionId ?? null,
    workflowVersionTag: taskCtx.workflowVersionTag ?? null,
    approvedGates: taskCtx.approvedGates,
    gateApprovals: taskCtx.gateApprovals ?? [],
  };
}

function buildPrdMeetingSnapshot(meeting, meetingRound) {
  return {
    ...meeting,
    round: meetingRound,
    prd: meeting?.prd ?? null,
    prdHash: meeting?.prdHash ?? null,
    seatOutputs: meeting?.seats ?? [],
    minutesMarkdown: meeting?.minutesMarkdown ?? '',
    prdMarkdown: meeting?.prdMarkdown ?? '',
  };
}

function buildPrdCheckpointPayload(taskCtx, result, meetingRound, prdChallengeId) {
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    projectId: taskCtx.projectId,
    runId: taskCtx.runId,
    prdChallengeId,
    consumed: false,
    requirements: taskCtx.requirements,
    workflowTemplate: taskCtx.workflowTemplate,
    ...(taskCtx.preparationMode ? { preparationMode: taskCtx.preparationMode } : {}),
    ...buildWorkflowBinding(taskCtx),
    initialFiles: taskCtx.initialFiles,
    ...(taskCtx.stageSeed ? { stageSeed: taskCtx.stageSeed } : {}),
    iterationFeedback: taskCtx.iterationFeedback,
    parentRunId: taskCtx.parentRunId,
    previousDeliveryCommit: taskCtx.previousDeliveryCommit,
    meetingResult: buildPrdMeetingSnapshot(result.meeting, meetingRound),
    priorReceipts: result.receipts ?? [],
    priorDurationMs: result.durationMs ?? 0,
    priorNodeTraces: result.nodeTraces ?? null,
    priorArtifacts: result.artifacts ?? [],
  };
}

function applyPrdPauseMutation(run, result, meetingRound, ts, prdChallengeId, taskCtx) {
  if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
  if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
  const prev = run.automaticDelivery?.prdApproval ?? {};
  const nextApproval = {
    required: true, status: 'pending', round: meetingRound,
    challengeId: prdChallengeId,
    workflowGraphHash: taskCtx.workflowGraphHash ?? computeWorkflowGraphHash(taskCtx.workflowGraph),
    workflowVersionId: taskCtx.workflowVersionId ?? run.workflowVersionId ?? null,
    revisionCount: Math.max(0, Number(prev.revisionCount ?? (meetingRound - 1))),
    maxRevisions: MAX_PRD_REVISIONS, prdHash: result.meeting?.prdHash ?? null,
    approvedAt: null, approvedBy: null, note: null,
    history: Array.isArray(prev.history) ? prev.history : [],
  };
  applyDecisions(run, result);
  run.automaticDelivery.prdApproval = nextApproval;
  run.prdApproval = nextApproval;
  appendEvent(run, {
    level: 'info',
    stageId: 'spec',
    message: `第 ${meetingRound} 轮需求基线（SHA-256 ${String(result.meeting?.prdHash || '').slice(0, 12)}），暂停等待人工确认。`,
    time: ts,
  });
}

async function settlePrdPause(state, taskCtx, paths, result) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  const meetingRound = result.meeting?.round ?? 1;
  const prdChallengeId = randomUUID();
  const tmp = paths.prdCheckpoint + '.tmp';
  await writeFile(tmp, jsonPretty(buildPrdCheckpointPayload(taskCtx, result, meetingRound, prdChallengeId)), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, paths.prdCheckpoint);
  state.activeRuns.delete(runId);
  await state.persistRunState(projectId, runId, {
    status: 'awaiting_prd_approval',
    workflowTemplate,
    requirePrdApproval: true,
    phase: 'awaiting_prd_approval',
    progress: { phase: 'awaiting_prd_approval', workflowTemplate, message: `第 ${meetingRound} 轮需求基线已生成，等待人工确认或提出修订意见。` },
    meeting: result.meeting ?? null,
    usage: result.usage,
    durationMs: result.durationMs,
    error: null,
  }, (run, ts) => applyPrdPauseMutation(run, result, meetingRound, ts, prdChallengeId, taskCtx));
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, 'meeting', {
    status: 'awaiting_prd_approval',
    round: meetingRound,
    message: `第 ${meetingRound} 轮 PRD 已收敛，等待人工确认。`,
  });
}

function buildResultCheckpointFields(result, extra) {
  return {
    ...extra,
    ...(result.approvedGates ? { approvedGates: result.approvedGates } : {}),
    ...(Array.isArray(result.gateApprovals) ? { gateApprovals: result.gateApprovals } : {}),
    greenfieldSnapshot: result.greenfieldSnapshot,
    priorReceipts: result.receipts ?? [],
    priorDurationMs: result.durationMs ?? 0,
    priorNodeTraces: result.nodeTraces ?? null,
    priorArtifacts: result.artifacts ?? [],
  };
}

function applyHumanGateMutation(run, result, ts, challenge) {
  run.pendingHumanNodeId = result.pendingHumanNodeId;
  run.pendingGateChallenge = challenge;
  run.currentNodeId = result.pendingHumanNodeId;
  run.automaticDelivery.attempts = result.attempts;
  run.automaticDelivery.meeting = result.meeting ?? null;
  applyTerminalReportsAndTraces(run, result);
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
    message: `「${run.nodeTraces?.[result.pendingHumanNodeId]?.title || result.pendingHumanNodeId}」正在等待人工审批。`,
    time: ts,
  });
}

async function settlePausedRun(state, taskCtx, paths, result) {
  const { projectId, runId } = taskCtx;
  state.pausedRuns.delete(runId);
  await writeGateCheckpointFile(paths, taskCtx, buildResultCheckpointFields(result, {
    lastStageId: result.currentNodeId || result.phase || null,
    pendingHumanNodeId: null,
    gateChallengeId: null,
    consumed: false,
  }));
  state.activeRuns.delete(runId);
  await state.persistRunState(projectId, runId, {
    status: 'paused', phase: result.phase || 'paused', usage: result.usage, durationMs: result.durationMs, error: null,
  }, (run, ts) => {
    run.status = 'paused';
    run.pauseRequested = false;
    run.pendingGateChallenge = null;
    run.currentNodeId = result.currentNodeId || result.phase || null;
    if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
    if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
    appendEvent(run, { level: 'warn', stageId: run.currentNodeId || 'spec', message: '已在安全检查点暂停并保存断点，可随时恢复继续。', time: ts });
  });
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, result.currentNodeId || null, { status: 'paused', message: '已在阶段检查点安全暂停，可随时恢复执行。' });
}

async function settleHumanGateRun(state, taskCtx, paths, result) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  const challenge = createGateChallenge(result.pendingHumanNodeId, {
    workflowGraph: taskCtx.workflowGraph,
    workflowGraphHash: taskCtx.workflowGraphHash,
    workflowVersionId: taskCtx.workflowVersionId,
    workflowVersionTag: taskCtx.workflowVersionTag,
    attemptNumber: Math.max(1, result.attempts?.length || 1),
  });
  await writeGateCheckpointFile(paths, taskCtx, buildResultCheckpointFields(result, {
    pendingHumanNodeId: result.pendingHumanNodeId,
    gateChallengeId: challenge.challengeId,
    consumed: false,
  }));
  state.activeRuns.delete(runId);
  await state.persistRunState(projectId, runId, {
    status: 'awaiting_human', workflowTemplate, phase: 'awaiting_human', usage: result.usage, durationMs: result.durationMs, error: null,
  }, (run, ts) => applyHumanGateMutation(run, result, ts, challenge));
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, result.pendingHumanNodeId, {
    status: 'awaiting_human', pendingNodeId: result.pendingHumanNodeId, message: `节点 ${result.pendingHumanNodeId} 等待人工审批确认`,
  });
}

async function settlePausedOrHumanGate(state, taskCtx, paths, result) {
  if (result.status === 'paused') {
    await settlePausedRun(state, taskCtx, paths, result);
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

function applyDecisions(run, result) {
  const ad = run.automaticDelivery;
  if (result.strategy) ad.strategy = result.strategy;
  const windows = summarizeWindows(result.receipts);
  if (windows) ad.windows = windows;
  if (result.recoveries?.length) ad.recoveries = result.recoveries;
}

function applyTerminalReportsAndTraces(run, result) {
  applyDecisions(run, result);
  if (result.rtm) run.rtm = result.rtm;
  if (result.integrationReport) run.integrationReport = result.integrationReport;
  if (result.psp) run.psp = result.psp;
  if (result.deliverySummary) run.deliverySummary = result.deliverySummary;
  if (result.releaseReceipt) run.releaseReceipt = result.releaseReceipt;
  if (result.contextTelemetry) run.contextTelemetry = result.contextTelemetry;
  if (result.taskStatuses && Object.keys(result.taskStatuses).length) run.taskStatuses = result.taskStatuses;
  if (result.parallelIntegration) run.parallelIntegration = result.parallelIntegration;
  if (Array.isArray(result.layerCommits) && result.layerCommits.length) run.layerCommits = result.layerCommits;
  if (result.nodeTraces) run.nodeTraces = result.nodeTraces;
  if (Array.isArray(result.artifacts) && result.artifacts.length) run.artifacts = result.artifacts;
}

function applyTerminalStageOutcome(run, finalStatus, result, ts) {
  if (finalStatus === 'completed') {
    for (const stage of ['spec', 'architecture', 'tasks', 'review', 'export']) updateStageStatus(run.stages, stage, 'succeeded', ts);
    appendEvent(run, { level: 'success', stageId: 'export', message: `交付完成并已封存 ZIP（共 ${result.usage?.calls ?? 0} 次模型调用，耗时 ${((result.durationMs ?? 0) / 1000).toFixed(1)} 秒）。`, time: ts });
    return;
  }
  const failedStage = result.phase === 'spec' ? 'spec' : result.phase === 'planning' ? 'tasks' : 'export';
  updateStageStatus(run.stages, failedStage, 'failed', ts, result.error);
  appendEvent(run, { level: 'error', stageId: failedStage, message: finalStatus === 'stopped' ? '用户已停止自动交付。' : (result.error || '自动交付未通过。'), time: ts });
}

function crashReportInputs(run) {
  return {
    rtm: run.rtm ?? null,
    integrationReport: run.integrationReport ?? null,
    designReview: run.designReview ?? null,
    contextTelemetry: run.contextTelemetry ?? run.automaticDelivery?.contextTelemetry ?? null,
  };
}

function buildCrashSummary(run, cause) {
  const delivery = run.automaticDelivery;
  return stripSummaryMarkdown(buildDeliverySummary({
    ...crashReportInputs(run),
    status: 'failed',
    phase: 'error',
    error: cause?.message ?? 'Agentic delivery crashed.',
    errorCode: cause?.code ?? null,
    executionMode: run.executionMode || 'greenfield',
    spec: run.spec ?? null,
    nodeTraces: run.nodeTraces ?? null,
    attempts: delivery?.attempts ?? [],
    artifacts: run.artifacts ?? [],
    usage: delivery?.usage ?? null,
    durationMs: delivery?.durationMs ?? 0,
  }));
}

async function settleTerminalResult(state, taskCtx, finalStatus, result) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  // The store mutates the in-memory run before its asynchronous save completes.
  const active = state.activeRuns.get(runId);
  if (active) active.settling = true;
  await state.persistRunState(projectId, runId, {
    status: finalStatus, workflowTemplate, meeting: result.meeting ?? null, phase: result.phase, spec: result.spec, attempts: result.attempts,
    usage: result.usage, delivery: result.delivery, releaseVerification: result.releaseVerification,
    durationMs: result.durationMs, error: result.error,
  }, (run, ts) => {
    applyTerminalSpecAndPlan(run, result);
    applyTerminalReportsAndTraces(run, result);
    applyTerminalStageOutcome(run, finalStatus, result, ts);
  });
  if (result.factLedger?.facts && typeof state.store?.replaceRunFacts === 'function') {
    state.store.replaceRunFacts(projectId, runId, result.factLedger.facts);
  }
  state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, finalStatus === 'completed' ? 'release' : (result.phase || null), {
    status: finalStatus,
    phase: result.phase ?? finalStatus,
    message: finalStatus === 'completed' ? '交付验证已通过，可下载源码。' : (result.error || '自动交付已结束。'),
  });
}

function stageRuntimeOptions(taskCtx, stagePolicy, stages, paths) {
  return {
    stagePolicy, stageControl: stagePolicy ? { ...stages.hooks, seed: taskCtx.stageSeed ?? taskCtx.resumeFrom?.greenfieldSnapshot?.stageSeed } : null,
    stageIntent: stagePolicy ? entry => recordStageInvocation(paths.dir, entry) : null,
  };
}

function resolveAdaptiveMode(link, taskCtx, stagePolicy, nativeSelected) {
  if (link?.adaptive === true || taskCtx.adaptive === true || stagePolicy?.adaptiveIntake === true) return true;
  return taskCtx.adaptive !== false && stagePolicy?.adaptiveIntake !== false && nativeSelected && Boolean(stagePolicy);
}

function resolveRunPreparationMode(taskCtx, run, adaptive) {
  const explicit = taskCtx.preparationMode ?? run?.preparationMode ?? null;
  if (explicit) return explicit;
  if (taskCtx.workflowVersionId || taskCtx.workflowGraph) return 'legacy';
  if (adaptive) return 'efficient';
  return undefined;
}

function runConfiguration(state, task) {
  const run = state.store?.getRun(task.projectId, task.runId).run;
  return {
    run,
    link: run?.assistantLink,
    stagePolicy: run?.stagePolicy ?? null,
    appProfile: run?.appProfile ?? task.appProfile ?? null,
    nativeSelected: run?.modelSelection?.executor === 'native',
  };
}

/**
 * Spawn background execution of a delivery run and persist progress/settlement.
 * @param {Object} state
 * @param {Object} taskParams
 */
export function executeDeliveryTask(state, taskParams) {
  const taskCtx = {
    workflowGraph: null,
    workflowGraphHash: computeWorkflowGraphHash(taskParams.workflowGraph),
    workflowVersionId: null,
    workflowVersionTag: null,
    approvedGates: [],
    gateApprovals: [],
    requirePrdApproval: false,
    initialFiles: [],
    iterationFeedback: null,
    parentRunId: null,
    previousDeliveryCommit: null,
    resumeFrom: null,
    ...taskParams,
  };
  if (!taskCtx.workflowGraphHash && taskCtx.workflowGraph) {
    taskCtx.workflowGraphHash = computeWorkflowGraphHash(taskCtx.workflowGraph);
  }
  const { projectId, runId, workflowTemplate } = taskCtx;
  const ac = new AbortController();
  const paths = state.archivePaths(runId);
  const stages = stageControlBridge(state, taskCtx);

  const task = (async () => {
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, 'intake', { status: 'running', workflowTemplate });
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await mkdir(state.scratchWorkDir, { recursive: true, mode: 0o700 });
    const { run, link, stagePolicy, appProfile, nativeSelected } = runConfiguration(state, taskCtx);
    const adaptive = resolveAdaptiveMode(link, taskCtx, stagePolicy, nativeSelected);
    const preparationMode = resolveRunPreparationMode(taskCtx, run, adaptive);
    const result = await state.runDelivery({
      adaptive,
      ...(preparationMode ? { preparationMode } : {}),
      approach: link?.approach,
      ...stageRuntimeOptions(taskCtx, stagePolicy, stages, paths),
      projectId, runId,
      appProfile,
      memoryStore: state.memoryStore ?? null,
      saveReceipt: (index, receipt) => recordUsage(paths.dir, index, receipt),
      savePrompt: (node, record) => archivePrompt(paths.dir, node, record),
      saveLog: (nodeId, entry) => {
        try {
          appendFileSync(paths.nodeLogs, `${JSON.stringify({ nodeId, ...entry })}\n`, { encoding: 'utf8', mode: 0o600 });
        } catch {
          // Best-effort log mirroring; never interrupt delivery on mirror I/O errors.
        }
      },
      requirements: taskCtx.requirements,
      workflowTemplate,
      workflowGraph: taskCtx.workflowGraph,
      workflowGraphHash: taskCtx.workflowGraphHash,
      workflowVersionId: taskCtx.workflowVersionId,
      workflowVersionTag: taskCtx.workflowVersionTag,
      approvedGates: taskCtx.approvedGates,
      gateApprovals: taskCtx.gateApprovals,
      requirePrdApproval: taskCtx.requirePrdApproval,
      maxParallelDevs: taskCtx.maxParallelDevs ?? null,
      resumeFrom: recoverUsage(paths.dir, taskCtx.resumeFrom),
      initialFiles: taskCtx.initialFiles,
      iterationFeedback: taskCtx.iterationFeedback,
      parentRunId: taskCtx.parentRunId,
      previousDeliveryCommit: taskCtx.previousDeliveryCommit,
      llmForRole: (role, _tier, scope) => state.resolveLlm(role, state.store.getRun(projectId, runId).run, scope),
      rootDir: state.scratchWorkDir,
      reviewDataDir: path.join(path.dirname(paths.dir), '_review-store'),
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
      onStageSnapshot: (stageId, snap) => writeGateCheckpointFile(paths, taskCtx, {
        lastStageId: stageId,
        approvedGates: snap.approvedGates ?? taskCtx.approvedGates,
        gateApprovals: snap.gateApprovals ?? taskCtx.gateApprovals,
        pendingHumanNodeId: null,
        gateChallengeId: null,
        consumed: false,
        greenfieldSnapshot: snap.greenfieldSnapshot,
        priorReceipts: snap.priorReceipts ?? [],
        priorDurationMs: snap.priorDurationMs ?? 0,
        priorNodeTraces: snap.priorNodeTraces ?? null,
        priorArtifacts: snap.priorArtifacts ?? [],
      }),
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
    if (await settlePausedOrHumanGate(state, taskCtx, paths, result)) return;
    await settleTerminalResult(state, taskCtx, finalStatus, result);
  })().catch(async cause => {
    try {
      const active = state.activeRuns.get(runId);
      if (active?.controller === ac) active.settling = true;
      await state.persistRunState(projectId, runId, {
        status: 'failed', phase: 'error', error: cause?.message ?? 'Agentic delivery crashed.',
      }, (run, ts) => {
        run.deliverySummary = buildCrashSummary(run, cause);
        updateStageStatus(run.stages, 'export', 'failed', ts, cause?.message);
        appendEvent(run, { level: 'error', stageId: 'export', message: cause?.message ?? 'Agentic delivery crashed.', time: ts });
      });
      state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, 'export', {
        status: 'failed',
        phase: 'error',
        message: cause?.message ?? 'Agentic delivery crashed.',
      });
    } catch (persistErr) {
      console.error('[agentic-delivery] failed to persist crash state:', persistErr?.message || persistErr);
    }
  }).finally(() => {
    if (state.activeRuns.get(runId)?.controller === ac) state.activeRuns.delete(runId);
    state.inFlightTasks.delete(task);
  });

  state.inFlightTasks.add(task);
  state.activeRuns.set(runId, { controller: ac, promise: task, projectId, wakeStages: stages.wake });
}
