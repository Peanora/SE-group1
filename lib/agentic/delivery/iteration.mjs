import { readFile } from 'node:fs/promises';
import { getWebShellFiles, validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { GENERATED_DELIVERY_DOC_PATHS } from './archive.mjs';
import { appendEvent } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';
import { launchAgenticRun } from './lifecycle.mjs';

function clearSnapshotFromNode(snapshot, target) {
  const next = structuredClone(snapshot || {});
  if (target === 'meeting') {
    next.meetingResult = null;
    next.specResult = null;
    next.taskPlan = null;
    next.designReview = null;
  } else if (target === 'spec') {
    next.specResult = null;
    next.taskPlan = null;
    next.designReview = null;
  } else if (target === 'planning') {
    next.taskPlan = null;
    next.designReview = null;
  } else if (target === 'design_review') {
    next.designReview = null;
  }
  return next;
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
  const isSourceFile = ([name]) => (
    !name.startsWith('delivery/')
    && !GENERATED_DELIVERY_DOC_PATHS.has(name)
    && !shellPaths.has(name)
  );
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

function buildCheckpointResumeTask(projectId, runId, cp, { requirements, approvedGates, greenfieldSnapshot }) {
  return {
    projectId,
    runId,
    requirements,
    workflowTemplate: cp.workflowTemplate,
    workflowGraph: cp.workflowGraph,
    approvedGates,
    requirePrdApproval: false,
    initialFiles: cp.initialFiles || [],
    iterationFeedback: cp.iterationFeedback || null,
    parentRunId: cp.parentRunId || null,
    previousDeliveryCommit: cp.previousDeliveryCommit || null,
    resumeFrom: {
      mode: 'resume_greenfield_gate',
      greenfieldSnapshot,
      priorReceipts: cp.priorReceipts || [],
      priorDurationMs: cp.priorDurationMs || 0,
      priorNodeTraces: cp.priorNodeTraces || null,
      priorArtifacts: cp.priorArtifacts || [],
    },
  };
}

/**
 * Create incremental iteration, pause, checkpoint resume, and single-node retry handlers.
 * @param {Object} state
 */
export function createIterationAndCheckpointHandlers(state) {
  return {
    requestPause(_projectId, runId) {
      state.pausedRuns.add(runId);
      return true;
    },

    async resumeFromCheckpoint(projectId, runId) {
      const { run } = state.store.getRun(projectId, runId);
      if (state.activeRuns.has(runId)) {
        throw Object.assign(new Error('该运行当前仍在执行中。'), { status: 409 });
      }
      state.pausedRuns.delete(runId);
      const cp = await readGateCheckpoint(state, runId, '未找到可恢复的阶段检查点快照（greenfield-gate-checkpoint.json）。');
      await state.persistRunState(projectId, runId, {
        status: 'running',
        phase: cp.lastStageId || run.currentNodeId || 'spec',
        error: null,
      }, (r, ts) => {
        r.status = 'running';
        appendEvent(r, { level: 'info', stageId: cp.lastStageId || 'spec', message: '已从保存的阶段检查点恢复执行。', time: ts });
      });
      executeDeliveryTask(state, buildCheckpointResumeTask(projectId, runId, cp, {
        requirements: cp.requirements,
        approvedGates: cp.approvedGates || [],
        greenfieldSnapshot: cp.greenfieldSnapshot || {},
      }));
      return state.store.getRun(projectId, runId).run;
    },

    async retryStageNode(projectId, runId, { nodeId, feedback = '' } = {}) {
      if (state.activeRuns.has(runId)) {
        throw Object.assign(new Error('当前运行正在执行中，请先暂停或等待结束再重试节点。'), { status: 409 });
      }
      const target = String(nodeId || '').trim();
      const cp = await readGateCheckpoint(state, runId, '该运行尚无阶段检查点快照，无法从指定节点重试。');
      const nextSnapshot = clearSnapshotFromNode(cp.greenfieldSnapshot, target);
      const trimmedFeedback = String(feedback || '').trim();
      const nextRequirements = trimmedFeedback
        ? `${cp.requirements}\n\n## 单节点重试补充说明（${target}）\n${trimmedFeedback}`
        : cp.requirements;
      state.pausedRuns.delete(runId);
      executeDeliveryTask(state, buildCheckpointResumeTask(projectId, runId, cp, {
        requirements: nextRequirements,
        approvedGates: (cp.approvedGates || []).filter(id => id !== target),
        greenfieldSnapshot: nextSnapshot,
      }));
      return state.store.getRun(projectId, runId).run;
    },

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
        parentRunId, previousDeliveryCommit,
      });
    },
  };
}
