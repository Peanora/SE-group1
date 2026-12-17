import { resumeReview } from '../review/continuation.mjs';
import { buildCheckpointResumeTask, resetRewoundRun, rewindCheckpoint, verifyExecution } from './checkpoint.mjs';
import { assertCheckpointWorkflowBinding } from './approval-guard.mjs';
import { readFile } from 'node:fs/promises';
import { getWebShellFiles, validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { isPlatformDeliveryFile } from './archive.mjs';
import { appendEvent } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';
import { launchAgenticRun } from './lifecycle.mjs';
import { recordRework } from '../workflow/test-rework.mjs';
import { recoverLegacyMeeting } from './legacy-meeting.mjs';
import { preserveStageHistory } from './stage-control.mjs';


async function recoverReviewInput(state, run, saved, target, feedback, rework, selection) {
  if (target !== 'review' || String(feedback).trim() || rework) return null;
  return resumeReview(state.archivePaths(run.id).dir, saved, run.modelSelection, selection);
}

async function readGateCheckpoint(state, runId, missingMessage) {
  const paths = state.archivePaths(runId);
  let cp = null;
  try { cp = JSON.parse(await readFile(paths.gateCheckpoint, 'utf8')); } catch { cp = null; }
  if (!cp) throw Object.assign(new Error(missingMessage), { status: 409 });
  return cp;
}

function validateIterationInput(input) {
  if (!input || typeof input !== 'object' || input.modelUsageConfirmed !== true) {
    throw Object.assign(new Error('基于当前版本继续修改需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
  }
  const feedback = typeof input.feedback === 'string' ? input.feedback.trim() : '';
  if (!feedback || feedback.length > 8000) {
    throw Object.assign(new Error('请填写 1 至 8000 字的具体修改或优化意见。'), { status: 400 });
  }
  return feedback;
}

function collectIterationSourceFiles(entries, shellPaths) {
  const isSourceFile = ([name]) => !isPlatformDeliveryFile(name) && !shellPaths.has(name);
  return validateWebDeliverySources(
    [...entries]
      .filter(isSourceFile)
      .map(([name, file]) => ({ path: name, content: file.content })),
  );
}

function readJsonEntry(entries, entryPath) {
  const raw = entries.get(entryPath)?.content;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function resolveParentDeliveryBaseline(entries, sourceRun) {
  const manifest = readJsonEntry(entries, 'delivery/manifest.json');
  const acceptance = readJsonEntry(entries, 'delivery/acceptance.json');
  const ad = sourceRun?.automaticDelivery ?? {};
  const parentRunId = firstNonEmptyString(
    manifest?.runId,
    ad.delivery?.manifest?.runId,
    sourceRun?.id,
  );
  const previousDeliveryCommit = firstNonEmptyString(
    manifest?.candidateCommit,
    acceptance?.candidateCommit,
    ad.releaseVerification?.candidateCommit,
    ad.delivery?.manifest?.candidateCommit,
    ad.delivery?.candidateCommit,
  );
  return { parentRunId, previousDeliveryCommit };
}

function resolveBaseRequirements(entries, project) {
  const rawSource = project.source?.content ?? project.source?.text ?? '';
  const baseRequirements = entries.get('delivery/requirements.md')?.content?.trim() || String(rawSource).trim();
  if (!baseRequirements) {
    throw Object.assign(new Error('项目缺少基础需求正文，无法发起增量迭代。'), { status: 400 });
  }
  return baseRequirements;
}


/**
 * Create incremental iteration, pause, checkpoint resume, and single-node retry handlers.
 * @param {Object} state
 */
function stageHistoryForRetry(state, run, saved, nextSnapshot) {
  if (!run.stagePolicy || nextSnapshot.stageState || !run.coordination) return null;
  return preserveStageHistory(state, run, saved);
}

export function createIterationAndCheckpointHandlers(state) {
  const starting = new Set();
  // The in-memory terminal status can be visible before its save completes.
  // Wait for that save only, then re-check eligibility under one launch slot.
  function reserveStart(handler) {
    return async (projectId, runId, ...args) => {
      if (starting.has(runId)) throw Object.assign(new Error('该运行正在恢复或返工。'), { status: 409 });
      starting.add(runId);
      try {
        const active = state.activeRuns.get?.(runId);
        if (active?.settling && active.projectId === projectId) await active.promise;
        return await handler(projectId, runId, ...args);
      } finally {
        starting.delete(runId);
      }
    };
  }
  return {
    requestPause(_projectId, runId) {
      state.pausedRuns.add(runId);
      state.activeRuns.get(runId)?.wakeStages?.();
      return true;
    },

    resumeFromCheckpoint: reserveStart(async (projectId, runId) => {
      const { run } = state.store.getRun(projectId, runId);
      if (state.activeRuns.has(runId) || state.verifyingRuns.has(runId)) {
        throw Object.assign(new Error('该运行当前仍在执行中。'), { status: 409 });
      }
      state.pausedRuns.delete(runId);
      const cp = await readGateCheckpoint(state, runId, '未找到可恢复的阶段检查点快照（greenfield-gate-checkpoint.json）。');
      if (cp.consumedAction === 'reject') {
        throw Object.assign(new Error('该审批节点已被驳回并终止，无法直接恢复执行。'), { status: 409 });
      }
      if (cp.pendingHumanNodeId || run.pendingHumanNodeId || run.status === 'awaiting_human' || run.status === 'awaiting_prd_approval') {
        throw Object.assign(new Error('请先处理当前审批。'), { status: 409 });
      }
      assertCheckpointWorkflowBinding(cp, run);
      verifyExecution(cp.greenfieldSnapshot?.execution);
      await state.persistRunState(projectId, runId, {
        status: 'running',
        phase: cp.lastStageId || run.currentNodeId || 'spec',
        error: null,
      }, (r, ts) => {
        r.status = 'running';
        appendEvent(r, { level: 'info', stageId: cp.lastStageId || 'spec', message: '已从保存的阶段检查点恢复执行。', time: ts });
      });
      executeDeliveryTask(state, { stageResumeAuthorized: true, ...buildCheckpointResumeTask(projectId, runId, cp, {
        requirements: cp.requirements,
        approvedGates: cp.approvedGates || [],
        greenfieldSnapshot: cp.greenfieldSnapshot || {},
      }) });
      return state.store.getRun(projectId, runId).run;
    }),

    retryStageNode: reserveStart(async (projectId, runId, { nodeId, feedback = '', rework, modelSelection } = {}) => {
      if (state.activeRuns.has(runId) || state.verifyingRuns.has(runId)) {
        throw Object.assign(new Error('当前运行正在执行中，请先暂停或等待结束再重试节点。'), { status: 409 });
      }
      const target = String(nodeId || '').trim();
      const { run } = state.store.getRun(projectId, runId);
      if (['running', 'awaiting_human', 'awaiting_prd_approval', 'completed'].includes(run.automaticDelivery?.status)) {
        throw Object.assign(new Error('请对暂停或失败的运行重试。待审步骤请直接提交修订意见，已交付版本请使用增量迭代。'), { status: 409 });
      }
      const saved = await readGateCheckpoint(state, runId, '该运行尚无阶段检查点快照，无法从指定节点重试。');
      assertCheckpointWorkflowBinding(saved, run);
      const cp = rewindCheckpoint(saved, target, feedback);
      const nextSnapshot = cp.greenfieldSnapshot;
      if (target === 'meeting' && !nextSnapshot.meetingDraft) {
        nextSnapshot.meetingDraft = await recoverLegacyMeeting(state.archivePaths(runId).dir, saved, run.modelSelection, feedback);
      }
      nextSnapshot.reviewPrefix = await recoverReviewInput(state, run, saved, target, feedback, rework, modelSelection);
      // Capture the pre-rewind trace. Keep an ambiguous origin unknown.
      const interrupted = Object.values(run.nodeTraces ?? {}).filter(n =>
        ['failed', 'paused', 'stopped', 'running'].includes(n.status));
      const retryFrom = interrupted.length === 1 ? interrupted[0].nodeId : null;
      const history = await stageHistoryForRetry(state, run, saved, nextSnapshot);
      await state.persistRunState(projectId, runId, {
        status: 'running', phase: target, error: null, delivery: null, releaseVerification: null,
        attempts: nextSnapshot.attempts ?? [],
      }, (r, ts) => {
        recordRework(r, rework);
        if (modelSelection) r.modelSelection = modelSelection;
        resetRewoundRun(r, cp, target);
        if (r.stagePolicy && !nextSnapshot.stageState && r.coordination) {
          r.stageHistory ??= [];
          r.stageHistory.push(history);
          delete r.coordination;
          r.stageCommands = [];
        }
        r.controlMetrics = { ...r.controlMetrics, retries: (r.controlMetrics?.retries ?? 0) + 1 };
        appendEvent(r, { stageId: target, retryFrom, message: '从所选节点继续执行，已清除下游结论。', time: ts });
      });
      state.pausedRuns.delete(runId);
      executeDeliveryTask(state, buildCheckpointResumeTask(projectId, runId, cp, {
        requirements: cp.requirements,
        approvedGates: (cp.approvedGates || []).filter(id => id !== target),
        greenfieldSnapshot: nextSnapshot,
      }));
      return state.store.getRun(projectId, runId).run;
    }),

    async iterate(projectId, sourceRunId, input = {}, _subject = null) {
      const feedback = validateIterationInput(input);
      const { project, run: sourceRun } = state.store.getRun(projectId, sourceRunId);
      const { entries } = await state.readVerifiedArchive(sourceRun);
      const shell = await getWebShellFiles();
      const shellPaths = new Set(shell.map(file => file.path));
      const initialFiles = collectIterationSourceFiles(entries, shellPaths);
      const baseRequirements = resolveBaseRequirements(entries, project);
      const { parentRunId, previousDeliveryCommit } = resolveParentDeliveryBaseline(entries, sourceRun);
      const workflowTemplate = normalizeWorkflowTemplate(input.workflowTemplate ?? sourceRun.workflowTemplate);
      return launchAgenticRun(state, {
        projectId, requirements: baseRequirements, workflowTemplate,
        expectedSourceRevision: sourceRun.sourceRevision,
        expectedSourceGeneration: sourceRun.sourceGeneration,
        initialFiles, iterationFeedback: feedback,
        modelSelection: input.modelSelection ?? sourceRun.modelSelection,
        parentRunId, previousDeliveryCommit,
      });
    },
  };
}
