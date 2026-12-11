import { restoreCheckpointArtifacts } from './checkpoint-artifacts.mjs';
import { readFile } from 'node:fs/promises';
import { getWebShellFiles, validateWebDeliverySources } from '../../runtime/web-delivery.mjs';
import { normalizeWorkflowTemplate } from '../planning.mjs';
import { GENERATED_DELIVERY_DOC_PATHS } from './archive.mjs';
import { appendEvent } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';
import { launchAgenticRun } from './lifecycle.mjs';
import { invalidateDesignBaseline } from '../design-review.mjs';

const SNAPSHOT_STAGE_ORDER = Object.freeze([
  'meeting',
  'spec',
  'planning',
  'design_review',
  'change_impact',
  'coding',
  'acceptance',
  'release',
]);

const SNAPSHOT_STAGE_ALIAS = new Map([
  ['api_test', 'acceptance'],
  ['e2e_test', 'acceptance'],
  ['review', 'acceptance'],
]);

const STAGE_SNAPSHOT_KEYS = Object.freeze({
  meeting: ['meetingResult'],
  spec: ['specResult'],
  planning: ['taskPlan', 'planSchedule', 'scheduleMarkdown', 'architectureMarkdown', 'tasksMarkdown', 'planReview'],
  design_review: ['designReview', 'designBaseline', 'testCases', 'riskRegister'],
  change_impact: ['changeImpact'],
  coding: ['codingSnapshot', 'staticAudit', 'regressionCheck', 'attempts', 'coverageBaseline'],
  acceptance: ['acceptanceSnapshot', 'acceptanceBlockedState', 'persistedFragments', 'fragmentStore', 'reworkPlan'],
  release: [],
});

const EXECUTION_RETRY_TARGETS = new Set(['coding', 'acceptance', 'release']);
const CLEARED_BLOCKED_STATUS = { resumable: false, routing: null, blockedState: null };

function discardReviewPlan(snapshot, startIdx) {
  if (startIdx <= SNAPSHOT_STAGE_ORDER.indexOf('acceptance') && snapshot.reworkPlan) {
    snapshot.bugTracker = snapshot.reworkPlan.originBugTracker ?? [];
  }
}

export function clearSnapshotFromNode(snapshot, target, { fullCleanReset = false } = {}) {
  const next = structuredClone(snapshot || {});
  const canonical = SNAPSHOT_STAGE_ALIAS.get(target) ?? target;
  const startIdx = SNAPSHOT_STAGE_ORDER.indexOf(canonical);
  if (startIdx < 0) return next;
  discardReviewPlan(next, startIdx);
  if (startIdx < SNAPSHOT_STAGE_ORDER.indexOf('coding') || (canonical === 'coding' && (fullCleanReset || !next.codingRecoveryState))) {
    next.codingRecoveryState = null;
    next.taskLedger = null;
  }
  for (let i = startIdx; i < SNAPSHOT_STAGE_ORDER.length; i += 1) {
    const stageId = SNAPSHOT_STAGE_ORDER[i];
    if (stageId === 'design_review') recordRetriedDesignBaseline(next, canonical);
    for (const key of STAGE_SNAPSHOT_KEYS[stageId] || []) {
      next[key] = key === 'attempts' ? [] : null;
    }
  }
  return next;
}

function recordRetriedDesignBaseline(snapshot, target) {
  const reason = target === 'design_review' ? 'design_review_retried' : 'upstream_stage_retried';
  const record = invalidateDesignBaseline(snapshot.designReview, reason);
  if (record) snapshot.invalidatedDesignReviews = [...(snapshot.invalidatedDesignReviews ?? []), record];
}

export function extractRegressionBaseline(entries, initialFiles = []) {
  const unitTests = (initialFiles || [])
    .filter(file => /^tests\/.+\.test\.mjs$/u.test(file.path))
    .map(file => ({ path: file.path, content: file.content }));
  const httpTestCode = entries?.get?.('delivery/acceptance/http.test.mjs')?.content ?? null;
  const browserTestCode = entries?.get?.('delivery/acceptance/browser.test.mjs')?.content ?? null;
  const hasAny = unitTests.length > 0 || Boolean(httpTestCode) || Boolean(browserTestCode);
  return {
    status: hasAny ? 'locked' : 'not_provided',
    unitTests,
    httpTestCode,
    browserTestCode,
  };
}

async function readGateCheckpoint(state, runId, missingMessage) {
  const paths = state.archivePaths(runId);
  let cp = null;
  try { cp = JSON.parse(await readFile(paths.gateCheckpoint, 'utf8')); } catch { cp = null; }
  if (!cp) throw Object.assign(new Error(missingMessage), { status: 409 });
  return restoreCheckpointArtifacts(paths.dir, cp);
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

function collectIterationSourceFiles(entries, shellPaths, profile) {
  const isSourceFile = ([name]) => (
    !name.startsWith('delivery/')
    && !GENERATED_DELIVERY_DOC_PATHS.has(name)
    && !shellPaths.has(name)
  );
  return validateWebDeliverySources(
    [...entries]
      .filter(isSourceFile)
      .map(([name, file]) => ({ path: name, content: file.content })),
    { profile },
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

function buildResumeFromPayload(cp, greenfieldSnapshot, retryTarget, retryFeedback) {
  const retryFields = retryTarget !== null || retryFeedback !== null
    ? { retryTarget: retryTarget || null, retryFeedback: retryFeedback || null }
    : {};
  return {
    mode: 'resume_greenfield_gate',
    greenfieldSnapshot,
    ...retryFields,
    priorReceipts: cp.priorReceipts || [],
    priorDurationMs: cp.priorDurationMs || 0,
    ...retryDesignReviewEvidence(cp, greenfieldSnapshot),
  };
}

function retryDesignReviewEvidence(cp, snapshot) {
  const priorNodeTraces = cp.priorNodeTraces || null;
  const priorArtifacts = cp.priorArtifacts || [];
  if (!cp.greenfieldSnapshot?.designReview || snapshot.designReview) return { priorNodeTraces, priorArtifacts };
  const trace = priorNodeTraces?.design_review;
  return {
    priorNodeTraces: trace ? {
      ...priorNodeTraces,
      design_review: { ...trace, status: 'pending', artifacts: [], handoffToNext: null },
    } : priorNodeTraces,
    priorArtifacts: priorArtifacts.filter(artifact => artifact.nodeId !== 'design_review'),
  };
}

function buildCheckpointResumeTask(
  projectId,
  runId,
  cp,
  { requirements, approvedGates, greenfieldSnapshot, retryTarget = null, retryFeedback = null },
) {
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
    regressionBaseline: cp.regressionBaseline ?? null,
    resumeFrom: buildResumeFromPayload(cp, greenfieldSnapshot, retryTarget, retryFeedback),
  };
}

function buildRetryExecutionParams(projectId, runId, cp, { target, canonicalTarget, trimmedFeedback }) {
  const nextSnapshot = clearSnapshotFromNode(cp.greenfieldSnapshot, canonicalTarget);
  const isExecutionTarget = EXECUTION_RETRY_TARGETS.has(canonicalTarget);
  const nextRequirements = !isExecutionTarget && trimmedFeedback
    ? `${cp.requirements}\n\n## 单节点重试补充说明（${target}）\n${trimmedFeedback}`
    : cp.requirements;
  return buildCheckpointResumeTask(projectId, runId, cp, {
    requirements: nextRequirements,
    approvedGates: (cp.approvedGates || []).filter(id => id !== target && id !== canonicalTarget),
    greenfieldSnapshot: nextSnapshot,
    retryTarget: canonicalTarget || null,
    retryFeedback: trimmedFeedback || null,
  });
}

/**
 * Create incremental iteration, pause, checkpoint resume, and single-node retry handlers.
 * @param {Object} state
 */
export function createIterationAndCheckpointHandlers(state) {
  const resumingRuns = new Set();
  return {
    requestPause(_projectId, runId) {
      state.pausedRuns.add(runId);
      return true;
    },

    async resumeFromCheckpoint(projectId, runId) {
      const { run } = state.store.getRun(projectId, runId);
      if (state.activeRuns.has(runId) || resumingRuns.has(runId)) {
        throw Object.assign(new Error('该运行当前仍在执行中。'), { status: 409 });
      }
      resumingRuns.add(runId);
      try {
        const cp = await readGateCheckpoint(state, runId, '未找到可恢复的阶段检查点快照（greenfield-gate-checkpoint.json）。');
        state.pausedRuns.delete(runId);
        await state.persistRunState(projectId, runId, {
          status: 'running',
          phase: cp.lastStageId || run.currentNodeId || 'spec',
          error: null,
          ...((cp.greenfieldSnapshot?.acceptanceBlockedState || cp.greenfieldSnapshot?.reworkPlan) && CLEARED_BLOCKED_STATUS),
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
      } finally {
        resumingRuns.delete(runId);
      }
    },

    async retryStageNode(projectId, runId, { nodeId, feedback = '' } = {}) {
      if (state.activeRuns.has(runId) || resumingRuns.has(runId)) {
        throw Object.assign(new Error('当前运行正在执行中，请先暂停或等待结束再重试节点。'), { status: 409 });
      }
      const target = String(nodeId || '').trim();
      const canonicalTarget = SNAPSHOT_STAGE_ALIAS.get(target) ?? target;
      const cp = await readGateCheckpoint(state, runId, '该运行尚无阶段检查点快照，无法从指定节点重试。');
      const trimmedFeedback = String(feedback || '').trim();
      state.pausedRuns.delete(runId);
      await state.persistRunState(projectId, runId, {
        status: 'running',
        phase: canonicalTarget || 'spec',
        error: null,
        ...((cp.greenfieldSnapshot?.acceptanceBlockedState || cp.greenfieldSnapshot?.reworkPlan) && CLEARED_BLOCKED_STATUS),
      }, (r, ts) => {
        r.status = 'running';
        appendEvent(r, {
          level: 'info',
          stageId: canonicalTarget || 'spec',
          message: `已从检查点触发单节点重试：${target || canonicalTarget}（保留上游阶段快照）。`,
          time: ts,
        });
      });
      executeDeliveryTask(state, buildRetryExecutionParams(projectId, runId, cp, { target, canonicalTarget, trimmedFeedback }));
      return state.store.getRun(projectId, runId).run;
    },

    async iterate(projectId, sourceRunId, input = {}, _subject = null) {
      const feedback = validateIterationInput(input);
      const { project, run: sourceRun } = state.store.getRun(projectId, sourceRunId);
      const { entries } = await state.readVerifiedArchive(sourceRun);
      const shell = await getWebShellFiles();
      const shellPaths = new Set(shell.map(file => file.path));
      const parentProfile = sourceRun.complexityAssessment?.profileId;
      const initialFiles = collectIterationSourceFiles(entries, shellPaths, parentProfile);
      const regressionBaseline = extractRegressionBaseline(entries, initialFiles);
      const baseRequirements = resolveBaseRequirements(entries, project);
      const { parentRunId, previousDeliveryCommit } = resolveParentDeliveryBaseline(entries, sourceRun);
      const workflowTemplate = normalizeWorkflowTemplate(input.workflowTemplate ?? sourceRun.workflowTemplate);
      state.pendingIterationBaselines ??= new Map();
      state.pendingIterationBaselines.set(`${projectId}:${sourceRun.id}`, regressionBaseline);
      return launchAgenticRun(state, {
        projectId, requirements: baseRequirements, workflowTemplate,
        complexityTrack: input.complexityTrack,
        projectProfile: input.projectProfile ?? (parentProfile === 'medium-modular' ? parentProfile : undefined),
        expectedSourceRevision: sourceRun.sourceRevision,
        expectedSourceGeneration: sourceRun.sourceGeneration,
        initialFiles, iterationFeedback: feedback,
        parentRunId, previousDeliveryCommit,
      });
    },
  };
}
