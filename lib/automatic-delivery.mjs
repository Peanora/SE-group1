import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './documents.mjs';
import { browserScenarioChecks } from './browser-scenario-contract.mjs';
import { describeExecutionSubject } from './team-access.mjs';
import { repeatedCounterSteps } from '../public/verification-draft.js';
import { missingObservableBrowserRequirements } from './verification-browser-coverage.mjs';
import { automaticUsage } from './automatic-usage.mjs';
import { currentMeeting, canRecheckStageChecklist, getStageChecklistRepair, hasUncertainMeetingRequests } from './specification-meeting.mjs';
import { hasUnresolvedMeetingRequests } from './specification-meeting-recovery.mjs';
import { CLARIFICATION_LIMIT, hasUserClarification, usesExplicitScope } from './requirement-scope.mjs';
import { SPECIFICATION_MEETING_MAX_CALLS } from './specification-meeting-model.mjs';
import { SPECIFICATION_REPAIR_MAX_ATTEMPTS } from './orchestrator.mjs';
import { DEPENDENCY_SCOPE_COVERAGE_ERROR, hasDependencyExecutionDefinition, isVerificationRepairInterruption, mayRepairVerificationFailure } from './verification-planning-service.mjs';
import { guardVerificationRework } from './verification-failure-routing.mjs';
import { inspectPlannedTaskGraph } from './planned-task-executor.mjs';
import { approvedParentCardDeletion } from './planned-browser-delete-contract.mjs';
import { contentRevision } from './planning-review.mjs';
import { projectAutomaticDeliveryRecovery } from './automatic-delivery-recovery.mjs';

export const AUTOMATIC_BUDGET = Object.freeze({ specificationMaxCalls: 4,
  specificationReviewMaxCalls: SPECIFICATION_MEETING_MAX_CALLS, specificationRepairMaxAttempts: SPECIFICATION_REPAIR_MAX_ATTEMPTS,
  engineeringMaxCalls: 5 });
const ACTIVE = new Set(['queued', 'running', 'needs_clarification', 'stop_requested']);
const APPROVAL = '依据启动时授权自动核对并确认当前版本。';
const INCOMPLETE_SOURCE = new Set(['no_requirements_or_questions', 'too_many_requirements']);
const REPAIRABLE_RESPONSE = new Set(['invalid_model_response', 'abnormal_finish']);
const UNSETTLED = new Set(['generating', 'cancel_requested']);
const CHECKING = new Set(['self_check', 'testing', 'review']);
const ENGINEERING = new Set(['architecture', 'tasks']);
const MAX_REVIEW_WAIT_ATTEMPTS = 2;
const SPECIFICATION_REQUESTS_UNRESOLVED = '规格评审或返工请求的回执待核对，已停止自动重发。';
const SPECIFICATION_CHECKLIST_UNCHANGED = '阶段清单定义未通过评审，请查看阶段门禁和问题分流。规格条款无需为此修订。';
const REPLACE_INTERRUPTED_VERIFICATION = 'replace_interrupted';
const COMPILE_SAVED_VERIFICATION = 'compile';
const REPAIR_FROZEN_CHECKLIST = 'repair_frozen_checklist';
const frozenChecklistErrors = new Set(['http_state_dependency_missing', 'http_dom_proof_mismatch', 'browser_item_text_mismatch', 'browser_item_locator_ambiguous', 'browser_item_membership_ambiguous']);
const verificationContinuationModes = ['plan', COMPILE_SAVED_VERIFICATION, REPLACE_INTERRUPTED_VERIFICATION, REPAIR_FROZEN_CHECKLIST];
const FROZEN_DEVELOPMENT_LIMITS = ['timeoutMs', 'maxCalls', 'maxReviewCalls', 'taskLimit', 'attemptModelCalls', 'maxIntegrationReworks'];
const DELIVERY_MESSAGE = '当前版本通过独立测试和代码审查，可下载源码。';
const SEALING_MESSAGE = '当前候选已通过验收，正在生成并核对源码交付包。';
const SEALING_FAILURE = '源码封包未通过。已保留同版本验收结果，可从交付阶段重试。';
const PLANNING_CHECKPOINT_BUSY = '项目仍有规划操作在途，请等待阶段边界后应用。';

const UUID = /^[0-9a-f-]{36}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const HASH = /^[0-9a-f]{64}$/u;
const verificationServiceErrors = {
  not_configured: '测试模型尚未配置，请检查 Agent 角色设置。',
  http_error: '模型服务返回了 HTTP 错误，请核对服务配置和可用性。',
  transport_error: '模型连接失败，请核对网络及模型服务。',
  model_timeout: '等待模型响应超时，请核对模型服务状态。',
  receipt_failed: '无法完整保存模型回执，请检查本机服务与存储。',
  credential_response: '模型响应含有不允许的凭据字段，请核对模型配置和清单输入。',
  invalid_model_response: '测试模型返回的清单未通过格式或结构校验。',
  invalid_proposal: '测试模型返回的清单未通过结构或覆盖校验。',
  abnormal_finish: '模型未完整提交清单。',
  [DEPENDENCY_SCOPE_COVERAGE_ERROR]: '联合清单缺少逐任务必须的直接验收断言，请核对当前计划和验收证据。',
};

function browserScopeObstacleKey(row) {
  const issue = row.compilationFailure;
  if (row.generationStage !== 'browser' || issue?.kind !== 'task_scope'
    || !issue.missing?.length || !issue.missing.every(gap => gap.modality === 'browser')) return null;
  const sortedIssues = values => [...new Set(values.map(value => JSON.stringify(value)))].sort();
  const missing = sortedIssues(issue.missing.map(({ taskId, requirementId, modality }) => [taskId, requirementId, modality]));
  // Generated step identifiers change across proposals. The task and the unmet precondition identify the defect.
  const blocked = sortedIssues((issue.blockedPrefixes ?? []).map(({ taskId, requirementId, requirementIds,
    ownerTaskId, method, path, resultTestId, sourceStepId, sourceSession, consumerSession }) => [taskId, requirementId,
    sortedIssues(requirementIds ?? []), ownerTaskId, method, path, resultTestId, Boolean(sourceStepId), sourceSession, consumerSession]));
  return JSON.stringify(['browser', row.nextGenerationStage ?? 'browser', row.errorCode, issue.kind, missing, blocked]);
}

export function createAutomaticDelivery({ store, orchestrator, verification, planned, recovery, repairHttpDependencies, reviseFailedChecklist, sealArchive, archiveRecovery, retryArchive,
  getSettingsRevision, getSettingsFingerprint, restoreSubject, preflight, checkProject, intervalMs = 300 }) {
  const jobs = new Map();
  const available = [verification?.propose, verification?.approve, planned?.start].every(method => typeof method === 'function');
  const authorizations = path.join(store.directory, 'automatic-delivery');
  let closing = false;

  function readiness() {
    if (!available || closing) return { ready: false, reason: '当前工作台未开放自动交付。' };
    try { preflight(); return { ready: true }; }
    catch (error) { return { ready: false, reason: error.message }; }
  }

  function assertDispatch(run, { settlingMeeting = false, recoveringDevelopment = false } = {}) {
    if (!run.automaticDelivery || !ACTIVE.has(run.automaticDelivery.status)
      && !(recoveringDevelopment && run.automaticDelivery.status === 'failed')) return;
    if (run.automaticDelivery.status === 'stop_requested' && !settlingMeeting) throw new HttpError(409, '自动推进已请求停止，未派发新的操作。');
    const job = jobs.get(run.projectId);
    if ((closing && !settlingMeeting) || !job?.subject) throw new HttpError(409, '自动运行已中断，未派发新的模型请求。');
    describeExecutionSubject(job.subject);
    if (getSettingsRevision() !== run.automaticDelivery.settingsRevision
      || getSettingsFingerprint(run.automaticDelivery.authorizationId) !== job.settingsFingerprint) {
      throw new HttpError(409, 'Agent 服务配置已变化，自动运行已停止派发。请核对配置后重新启动。');
    }
  }

  function sourceBinding(run) {
    return { projectId: run.projectId, runId: run.id, sourceRevision: run.sourceRevision, sourceGeneration: run.sourceGeneration ?? 0 };
  }

  function matches(binding, actual) {
    return !!actual && Object.entries(binding).every(([key, value]) => actual[key] === value);
  }

  async function saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint) {
    const authorization = { authorizationId, ...sourceBinding(run), settingsRevision, settingsFingerprint, subject: describeExecutionSubject(subject) };
    await mkdir(authorizations, { recursive: true, mode: 0o700 });
    await writeFile(path.join(authorizations, `${authorizationId}.json`), JSON.stringify(authorization), { flag: 'wx', mode: 0o600, flush: true });
  }

  async function recoverAuthorization(run) {
    const { authorizationId, settingsRevision } = run.automaticDelivery;
    if (!UUID.test(authorizationId) || settingsRevision !== getSettingsRevision()) throw new HttpError(409, '原用量授权或 Agent 设置版本已变化。');
    const file = path.join(authorizations, `${authorizationId}.json`);
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new HttpError(409, '原用量授权无法核对。');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    const settingsFingerprint = getSettingsFingerprint(authorizationId);
    if (!matches({ ...sourceBinding(run), authorizationId, settingsRevision, settingsFingerprint }, saved)) throw new HttpError(409, '原用量授权与当前运行不匹配。');
    return { subject: restoreSubject(saved.subject), settingsFingerprint };
  }

  async function publish(project, run, changes, { stopping = false } = {}) {
    const state = run.automaticDelivery;
    if (state.status === 'stop_requested' && !stopping) {
      // A request accepted before the stop may still publish its evidence.
      const { status: _status, message: _message, ...evidence } = changes;
      changes = evidence;
    }
    if (Object.entries(changes).every(([key, value]) => state[key] === value)) return;
    const next = { ...state, ...changes, updatedAt: new Date().toISOString() };
    run.automaticDelivery = next;
    try { await store.save(project); }
    catch (cause) {
      if (run.automaticDelivery === next) run.automaticDelivery = { ...state, status: 'interrupted', message: '保存自动进度失败，已停止后续派发。请检查本地存储。' };
      throw cause;
    }
  }

  function canRequestStop(project, run, state = run.automaticDelivery) {
    const job = jobs.get(project.id);
    return !closing && !!state && ACTIVE.has(state.status) && state.status !== 'stop_requested'
      && job?.runId === run.id && !orchestrator.sourceSuperseded(project, run)
      && (!state.executionId || job.inspectingRecovery === state.executionId) && state.pendingDispatch?.kind !== 'development';
  }

  async function finishStop(project, run) {
    const saved = store.getPersistedRunSnapshot(project.id, run.id);
    const runtime = orchestrator.state(run);
    if (saved.status !== run.status || orchestrator.projectActions.has(project.id)
      || run.status === 'running' || runtime.driving || runtime.active.size) return;

    let usageUncertain = run.automaticDelivery.usageUncertain === true
      || orchestrator.hasSpecificationWork(project.id, run.id) || hasUncertainMeetingRequests(run);
    if (run.automaticDelivery.pendingDispatch) {
      try { await reconcileDispatch(project, run); }
      catch { usageUncertain = true; }
      usageUncertain ||= Boolean(run.automaticDelivery.pendingDispatch) || run.automaticDelivery.usageUncertain === true;
    }
    const { proposalId } = run.automaticDelivery;
    if (proposalId) {
      try {
        const { proposals } = await verification.list({ projectId: project.id, runId: run.id });
        const proposal = proposals.find(row => row.id === proposalId);
        if (proposal && UNSETTLED.has(proposal.status)) return;
        usageUncertain ||= !proposal || proposal.status === 'reconciliation_required';
      } catch { usageUncertain = true; }
    }
    return publish(project, run, { status: 'stopped', ...(usageUncertain ? { usageUncertain } : {}),
      message: usageUncertain ? '自动推进已停止，先前的请求、回执或用量仍待核对。'
        : '自动推进已停止，先前的规划、清单和用量记录已保留。' }, { stopping: true });
  }

  async function observeExecution(job, project, run) {
    const { executionId } = run.automaticDelivery, ids = { projectId: project.id, runId: run.id };
    const activeWorker = planned.readActiveWorker?.({ ...ids, executionId });
    const { executions, capabilities } = activeWorker ? { executions: [activeWorker] } : await planned.list(ids);
    const row = activeWorker ?? executions.find(item => item.id === executionId);
    if (!row) return publish(project, run, { status: 'interrupted', usageUncertain: true, message: '无法核对已启动的开发记录及模型用量，已停止后续派发。' });
    const stage = (row.workflow?.stage ? CHECKING.has(row.workflow.stage) : row.candidateCommit) ? 'testing' : 'coding';
    const checkpoint = run.automaticDelivery.archiveCheckpoint;
    if (sealArchive && (row.accepted && row.actions?.canDownload
      || checkpoint && checkpoint.binding?.executionId === row.id && checkpoint.binding?.planRevision === run.planRevision)) {
      if (row.status === 'restoring_delivery') return;
      return sealAcceptedArchive(project, run, row);
    }
    if (row.accepted && row.actions?.canDownload) {
      return publish(project, run, { stage: 'delivery', status: 'completed', candidateCommit: row.candidateCommit, message: DELIVERY_MESSAGE });
    }
    if (row.status === 'reconciliation_required') {
      const observationDeadline = Date.parse(row.createdAt) + row.budget?.timeoutMs;
      if (row.active === true && row.current === true && row.executionEngine === 'persistent_worker'
        && Number.isSafeInteger(observationDeadline) && observationDeadline > Date.now()) {
        job.nextObservationDelay = Math.max(intervalMs, 3000);
        return publish(project, run, { stage, status: 'running', message: '正在核对原 Worker 的状态和回执。保留原运行，等待确认后继续。' });
      }
      return publish(project, run, { stage, status: 'interrupted', usageUncertain: true, message: row.checkpoint?.message || '开发进程或回执尚待核对，模型用量可能未知。' });
    }
    if (!row.active && row.status !== 'restoring_delivery') {
      if (job.subject && stateMayRepairChecklist(run) && row.failureHelp?.action === 'review_checklist') {
        const { proposals } = await verification.list(ids);
        const target = frozenChecklistRepair(run, row, executions, proposals);
        if (target) {
          assertDispatch(run);
          return enqueueChecklistRepair(project, run, target);
        }
      }
      if (await recoverSettledDevelopment(job, project, run, row, executions, capabilities)) return;
      return publish(project, run, { stage, status: 'failed', message: row.failureHelp?.detail || row.error || row.checkpoint?.message || '当前候选未达到源码交付条件，请查看执行证据。' });
    }
    const message = row.workflow?.stage === 'review' ? '正在独立审查当前候选。'
      : stage === 'testing' ? '正在检查当前候选，失败时自动返工并复验。'
        : '正在准备或编写代码，候选固定后自动验收。';
    return publish(project, run, { stage, status: 'running', message });
  }

  function planBinding(run) {
    return { ...sourceBinding(run), specRevision: run.specRevision, planRevision: run.planRevision };
  }

  function stateMayRepairChecklist(run) {
    const state = run.automaticDelivery;
    return typeof repairHttpDependencies === 'function' && typeof reviseFailedChecklist === 'function'
      && ['failed', 'running'].includes(state?.status) && !state.usageUncertain && !state.pendingDispatch
      && !state.checklistRecovery && !state.developmentRetry && state.verificationConsent === 'usage'
      && run.status === 'succeeded' && run.approvals?.plan?.revision === run.planRevision;
  }

  function frozenChecklistRepair(run, row, executions, proposals) {
    if (!stateMayRepairChecklist(run)) return null;
    const state = run.automaticDelivery, failure = row?.failureHelp;
    const history = state.automaticDevelopmentRepairs ?? [];
    const singleItemRepair = ['browser_item_text_mismatch', 'browser_item_locator_ambiguous', 'browser_item_membership_ambiguous'].includes(failure?.code) && row?.executionMode === 'whole_project' && run.tasks.length === 1;
    const taskId = failure?.taskId ?? (singleItemRepair ? run.tasks[0].id : undefined);
    const limit = singleItemRepair ? 3 : row?.budget?.maxIntegrationReworks;
    if (row?.id !== state.executionId || !row?.current || row.status !== 'failed' || row.active !== false
      || row.executionEngine !== 'persistent_worker' || row.executionMode !== 'task_dag' && !singleItemRepair || row.proposalId !== state.proposalId
      || !matches(planBinding(run), row.binding) || failure?.action !== 'review_checklist' || !frozenChecklistErrors.has(failure.code)
      || typeof failure.checkId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(failure.checkId)
      || !run.tasks.some(task => task.id === taskId)
      || !Number.isInteger(limit) || history.length >= limit
      || executions.some(item => item.active !== false || item.status === 'reconciliation_required')
      || !Array.isArray(row.modelCalls) || automaticUsage(run, [], executions).development.uncertainRequests !== 0
      || row.modelCalls.some(call => call.dispatched !== false
        && (call.requestState !== 'completed' || call.receiptConfirmed !== true || !HASH.test(call.receiptHash ?? '')))) return null;
    const source = proposals.find(item => item.id === row.proposalId);
    if (!source?.current || !source.approved || !source.frozenForCoding || row.revision !== source.revision
      || !HASH.test(source.manifestHash ?? '') || !matches(planBinding(run), source.binding)) return null;
    const scope = JSON.stringify(['checklist', failure.code, failure.checkId]);
    if (history.some(item => item.scope === scope)) return null;
    return { executionId: row.id, proposalId: source.id, planRevision: run.planRevision, specRevision: run.specRevision,
      manifestHash: source.manifestHash, taskId, checkId: failure.checkId, code: failure.code, scope };
  }

  function enqueueChecklistRepair(project, run, target, authorization = {}) {
    return publish(project, run, { ...authorization, status: 'running', stage: 'verification', checklistRecovery: target,
      message: '已从内部验收定位到清单缺陷，正在修订同一任务图的验收依据。' });
  }

  const taskGraphIdentity = tasks => contentRevision(tasks.map(({ id, dependsOn, requirementIds, writePaths }) =>
    ({ id, dependsOn, requirementIds, writePaths })));

  async function continueChecklistRepair(project, run) {
    const state = run.automaticDelivery, target = state.checklistRecovery;
    assertDispatch(run);
    if (run.specRevision !== target.specRevision) throw new HttpError(409, '验收修订所属规格已变化。');
    const durable = store.getPersistedRunSnapshot(project.id, run.id), runtime = orchestrator.state(run);
    if (durable.status !== run.status || orchestrator.projectActions.has(project.id) || runtime.driving || runtime.active.size) return true;
    const ids = { projectId: project.id, runId: run.id };
    if (run.planRevision === target.planRevision) {
      const [{ proposals }, { executions }] = await Promise.all([verification.list(ids), planned.list(ids)]);
      const prior = executions.find(item => item.id === target.executionId);
      const source = proposals.find(item => item.id === target.proposalId);
      if (run.automaticDelivery !== state || !prior?.current || prior.status !== 'failed' || prior.active !== false
        || prior.failureHelp?.code !== target.code || prior.failureHelp?.checkId !== target.checkId
        || (prior.failureHelp?.taskId ?? (['browser_item_text_mismatch', 'browser_item_locator_ambiguous', 'browser_item_membership_ambiguous'].includes(target.code) && run.tasks.length === 1 ? run.tasks[0].id : undefined)) !== target.taskId || prior.revision !== source?.revision || !source?.approved
        || source.manifestHash !== target.manifestHash || executions.some(item => item.active !== false)) {
        throw new HttpError(409, '原失败检查、版本或执行证据已变化。');
      }
      const tasks = structuredClone(run.tasks), affected = tasks.find(task => task.id === target.taskId);
      if (!affected) throw new HttpError(409, '原验收缺陷没有可关联的开发任务。');
      const itemAdvice = ['browser_item_text_mismatch', 'browser_item_locator_ambiguous'].includes(target.code)
        ? '列表条目整行含按钮文字，物品标题用 containsItem 精确核对，不以整行 text 等于标题；按标题点击默认必须唯一；同名条目应同时声明 itemIndex 与 expectedItemCount，并用 containsItem 的 expectedItemCount 核对精确数量。实际新增重复物品后删除指定同名条目，核对仅减少一条、其它条目及顺序保留，再删除剩余条目；不得以只读数量或代码Review替代真实删除。保留全部需求和边界，不让实现改动正确按钮来迎合错误断言。' : '';
      const feedback = `同版验收检查 ${target.checkId} 需要修订证据。沿用需求、任务依赖、接口和文件范围。${itemAdvice}`;
      if (affected.description.length + feedback.length + 2 > 5000) throw new HttpError(409, '原任务描述无法记录验收修订。');
      affected.description += `\n\n${feedback}`;
      await reviseFailedChecklist({ ...ids, planRevision: target.planRevision, tasks, feedback }, () => assertDispatch(run));
      return true;
    }
    const priorPlan = run.revisionHistory?.plan?.findLast(entry => entry.revision === target.planRevision);
    if (!priorPlan || priorPlan.specRevision !== run.specRevision || taskGraphIdentity(priorPlan.tasks) !== taskGraphIdentity(run.tasks)) {
      throw new HttpError(409, '无法核对清单修订后的任务图。');
    }
    if (state.executionId) {
      await publish(project, run, { executionId: null, proposalId: null, candidateCommit: null, stage: 'plan',
        message: '已保留原失败执行，正在核对同一任务图的验收修订。' });
      return true;
    }
    if (run.status !== 'succeeded') return false;
    if (run.approvals?.plan?.revision !== run.planRevision) throw new HttpError(409, '验收修订仍缺同版计划确认。');
    if (['browser_item_text_mismatch', 'browser_item_locator_ambiguous'].includes(target.code)) {
      return publish(project, run, { stage: 'verification', proposalId: null, checklistRecovery: null, savedDefinitionResume: null,
        automaticDevelopmentRepairs: [...(state.automaticDevelopmentRepairs ?? []), { executionId: target.executionId, scope: target.scope }],
        message: '原清单缺陷及源码历史已保留，正在按修订后的同一需求生成独立验收。旧通过状态不继承。' });
    }
    const fixed = await repairHttpDependencies(planBinding(run), target.proposalId);
    if (!fixed) throw new HttpError(409, '原批准清单缺少可复验的确定性修订。');
    assertDispatch(run);
    const { capabilities, proposals } = await verification.list(ids);
    const approvedBinding = planBinding(run);
    let proposal = proposals.find(item => usableDefinition(item, run) && matches(approvedBinding, item.binding)
      && contentRevision(item.proposal) === contentRevision(fixed.proposal));
    if (!proposal) {
      if (proposals.some(item => usableDefinition(item, run)) || !capabilities.canImportDefinition) {
        throw new HttpError(409, '当前计划已有不同验收定义或验收检查点不可写。');
      }
      try {
        ({ proposal } = await orchestrator.withProjectCheckpoint(project.id, () => {
          assertDispatch(run);
          return verification.importDefinition({ ...ids, contractRevision: capabilities.contractRevision, ...fixed });
        }));
      } catch (error) {
        if (error.code === 'project_busy' && error.message === PLANNING_CHECKPOINT_BUSY) return true;
        throw error;
      }
    }
    if (!usableDefinition(proposal, run) || !matches(approvedBinding, proposal.binding)) {
      throw new HttpError(409, '清单修订未通过同版验收范围核对。');
    }
    await publish(project, run, { stage: 'verification', proposalId: proposal.id, checklistRecovery: null,
      savedDefinitionResume: { id: proposal.id, revision: proposal.revision, planRevision: run.planRevision },
      automaticDevelopmentRepairs: [...(state.automaticDevelopmentRepairs ?? []), { executionId: target.executionId, scope: target.scope }],
      message: '已从原批准清单恢复可执行验收，正在按原授权继续开发。' });
    return true;
  }

  function canResumeChecklistHandoff(run) {
    const state = run.automaticDelivery, target = state?.checklistRecovery;
    const resumable = state?.message === PLANNING_CHECKPOINT_BUSY
      || target?.code === 'browser_item_membership_ambiguous' && state?.message === '原批准清单缺少可复验的确定性修订。';
    return target && state.status === 'failed' && state.stage === 'plan-approval' && resumable
      && !state.pendingDispatch && !state.executionId && !state.stopRequestedAt && !state.usageUncertain
      && run.status === 'succeeded' && run.specRevision === target.specRevision && run.planRevision !== target.planRevision
      && run.approvals?.plan?.revision === run.planRevision;
  }

  function canResumeSavedBehaviorReferences(run) {
    const state = run.automaticDelivery;
    return run.verificationBehaviorVersion === 1 && state?.status === 'failed' && state.stage === 'verification'
      && state.verificationConsent === 'usage' && state.proposalId && !state.pendingDispatch && !state.executionId
      && !state.stopRequestedAt && !state.usageUncertain && run.status === 'succeeded'
      && run.approvals?.plan?.revision === run.planRevision && typeof verification.compileSavedBehaviorReferences === 'function';
  }

  function acceptedArchiveBinding(run, state, draft, row) {
    if (run.status !== 'succeeded' || !run.specRevision || !run.planRevision
      || run.approvals?.spec?.revision !== run.specRevision || run.approvals?.plan?.revision !== run.planRevision
      || !draft?.current || !draft.approved || draft.status !== 'approved' || draft.id !== state.proposalId
      || !HASH.test(draft.revision ?? '') || !HASH.test(draft.manifestHash ?? '') || !matches(planBinding(run), draft.binding)
      || !row?.current || !row.accepted || row.active !== false || row.status !== 'accepted' || !row.actions?.canDownload
      || row.id !== state.executionId || row.proposalId !== draft.id || row.revision !== draft.revision
      || !matches(draft.binding, row.binding) || !COMMIT.test(row.candidateCommit ?? '')) return null;
    return { ...planBinding(run), executionId: row.id, proposalId: draft.id, definitionRevision: draft.revision,
      manifestHash: draft.manifestHash, candidateCommit: row.candidateCommit };
  }

  async function readArchiveBinding(run, state, row) {
    const ids = { projectId: run.projectId, runId: run.id };
    const [{ proposals }, { executions }] = await Promise.all([verification.list(ids), row ? { executions: [row] } : planned.list(ids)]);
    return acceptedArchiveBinding(run, state, proposals.find(item => item.id === state.proposalId), executions.find(item => item.id === state.executionId));
  }

  async function sealAcceptedArchive(project, run, row) {
    const previous = run.automaticDelivery;
    let checkpoint = previous.archiveCheckpoint;
    let current = previous;
    try {
      const binding = await readArchiveBinding(run, previous, row);
      if (run.automaticDelivery !== previous || orchestrator.sourceSuperseded(project, run)) return;
      if (!binding || checkpoint && (checkpoint.status !== 'sealing' || !matches(checkpoint.binding, binding))) {
        throw new HttpError(409, '同版本验收、候选提交或交付检查点已变化。');
      }
      if (!checkpoint) {
        checkpoint = { binding, status: 'sealing' };
        await publish(project, run, { status: 'running', stage: 'delivery', candidateCommit: binding.candidateCommit,
          archiveCheckpoint: checkpoint, message: SEALING_MESSAGE });
        current = run.automaticDelivery;
      }
      if (current.archiveCheckpoint !== checkpoint || current.status !== 'running') return;
      const sealed = await sealArchive(checkpoint.binding);
      const archiveHash = typeof sealed === 'string' ? sealed : sealed?.archiveHash;
      const latest = await readArchiveBinding(run, current);
      if (run.automaticDelivery !== current || orchestrator.sourceSuperseded(project, run)) return;
      if (!matches(checkpoint.binding, latest) || !HASH.test(archiveHash ?? '')) throw new HttpError(409, '生成的源码包或验收版本无法核对。');
      await publish(project, run, { status: 'completed', archiveCheckpoint: { ...checkpoint, status: 'sealed', archiveHash,
        ...(sealed?.checkedArchive === true ? { checkedArchive: true } : {}) }, message: DELIVERY_MESSAGE });
    } catch (error) {
      if (run.automaticDelivery !== current || orchestrator.sourceSuperseded(project, run)) return;
      await publish(project, run, { status: 'failed', stage: 'delivery', message: checkpoint ? SEALING_FAILURE : '源码交付无法开始，请查看当前版本的验收和执行证据。',
        ...(checkpoint ? { archiveCheckpoint: { binding: checkpoint.binding, status: 'failed', failureId: randomUUID() } } : {}) });
      if (!error.status || error.status >= 500) console.error('[automatic-delivery] source archive sealing failed');
    }
  }

  async function reconcileDispatch(project, run) {
    const intent = run.automaticDelivery.pendingDispatch;
    const ids = { projectId: project.id, runId: run.id };
    const development = intent.kind === 'development';
    const replacement = !development && run.automaticDelivery.verificationInterruptedReplacement;
    if (['verification', 'development'].includes(intent.kind) && matches(planBinding(run), intent.binding) && Array.isArray(intent.priorIds)) {
      const rows = development ? (await planned.list(ids)).executions : (await verification.list(ids)).proposals;
      const prior = new Set(intent.priorIds), present = new Set(rows.map(row => row.id));
      const additions = rows.filter(row => !prior.has(row.id));
      const [row] = additions;
      // Each trusted service saves its row before starting model work. A new
      // row must be uniquely attributable to this dispatch and frozen binding.
      if ([...prior].every(id => present.has(id)) && additions.length === 1 && matches(ids, row) && (development
        ? row.proposalId === intent.proposalId && row.revision === intent.revision && (!row.binding || matches(intent.binding, row.binding))
        : row.origin === 'model' && matches(intent.binding, row.binding)
          && (!replacement || row.supersedesUnconfirmed === replacement.proposalId && row.repairOf === replacement.repairOf))) {
        const continuation = replacement ? { verificationInterruptedReplacement: null } : {};
        if (!development && row.status === 'reconciliation_required') {
          return interruptVerification(project, run, row, rows, { pendingDispatch: null, proposalId: row.id, ...continuation });
        }
        return publish(project, run, { pendingDispatch: null, ...continuation, ...(development ? { executionId: row.id } : { proposalId: row.id }),
          ...(development && run.automaticDelivery.developmentRetry ? { developmentRetry: null } : {}),
          message: development ? '已找到此前启动的开发记录，正在核对原执行。' : '已找到此前发起的验收清单，正在核对原请求。' });
      }
    }
    return interruptDispatch(project, run);
  }

  function interruptDispatch(project, run) {
    return publish(project, run, { status: 'interrupted', usageUncertain: true, message: '无法唯一核对此前派发及模型用量，已保留证据并停止自动重发。' });
  }

  async function interruptVerification(project, run, row, proposals, changes = {}) {
    const interruption = { ...changes, status: 'interrupted', usageUncertain: true };
    const detail = await interruptedRepairDetail(run, { ...run.automaticDelivery, ...interruption }, row, proposals);
    return publish(project, run, { ...interruption, message: detail?.message ?? '测试模型请求或回执待核对，模型用量可能未知。已停止后续派发。' });
  }

  async function dispatch(project, run, intent, changes, execute) {
    assertDispatch(run);
    await publish(project, run, { ...changes, pendingDispatch: intent });
    try { assertDispatch(run); }
    catch (error) {
      await publish(project, run, { pendingDispatch: null });
      throw error;
    }
    const reference = await execute();
    return publish(project, run, { ...reference, pendingDispatch: null });
  }

  async function verificationObstacle(ids, row, views, diagnostic) {
    if (row?.status === 'draft' && row.proposal) {
      const missingHttp = [...(row.missingHttpRequirementIds ?? [])].sort();
      const missingBrowser = missingObservableBrowserRequirements(row.proposal, views).sort();
      const counterConflict = repeatedCounterSteps(row.proposal).length > 0;
      const browserAbsent = !row.proposal.browser;
      if (!browserAbsent && !missingBrowser.length && !counterConflict) return null;
      const reason = missingHttp.length ? `缺少接口检查：${missingHttp.join('、')}。`
        : browserAbsent ? '接口清单已保存，浏览器清单尚未完成。'
          : missingBrowser.length ? `缺少浏览器结果断言：${missingBrowser.join('、')}。` : '列表条目与总数检查存在冲突。';
      return { reason, retryable: true, key: JSON.stringify([row.generationStage, row.nextGenerationStage, 'draft',
        browserAbsent, missingHttp, missingBrowser, counterConflict]) };
    }
    if (!['failed', 'timed_out', 'stale', 'cancelled'].includes(row?.status)) return null;
    if (!diagnostic && row.receiptState === 'saved') {
      const saved = await recovery.read({ ...ids, proposalId: row.id }).catch(() => null);
      diagnostic = saved?.diagnostic;
    }
    const currentDiagnosis = diagnostic?.scopeCorrections?.length ? diagnostic.message : undefined;
    const base = currentDiagnosis || row.compilationFailure?.message || diagnostic?.message || verificationServiceErrors[row.errorCode] || '清单生成没有取得有效结果，请核对当前提案。';
    const missing = (diagnostic?.missing ?? []).map(item => item.id).sort();
    const label = row.generationStage === 'browser' ? '缺少浏览器结果断言' : '缺少接口检查';
    const reason = missing.length ? `${base}${label}：${missing.join('、')}。` : base;
    return { reason, retryable: mayRepairVerificationFailure(row),
      key: browserScopeObstacleKey(row) ?? JSON.stringify([row.generationStage, row.nextGenerationStage ?? row.generationStage, row.errorCode, diagnostic?.field, base, missing]) };
  }

  async function interruptedRepairDetail(run, state, row, proposals) {
    const binding = planBinding(run);
    if (state.status !== 'interrupted' || state.stage !== 'verification' || state.usageUncertain !== true
      || row?.status !== 'reconciliation_required' || !isVerificationRepairInterruption(row.errorCode) || row.receiptState !== 'not_received'
      || row.dispatched !== true || row.origin !== 'model' || row.agentRole !== 'verification_repair'
      || !matches(binding, row.binding) || !Number.isSafeInteger(row.attempt)) return null;
    const prior = proposals.find(item => item.id === row.repairOf && item.origin === 'model'
      && mayRepairVerificationFailure(item) && matches(binding, item.binding)
      && Number.isSafeInteger(item.attempt) && item.attempt < row.attempt);
    if (!prior) return null;
    const ids = { projectId: run.projectId, runId: run.id };
    const obstacle = await verificationObstacle(ids, prior, run.engineeringPlan?.proposal.views);
    const reason = obstacle?.reason?.slice(0, 280).toWellFormed();
    const context = `清单修复 Agent 已接手第 ${prior.attempt} 次提案的问题。${reason ?? ''}`;
    if (row.errorCode === 'model_timeout') {
      return { message: `${context}第 ${row.attempt} 次请求达到模型时限，未收到完整回执。原请求用量仍待核对。` };
    }
    const transport = `${context}第 ${row.attempt} 次请求传输中断，未收到完整回执。正在等待原请求的完成证据。`;
    return { message: row.errorCode === 'transport_error' || state.message === transport
      ? transport : `${context}第 ${row.attempt} 次请求未收到完整回执。正在等待原请求的完成证据。` };
  }

  function taskGraphBlocker(run) {
    if (run.dependencyExecution !== true) return null;
    try { inspectPlannedTaskGraph({ tasks: run.tasks }); return null; }
    catch (error) {
      return error.code === 'unsupported_task_graph' ? error.hint ?? error.message : '当前任务图无法核对实际执行条件。';
    }
  }

  async function returnFailedChecklistToEngineering(project, run, latest, proposals) {
    if (run.automaticDelivery.verificationConsent !== 'usage' || latest?.status !== 'failed' || latest.current !== true
      || latest.origin !== 'model' || !latest.dispatched || latest.receiptState !== 'saved'
      || !['stop', 'tool_calls'].includes(latest.finishReason)
      || !['invalid_model_response', 'invalid_proposal', DEPENDENCY_SCOPE_COVERAGE_ERROR].includes(latest.errorCode)
      || !orchestrator.automaticEngineeringRepairIssue?.(run)) return false;
    const { executions } = await planned.list({ projectId: project.id, runId: run.id });
    const issue = engineeringRepairIssue(run, proposals, executions);
    if (!issue) return false;
    if (run.decisions?.some(decision => decision.action === 'repair_automatic_engineering'
      && decision.specRevision === run.specRevision && decision.feedback === issue)) {
      throw new HttpError(409, `工程计划修订后仍缺少同一验收条件，原计划、清单与用量均已保留。${issue}`);
    }
    assertDispatch(run);
    await publish(project, run, { engineeringRepairFrom: run.planRevision, savedDefinitionResume: null,
      message: '已从当前计划复核到工程验收缺口，正在按原规格和授权返工。历史清单及用量保留。' });
    return true;
  }

  async function prepareVerification(job, project, run) {
    const graphBlocker = taskGraphBlocker(run);
    if (graphBlocker) throw new HttpError(409, graphBlocker);
    const binding = planBinding(run);
    const ids = { projectId: project.id, runId: run.id };
    const state = run.automaticDelivery;
    const { capabilities, proposals } = await verification.list(ids);
    if (canCheckSavedEngineeringHandoff(run) && !proposals.length) {
      const { executions } = await planned.list(ids);
      if (await savedEngineeringHandoff(project, run, proposals, executions)) {
        assertDispatch(run);
        return publish(project, run, { engineeringRepairFrom: run.planRevision,
          message: '当前计划的证据归类需要修订，正在使用已保存的同版草案重校。' });
      }
    }
    const draft = proposals.find(item => item.id === state.proposalId && item.current && ['draft', 'approved'].includes(item.status));
    const tracked = proposals.find(item => item.id === state.proposalId && matches(binding, item.binding));
    const latestModel = proposals.findLast(item => item.origin === 'model' && matches(binding, item.binding));
    const replacement = state.verificationInterruptedReplacement;
    if (replacement) {
      if (state.verificationConsent !== 'usage' || tracked?.id !== replacement.proposalId
        || !matches(replacement, capabilities.interruptedRepair)) throw new HttpError(409, '已中断的清单与原修复依据已变化，未发起替代请求。');
      return dispatch(project, run, { kind: 'verification', binding, priorIds: proposals.map(item => item.id) }, {
        message: '清单修复 Agent 正在用已核验的原问题继续返工。原请求用量待核对，新请求独立记录。',
      }, async () => {
        const { proposal } = await verification.propose({ ...ids, contractRevision: capabilities.contractRevision },
          { previousProposalId: replacement.repairOf, supersedeProposalId: replacement.proposalId });
        return { proposalId: proposal.id, verificationInterruptedReplacement: null };
      });
    }
    if (UNSETTLED.has(latestModel?.status) || UNSETTLED.has(tracked?.status)) return;
    const unresolved = [latestModel, tracked].find(item => item?.status === 'reconciliation_required');
    if (unresolved) return interruptVerification(project, run, unresolved, proposals, { proposalId: unresolved.id });
    const resumed = state.savedDefinitionResume;
    const readyDefinition = usableDefinition(draft, run);
    if (resumed && (draft?.id !== resumed.id || resumed.planRevision !== binding.planRevision
      || resumed.compile !== true && (!readyDefinition || draft.revision !== resumed.revision))) {
      throw new HttpError(409, '已保存验收清单的版本或批准资格变化，需要重新核对。');
    }
    if (resumed?.compile && readyDefinition) {
      if (draft.compiledFromRevision !== resumed.revision) throw new HttpError(409, '原验收清单的编译来源已变化，请重新核对。');
      return publish(project, run, { savedDefinitionResume: { id: draft.id, revision: draft.revision, planRevision: binding.planRevision },
        message: '原验收清单已完成同版编译，正在核对开发准入。' });
    }
    if (resumed?.compile && (draft?.revision !== resumed.revision || !canCompileDefinition(draft, run))) {
      throw new HttpError(409, '原验收清单的回执或可编译版本已变化，请重新核对。');
    }
    if (canCompileDefinition(draft, run)) {
      assertDispatch(run);
      const { proposal } = await orchestrator.withProjectCheckpoint(project.id, () => {
        assertDispatch(run);
        return verification.compileSavedDependencyDefinition({ ...ids, proposalId: draft.id, revision: draft.revision });
      });
      if (!usableDefinition(proposal, run) || proposal.id !== draft.id || proposal.compiledFromRevision !== draft.revision
        || !matches(binding, proposal.binding)) throw new HttpError(409, '验收清单的编译结果或归属不完整，开发尚未开始。');
      return publish(project, run, { proposalId: proposal.id,
        savedDefinitionResume: { id: proposal.id, revision: proposal.revision, planRevision: binding.planRevision },
        message: '已从原回执编译分任务验收，准备核对并批准当前版本。' });
    }
    // The checklist page may have submitted a newer attempt while automatic delivery was stopped.
    const latest = readyDefinition || resumed ? tracked : latestModel ?? tracked;
    if (!readyDefinition && !resumed && latest?.errorCode === 'behavior_coverage_missing'
      && typeof verification.compileSavedBehaviorReferences === 'function') {
      const compiled = await orchestrator.withProjectCheckpoint(project.id, () => {
        assertDispatch(run);
        return verification.compileSavedBehaviorReferences({ ...ids, proposalId: latest.id });
      });
      if (compiled && usableDefinition(compiled.proposal, run) && matches(binding, compiled.proposal.binding)) {
        return publish(project, run, { proposalId: compiled.proposal.id, message: '已保留原验收步骤，编译并核对独立行为观察及引用。' });
      }
    }
    if (!readyDefinition && !resumed && state.verificationConsent === 'usage' && latest?.origin === 'model'
      && latest.generationStage === 'browser' && mayRepairVerificationFailure(latest)) {
      assertDispatch(run);
      // The compiler may have saved the draft before the automatic delivery pointer was published.
      const checkpoint = proposals.find(item => item.origin === 'model' && item.generationStage === 'browser'
        && item.status === 'draft' && item.compiledBrowserCheckpointId === latest.id
        && matches(binding, item.binding) && usableDefinition(item, run));
      if (checkpoint) return publish(project, run, { proposalId: checkpoint.id, message: '已接续保存的浏览器清单修订，准备批准并继续开发。' });
      const compiled = typeof verification.compileSavedBrowserFailure === 'function' && await orchestrator.withProjectCheckpoint(project.id, () => {
        assertDispatch(run);
        return verification.compileSavedBrowserFailure({ ...ids, proposalId: latest.id });
      });
      if (compiled) {
        const { proposal } = compiled;
        const knownBrowserFailure = proposals.find(item => item.id === proposal.id && item.origin === 'model'
          && item.generationStage === 'browser' && matches(binding, item.binding) && mayRepairVerificationFailure(item));
        if (!knownBrowserFailure || !matches(binding, proposal.binding) || !usableDefinition(proposal, run)) {
          throw new HttpError(409, '原浏览器清单修复结果无法确认归属，开发尚未开始。');
        }
        return publish(project, run, { proposalId: proposal.id, message: '已从原浏览器回执定点修复验收清单，准备批准并继续开发。' });
      }
    }
    if (await returnFailedChecklistToEngineering(project, run, latest, proposals)) return;
    if (latest?.errorCode === DEPENDENCY_SCOPE_COVERAGE_ERROR) {
      const obstacle = await verificationObstacle(ids, latest, run.engineeringPlan?.proposal.views);
      throw new HttpError(409, obstacle?.reason ?? verificationServiceErrors[DEPENDENCY_SCOPE_COVERAGE_ERROR]);
    }

    // Reuse the workbench's trusted deterministic repairs. No unchecked
    // response or repaired assertion can go straight to the executor.
    let diagnostic;
    const legacyFailure = latest?.status === 'failed' && !latest.generationStage;
    if (latest && (legacyFailure || repeatedCounterSteps(draft?.proposal).length)) {
      const identity = { ...ids, proposalId: latest.id };
      const saved = await recovery.read(identity).catch(error => {
        if (error.status !== 409) throw error;
        return null;
      });
      diagnostic = saved?.diagnostic;
      if (diagnostic?.suggestedRepair) {
        const { proposal } = await orchestrator.withProjectCheckpoint(project.id, () => recovery.save(identity,
          { contractRevision: capabilities.contractRevision }, {
            checkAccess: () => assertDispatch(run), importDefinition: input => verification.importDefinition(input), list: input => verification.list(input),
          }));
        return publish(project, run, { proposalId: proposal.id, message: '已修复可确定的清单问题，正在重新核对覆盖。' });
      }
    }
    const views = run.engineeringPlan?.proposal.views;
    if (!readyDefinition) {
      const priorModel = latestModel;
      const repairing = mayRepairVerificationFailure(priorModel);
      if (state.verificationConsent !== 'usage') {
        throw new HttpError(409, '本次运行使用旧版用量授权。请从原运行确认继续生成验收清单。');
      }
      const obstacle = await verificationObstacle(ids, latest, views, diagnostic);
      if (!capabilities.canPropose || obstacle?.retryable === false && latest.id !== state.verificationContinuationFrom) {
        throw new HttpError(409, obstacle?.reason || capabilities.reason || '验收清单服务当前不可用。');
      }
      const afterResume = proposals.findIndex(item => item.id === state.verificationContinuationFrom);
      const afterResumeModels = proposals.slice(afterResume + 1).filter(item => item.origin === 'model' && matches(binding, item.binding));
      if (latest?.compilationFailure?.kind === 'behavior_coverage' && latest.compilationFailure.missing.length) {
        const snapshot = item => ({ scope: 'verification:definition', obligationIds: item.compilationFailure.missing,
          verifiedObligationIds: item.compilationFailure.covered ?? [] });
        const history = afterResumeModels.filter(item => item.id !== latest.id && item.compilationFailure?.kind === 'behavior_coverage'
          && item.compilationFailure.missing.length && afterResumeModels.some(attempt => attempt.repairOf === item.id));
        const decision = guardVerificationRework({ current: snapshot(latest), history: history.map(snapshot), maxAttempts: 4, remainingBudget: 1 });
        if (!decision.allowed) throw new HttpError(409, `${obstacle.reason}本轮覆盖结果无法证明进一步返工有效，已保留清单记录。`);
      }
      if (obstacle && latest.id === afterResumeModels.at(-1)?.id) {
        for (let index = afterResumeModels.length - 2; index >= 0; index--) {
          const previous = afterResumeModels[index];
          if (previous.status !== latest.status || previous.generationStage !== latest.generationStage) break;
          if (obstacle.key === (await verificationObstacle(ids, previous, views))?.key) {
            throw new HttpError(409, `验收清单未通过校验。${obstacle.reason}修复 Agent 返工后同一问题仍未解决，当前没有已核验的新修复路径。原诊断和返工记录已保留。`);
          }
        }
      }
      const previousProposalId = priorModel && ['failed', 'timed_out', 'draft'].includes(priorModel.status) ? priorModel.id : undefined;
      const stageMessages = {
        http: '正在生成并核对接口验收清单。',
        'http-supplement': '正在补齐接口清单中缺失的需求。',
        browser: '正在生成浏览器验收清单，并核对联合覆盖。',
      };
      const stageMessage = stageMessages[priorModel?.nextGenerationStage];
      return dispatch(project, run, { kind: 'verification', binding, priorIds: proposals.map(item => item.id) }, {
        message: repairing ? '清单修复 Agent 正在处理上一轮的校验问题。修复结果将按原清单规则重新核对。'
          : stageMessage ?? '正在生成并核对独立验收清单。',
      }, async () => {
        const { proposal } = await verification.propose({ ...ids, contractRevision: capabilities.contractRevision },
          previousProposalId ? { previousProposalId } : undefined);
        return { proposalId: proposal.id };
      });
    }
    if (!draft.approved) {
      assertDispatch(run);
      await verification.approve({ ...ids, proposalId: draft.id, revision: draft.revision, feedback: APPROVAL });
      return;
    }

    const { capabilities: admission, executions } = await planned.list(ids);
    if (executions.some(row => row.proposalId === draft.id && row.revision === draft.revision)) {
      throw new HttpError(409, '同版清单已有开发记录，已停止自动重复派发。');
    }
    if (!admission.canStart || !admission.supportedProposalIds?.includes(draft.id)) {
      throw new HttpError(409, admission.reason || '已确认清单无法启动开发，请检查执行配置。');
    }
    return dispatchDevelopment(job, project, run, { draft, admission, executions });
  }

  function dispatchDevelopment(job, project, run, { draft, admission, executions, retry, repairedExecution }) {
    const ids = { projectId: project.id, runId: run.id };
    const message = retry ? '正在从原失败候选继续开发。已确认的规格、计划和验收清单沿用原版本。' : '已固定当前验收清单，正在启动开发。';
    return dispatch(project, run, { kind: 'development', binding: planBinding(run), priorIds: executions.map(item => item.id),
      proposalId: draft.id, revision: draft.revision }, { stage: 'coding', message }, async () => {
      const recipe = repairedExecution?.budget.executionRecipeId;
      const { execution } = retry?.candidateRevalidation ? await planned.revalidateCandidate({ ...ids, executionId: repairedExecution.id,
        ...retry.candidateRevalidation }, { subject: job.subject }) : await planned.start({ ...ids, proposalId: draft.id, revision: draft.revision,
        contractRevision: admission.contractRevision, ...(recipe ? { executionRecipeId: recipe } : {}) },
      { subject: job.subject, ...(retry ? { retryOf: repairedExecution.id, ...(retry.repairAdvice ? { repairAdvice: retry.repairAdvice } : {}),
        ...(retry.preserveCompleted ? { preserveCompleted: true } : {}), ...(retry.restoreScope ? { restoreScope: retry.restoreScope } : {}) } : {}) });
      return { executionId: execution.id, ...(retry ? { developmentRetry: null } : {}) };
    });
  }

  async function continueDevelopmentRepair(job, project, run) {
    const retry = run.automaticDelivery.developmentRetry;
    const ids = { projectId: project.id, runId: run.id };
    const [{ proposals }, { capabilities: admission, executions }] = await Promise.all([verification.list(ids), planned.list(ids)]);
    const draft = proposals.find(row => row.id === retry.proposalId);
    const repairedExecution = settledDevelopmentFailure(run, draft, executions, admission, retry.executionId);
    if (!repairedExecution || retry.planRevision !== run.planRevision || run.approvals?.plan?.revision !== run.planRevision
      || run.automaticDelivery.proposalId !== draft.id || retry.revision !== draft.revision) {
      throw new HttpError(409, '原失败开发、冻结清单或执行预算已变化，未派发返工。');
    }
    return dispatchDevelopment(job, project, run, { draft, admission, executions, retry, repairedExecution });
  }

  function usableDefinition(draft, run) {
    return !!(draft?.current && (draft.approved || draft.actions?.canApprove) && draft.proposal?.browser
      && (run.dependencyExecution !== true || hasDependencyExecutionDefinition(draft.proposal))
      && !missingObservableBrowserRequirements(draft.proposal, run.engineeringPlan?.proposal.views).length
      && !repeatedCounterSteps(draft.proposal).length);
  }

  function canCompileDefinition(draft, run) {
    return run.dependencyExecution === true && typeof verification.compileSavedDependencyDefinition === 'function'
      && draft?.current === true && draft.status === 'draft' && draft.actions?.canCompileDependencyDefinition === true
      && matches(planBinding(run), draft.binding);
  }

  function verificationCheckpoint(run, proposals) {
    return contentRevision(proposals.filter(row => matches(planBinding(run), row.binding))
      .map(({ id, revision, status, current, approved, errorCode, compiledFromRevision, actions }) => ({
        id, revision, status, current, approved, errorCode, compiledFromRevision, canCompile: actions?.canCompileDependencyDefinition === true,
      })));
  }

  function canReturnToStageChecklist(project, run) {
    const state = run.automaticDelivery;
    return state?.status === 'failed' && state.stage === 'spec' && !jobs.has(project.id)
      && !orchestrator.sourceSuperseded(project, run) && !hasUnresolvedMeetingRequests(run) && canRecheckStageChecklist(run);
  }

  function canReturnToVerification(project, run) {
    const state = run.automaticDelivery;
    const pausedChecklist = state?.status === 'stopped' && state.stage === 'verification' && !state.pendingDispatch && !state.executionId;
    const revalidatedPlan = state?.stage === 'plan' && !state.pendingDispatch && !state.usageUncertain
      && run.approvals?.plan?.revision === run.planRevision && run.engineeringPlan?.hash
      && run.engineeringRevalidations?.some(record => record.proposalHash === run.engineeringPlan.hash)
      && !orchestrator.hasSpecificationWork(project.id, run.id);
    return !!(state && (pausedChecklist || state.status === 'completed' && state.executionId
      || state.status === 'failed' && (state.stage === 'verification' || state.executionId || revalidatedPlan))
      && run.status === 'succeeded' && run.planRevision
      && !jobs.has(project.id) && !orchestrator.sourceSuperseded(project, run));
  }

  function canReplaceInterruptedVerification(project, run) {
    const state = run.automaticDelivery;
    return state?.status === 'interrupted' && state.stage === 'verification' && state.usageUncertain === true
      && !!state.proposalId && !state.executionId && !state.pendingDispatch && !state.verificationInterruptedReplacement
      && run.status === 'succeeded' && run.approvals?.plan?.revision === run.planRevision
      && !jobs.has(project.id) && !orchestrator.sourceSuperseded(project, run) && !taskGraphBlocker(run);
  }

  function canRetryDevelopment(project, run) {
    const state = run.automaticDelivery;
    if (!state || !['coding', 'testing'].includes(state.stage) || !state.executionId || !state.proposalId || state.pendingDispatch) return false;
    if (state.status === 'failed') return canReturnToVerification(project, run);
    return state.status === 'interrupted' && state.usageUncertain === true && run.status === 'succeeded' && !!run.planRevision
      && !jobs.has(project.id) && !orchestrator.sourceSuperseded(project, run);
  }

  function hasRetainedVerificationUncertainty(proposals) {
    return proposals?.some(row => row.status === 'reconciliation_required' && row.active === false
      && proposals.some(child => child.supersedesUnconfirmed === row.id)) === true;
  }

  // The execution service exposes this proof only after closing the original
  // local worker and matching its journal. The remote usage stays unknown.
  function hasRetainedDevelopmentUsage(row) {
    const ids = row?.recovery?.unknownCallIds;
    if (row?.recovery?.kind !== 'verified_local_interruption' || row.status !== 'failed' || row.active !== false
      || !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || !Array.isArray(row.modelCalls)) return false;
    const calls = row.modelCalls.filter(call => call.kind === 'model' && call.dispatched !== false);
    const missing = calls.filter(call => call.receiptConfirmed !== true);
    return calls.length === row.totalModelCalls && calls.every(call => call.dispatched === true && call.requestState === 'completed')
      && missing.length === ids.length && ids.every(id => typeof id === 'string' && missing.some(call => call.id === id))
      && missing.every(call => !call.receiptHash && call.usage?.inputTokens === null && call.usage?.outputTokens === null);
  }

  function hasVerifiedUnsentDevelopment(row) {
    return row?.recovery?.kind === 'verified_preparation_failure' && row.status === 'failed' && row.active === false
      && row.workflow?.errorCode === 'worker_preparation_failed' && row.recovery.unknownCallIds?.length === 0
      && !row.candidateCommit && row.totalModelCalls === 0 && row.modelCalls?.length === 0
      && row.usage?.inputTokens === 0 && row.usage?.outputTokens === 0;
  }

  function nonCodingVerificationFailure(row) {
    const blocked = item => ['retry_verification', 'tooling_block', 'checklist_repair'].includes(item?.failureClassification?.route);
    return blocked(row) || row?.tasks?.some(task => task.status === 'failed' && blocked(task));
  }

  function settledDevelopmentFailure(run, draft, executions, admission, executionId) {
    if (!draft?.approved || !usableDefinition(draft, run) || !matches(planBinding(run), draft.binding)
      || admission?.canStart !== true || !admission.supportedProposalIds?.includes(draft.id)
      || executions.some(row => row.active !== false || row.status === 'reconciliation_required')) return null;
    const samePlan = executions.filter(row => matches(planBinding(run), row.binding));
    if (samePlan.some(row => row.accepted || row.status === 'accepted')) return null;
    const failed = samePlan.at(-1);
    if (!failed?.current || failed.id !== executionId || failed.status !== 'failed' || failed.proposalId !== draft.id
      || failed.revision !== draft.revision || failed.failureHelp?.action === 'review_checklist' || nonCodingVerificationFailure(failed)
      || !Number.isSafeInteger(failed.totalModelCalls) || failed.totalModelCalls < 0
      || !Array.isArray(failed.modelCalls) || !failed.budget || !admission.budget
      || FROZEN_DEVELOPMENT_LIMITS.some(key => failed.budget[key] !== admission.budget[key]
        && !(key === 'attemptModelCalls' && failed.budget.originalAuthorizationContinuation === true
          && Number.isSafeInteger(failed.budget[key]) && failed.budget[key] > 0 && failed.budget[key] <= admission.budget[key]))
      || automaticUsage(run, [], executions).development.uncertainRequests !== 0) return null;
    if (run.automaticDelivery.status === 'interrupted' && !hasRetainedDevelopmentUsage(failed) && !hasVerifiedUnsentDevelopment(failed)
      && (failed.totalModelCalls === 0 || failed.modelCalls.some(call => call.dispatched !== false
        && (call.receiptConfirmed !== true || call.requestState !== 'completed')))) return null;
    if (failed.budget.executionRecipeId && !admission.executionRecipes?.some(recipe =>
      recipe.id === failed.budget.executionRecipeId && recipe.maxConcurrency === failed.budget.maxConcurrency)) return null;
    return failed;
  }

  function finalBrowserFailure(row, run) {
    if (row.executionEngine !== 'persistent_worker' || row.executionMode !== 'task_dag' || row.workflow?.stage !== 'testing') return null;
    const failed = row.tasks?.filter(task => task.status === 'failed');
    if (failed?.length !== 1) return null;
    const [task] = failed;
    if (!['verification_failed', 'rework_no_progress'].includes(task.errorCode) || !COMMIT.test(task.candidateCommit ?? '')
      || row.candidateCommit && row.candidateCommit !== task.candidateCommit || !task.checks?.http?.length
      || !task.checks.http.every(check => check.passed === true)
      || !task.checks.browser?.some(check => check.passed === false && /^BROWSER-(?:DESKTOP|MOBILE)-/u.test(check.id))) return null;
    try { return inspectPlannedTaskGraph({ tasks: run.tasks }).integrationTaskId === task.id ? task : null; }
    catch { return null; }
  }

  function approvedIntegrationBrowserDelete(row, draft, run, failedTask) {
    if (!failedTask || !draft?.proposal?.browser) return null;
    const taskData = { tasks: run.tasks, engineeringContract: run.engineeringPlan?.proposal,
      requirements: run.spec?.requirements?.map(({ id, title, description, acceptance }) => ({ id, text: [title, description, ...acceptance].join('\n') })) };
    const contracts = run.tasks.map(task => approvedParentCardDeletion(draft.proposal, taskData, task.id))
      .filter(contract => contract?.responsibility === 'implement' && contract.ownerTaskId !== failedTask.id);
    if (contracts.length !== 1) return null;
    const [contract] = contracts;
    const owner = row.tasks.find(task => task.id === contract.ownerTaskId && task.status === 'completed');
    if (!owner || !COMMIT.test(owner.candidateCommit ?? '')) return null;
    const checks = browserScenarioChecks(draft.proposal.browser).filter(check => ['DESKTOP', 'MOBILE']
      .some(view => check.id === `BROWSER-${view}-${contract.resultStepId}`));
    if (!checks.some(approved => failedTask.checks.browser.some(check => check.id === approved.id
      && check.passed === false && isDeepStrictEqual(check.expected, approved.expected)))) return null;
    return { contract, owner, failedTask };
  }

  function automaticBrowserDeleteRepair(evidence, row, target, history) {
    if (!target) return null;
    const { contract, owner, failedTask } = target;
    const proof = evidence.integrationBrowserDelete;
    const source = evidence.tasks.find(item => item.taskId === owner.id && item.sourceExecutionId === row.id);
    const scope = JSON.stringify(['browser_delete', owner.id, contract.resultStepId]);
    if (!proof || proof.checkId !== contract.resultStepId || proof.candidateCommit !== failedTask.candidateCommit
      || proof.taskId !== owner.id || proof.ownerCandidateCommit !== owner.candidateCommit || source?.reason !== 'verified'
      || source.candidateCommit !== owner.candidateCommit || source.historicalTaskStatus !== 'completed'
      || history.some(item => item.scope === scope)) return null;
    return { scope, advice: { taskId: owner.id, candidateCommit: owner.candidateCommit,
      browserCheckId: contract.resultStepId, browserCandidateCommit: failedTask.candidateCommit,
      message: `集成浏览器点击已批准的卡片删除按钮一次后，数量未从 ${contract.beforeCount} 减至 ${contract.afterCount}。请在本任务允许修改的文件中落实这次实际删除和页面数量更新，保留其他通过的行为。` },
    message: '已定位到负责卡片删除的任务，正在按原批准清单修复一次点击后的结果并重新验收。' };
  }

  const provenOwnerRepair = item => typeof item.scope === 'string' && item.scope.startsWith('["review_owner",');
  const taskReviewRepair = item => typeof item.scope === 'string' && item.scope.startsWith('["task_review",');

  // Only a settled Worker can identify a candidate and its verified failure evidence.
  async function recoverSettledDevelopment(job, project, run, row, executions, admission, { fromSavedFailure = false } = {}) {
    if (nonCodingVerificationFailure(row)) return false;
    const state = run.automaticDelivery, history = state.automaticDevelopmentRepairs ?? [];
    const expectedStatus = fromSavedFailure ? 'failed' : 'running';
    const maxReworks = row.budget?.maxIntegrationReworks;
    const fallbackAvailable = history.filter(item => !provenOwnerRepair(item) && !taskReviewRepair(item)).length < maxReworks;
    const ownerAvailable = history.filter(provenOwnerRepair).length < maxReworks;
    const hasReviewBlocker = row.reviewHistory?.some(version => version.status === 'completed'
      && version.issues?.some(issue => issue.severity === 'blocking' && issue.status === 'open'));
    if (row.candidateRevalidation && !hasReviewBlocker && !row.tasks?.some(task => task.status === 'failed'
      && task.failureClassification?.route === 'coding_repair')) return false;
    const canCarryAdvice = row.tasks?.some(task => task.status === 'pending');
    const failedIntegration = finalBrowserFailure(row, run);
    const failedTasks = row.tasks?.filter(task => task.status === 'failed') ?? [];
    const taskReviewScope = failedTasks.length === 1 && canCarryAdvice && row.workflow?.stage === 'review' && hasReviewBlocker
      ? JSON.stringify(['task_review', failedTasks[0].id]) : null;
    const canResolveTaskReview = taskReviewScope && history.filter(item => item.scope === taskReviewScope).length < maxReworks
      && (!fromSavedFailure || history.some(provenOwnerRepair));
    const ownerRoutingStop = row.workflow?.stage === 'review'
      && ['rework_no_progress', 'integration_mixed_rework_required'].includes(row.workflow.errorCode);
    const canResolveOwner = ownerAvailable && hasReviewBlocker && ownerRoutingStop;
    const canFallback = !fromSavedFailure && fallbackAvailable && (hasReviewBlocker || canCarryAdvice || failedIntegration);
    if (closing || !job.subject || state.status !== expectedStatus || state.usageUncertain || state.pendingDispatch || state.developmentRetry
      || run.status !== 'succeeded' || run.approvals?.plan?.revision !== run.planRevision || row.id !== state.executionId
      || row.status !== 'failed' || row.active !== false || row.executionEngine !== 'persistent_worker' || row.executionMode !== 'task_dag'
      || row.modelCalls?.some(call => call.dispatched !== false
        && (call.requestState !== 'completed' || call.receiptConfirmed !== true || !HASH.test(call.receiptHash ?? '')))
      || !Number.isInteger(maxReworks) || !canResolveOwner && !canResolveTaskReview && !canFallback
      || typeof planned.inspectRetryEvidence !== 'function') return false;
    function stillCurrent() {
      const saved = store.getPersistedRunSnapshot(project.id, run.id);
      return !closing && jobs.get(project.id) === job && run.automaticDelivery === state
        && saved.automaticDelivery?.updatedAt === state.updatedAt && saved.automaticDelivery.status === expectedStatus
        && matches(planBinding(saved), planBinding(run)) && !orchestrator.sourceSuperseded(project, run);
    }
    if (!stillCurrent()) return false;
    const dispatchGuard = () => assertDispatch(run, { recoveringDevelopment: fromSavedFailure });
    dispatchGuard();
    const ids = { projectId: project.id, runId: run.id };
    job.inspectingRecovery = row.id;
    try {
      const { proposals } = await verification.list(ids);
      const draft = proposals.find(item => item.id === state.proposalId);
      if (!stillCurrent() || !settledDevelopmentFailure(run, draft, executions, admission, row.id)) return false;
      const deletion = approvedIntegrationBrowserDelete(row, draft, run, failedIntegration);
      if (!hasReviewBlocker && !canCarryAdvice && !deletion) return false;
      const evidence = await planned.inspectRetryEvidence({ ...ids, executionId: row.id }, { assertAccess: () => {
        if (!stillCurrent()) return false;
        dispatchGuard();
        return true;
      } });
      if (!stillCurrent() || evidence.executionId !== row.id || evidence.manifestHash !== draft.manifestHash) return false;
      if (Object.hasOwn(evidence, 'restoredScope')) {
        const restored = evidence.restoredScope;
        if (!restored?.completedTaskIds?.length || evidence.reviewedExecutionId !== restored.executionId) return false;
        const { executionId, taskId } = restored;
        const originalScope = JSON.stringify(['task_review', taskId]);
        const scope = JSON.stringify(['review_restore', taskId, executionId]);
        if (!history.some(item => item.executionId === executionId && item.scope === originalScope) || history.some(item => item.scope === scope)) return false;
        dispatchGuard();
        await publish(project, run, { status: 'running', stage: 'coding', executionId: null, candidateCommit: null,
          developmentRetry: { executionId: row.id, planRevision: run.planRevision, proposalId: draft.id, revision: draft.revision,
            preserveCompleted: true, restoreScope: { executionId, taskId } },
          savedDefinitionResume: null, automaticDevelopmentRepairs: [...history, { executionId: row.id, scope }],
          message: '已核对原先通过的依赖，回到原失败任务继续修复。' });
        return true;
      }
      const target = automaticDevelopmentRepair(evidence, row, history, draft, run)
        ?? (fallbackAvailable && !fromSavedFailure ? automaticBrowserDeleteRepair(evidence, row, deletion, history) : null);
      if (!target) return false;
      if (provenOwnerRepair(target) ? !ownerAvailable : taskReviewRepair(target) ? !canResolveTaskReview : fromSavedFailure || !fallbackAvailable) return false;
      dispatchGuard();
      const { scope, advice, message = '独立审查定位到上游任务的阻塞项，正在按原批准清单继续修复和复验。' } = target;
      const repairAdvice = advice && { ...advice, executionId: row.id, planRevision: run.planRevision,
        manifestHash: draft.manifestHash, updatedAt: state.updatedAt };
      await publish(project, run, { status: 'running', stage: 'coding', executionId: null, candidateCommit: null,
        developmentRetry: { executionId: row.id, planRevision: run.planRevision, proposalId: draft.id, revision: draft.revision,
          ...(row.candidateRevalidation || provenOwnerRepair(target) || taskReviewRepair(target) ? { preserveCompleted: true } : {}),
          ...(repairAdvice ? { repairAdvice } : {}) },
        savedDefinitionResume: null,
        automaticDevelopmentRepairs: [...history, { executionId: row.id, scope }], message });
      return true;
    } catch (error) {
      // No model request has started. A stale or unverifiable repair route
      // leaves the exact original failure available to the workbench.
      if (stillCurrent() && ![403, 409].includes(error?.status)) throw error;
      return false;
    } finally {
      if (job.inspectingRecovery === row.id) delete job.inspectingRecovery;
    }
  }

  function automaticDevelopmentRepair(evidence, row, history, draft, run) {
    const blockers = evidence.integrationReviewBlockers ?? [];
    const carried = evidence.carriedTaskRepairAdvice ?? [];
    if (blockers.length === 1 && carried.length === 0) {
      const { reviewIssueId, reviewCandidateCommit, eligibleAncestors, file, line, ownerProof, reviewMessage } = blockers[0];
      if (eligibleAncestors.length !== 1 || ownerProof === 'unresolved') return null;
      const [{ taskId, candidateCommit }] = eligibleAncestors;
      const source = evidence.tasks.find(item => item.taskId === taskId);
      const proven = ownerProof === 'git_review_line';
      const scope = JSON.stringify(proven ? ['review_owner', taskId, reviewIssueId] : ['review', taskId, file]);
      if (source?.reason !== 'verified' || source.sourceExecutionId !== row.id || source.candidateCommit !== candidateCommit
        || !COMMIT.test(reviewCandidateCommit) || !COMMIT.test(candidateCommit) || history.some(item => item.scope === scope)) return null;
      const specific = typeof reviewMessage === 'string' && reviewMessage.length ? ` ${reviewMessage}` : '';
      return { scope, advice: { taskId, candidateCommit, reviewIssueId, reviewCandidateCommit,
        message: `独立集成审查在 ${file} 第 ${line} 行记录了阻塞。${specific} 请保留已通过的业务并按原清单复验。`.slice(0, 360).toWellFormed() } };
    }
    if (blockers.length === 0 && carried.length === 1) {
      const [{ taskId, reviewIssueId }] = carried;
      const scope = JSON.stringify(['carried_review', taskId, reviewIssueId]);
      if (!history.some(item => item.scope === scope)) return { scope };
    }
    if (blockers.length || carried.length) return null;
    const failedTasks = row.tasks?.filter(task => task.status === 'failed') ?? [];
    const [task] = failedTasks;
    if (failedTasks.length !== 1 || !COMMIT.test(task.candidateCommit ?? '')) return null;
    const source = evidence.tasks.find(item => item.taskId === task.id);
    if (source?.reason !== 'verified' || source.sourceExecutionId !== row.id || source.historicalTaskStatus !== 'failed'
      || source.replayAvailable !== false || !Number.isSafeInteger(source.fileCount) || source.fileCount < 1
      || source.candidateCommit !== task.candidateCommit) return null;
    if (row.candidateRevalidation && task.failureClassification?.route === 'coding_repair') {
      const checkIds = task.failureClassification.checkIds;
      if (!checkIds?.length || !isDeepStrictEqual([...checkIds].sort(), [...(source.functionalFailureCheckIds ?? [])].sort())) return null;
      const scope = JSON.stringify(['candidate_business', task.id, [...checkIds].sort()]);
      if (!history.some(item => item.scope === scope)) return { scope,
        message: '同候选实测确认业务结果不符，仅将该任务交内部开发增量返工；保留其他已通过任务，仍受原授权剩余额度约束。' };
      return null;
    }
    if (row.workflow?.stage === 'review') {
      const ids = source.reviewBlockingIssueIds;
      const visibleOpen = task.checks?.issues?.filter(issue => issue.status === 'open' && issue.severity === 'blocking').map(issue => issue.id).sort();
      const scope = JSON.stringify(['task_review', task.id]);
      if (source.reviewContinuationAvailable !== true || task.checks?.review !== 'completed' || !Array.isArray(ids) || !ids.length
        || !isDeepStrictEqual([...ids].sort(), visibleOpen) || history.some(item => item.scope === scope)) return null;
      return { scope, message: '已核对原审查的全部阻塞项，正在同一任务内继续修复，并按原问题编号复核。' };
    }
    if (row.workflow?.stage !== 'testing') return null;

    const { action, taskId, checkId } = row.failureHelp ?? {};
    const repairable = action === 'retry' && ['verification_failed', 'retry_exhausted'].includes(task?.errorCode)
      || action === 'inspect' && task?.errorCode === 'rework_no_progress';
    const stepId = typeof checkId === 'string' && /^BROWSER-(?:DESKTOP|MOBILE)-([A-Za-z0-9_-]{1,128})$/u.exec(checkId)?.[1];
    if (task.id !== taskId || !repairable || !stepId || !run.tasks.some(child => child.dependsOn.includes(taskId)
        && row.tasks.some(item => item.id === child.id && item.status === 'pending'))) return null;

    const scope = JSON.stringify(['browser', taskId]);
    if (history.some(item => item.scope === scope)) return null;
    const selected = draft.proposal.taskScopes?.find(item => item.taskId === taskId);
    const check = task.checks?.browser?.find(item => item.id === checkId && item.passed === false);
    const verifiedScopedCheck = source?.browserFailureCheckIds?.includes(checkId);
    if (!selected || !verifiedScopedCheck && (!selected.browserStepIds.includes(stepId) || task.errorCode === 'retry_exhausted')
      || !check || source.diagnosisCommit !== task.candidateCommit) return null;

    const approvedCheck = browserScenarioChecks(draft.proposal.browser).find(item => item.id === checkId);
    if (!approvedCheck || !isDeepStrictEqual(check.expected, approvedCheck.expected)) return null;
    return { scope, message: '已核对浏览器失败与原候选源码，正在按原批准清单继续修复和复验。' };
  }

  function lateDevelopmentDelivery(run, state, draft, row, historicalUsageUncertainty) {
    if (state.status !== 'interrupted' || !['coding', 'testing'].includes(state.stage)
      || !state.executionId || !state.proposalId || state.pendingDispatch || state.developmentRetry
      || run.status !== 'succeeded' || !run.planRevision || run.approvals?.plan?.revision !== run.planRevision
      || draft?.current !== true || draft.approved !== true || draft.status !== 'approved' || !draft.revision
      || !matches(planBinding(run), draft.binding)) return null;
    // The execution service derives canDownload only from its current, verified delivery evidence.
    if (row?.status !== 'accepted' || row.current !== true || row.active !== false || row.accepted !== true
      || row.proposalId !== draft.id || row.revision !== draft.revision || !matches(draft.binding, row.binding)
      || row.actions?.canDownload !== true || typeof row.candidateCommit !== 'string' || !COMMIT.test(row.candidateCommit)) return null;
    return { stage: 'delivery', status: 'completed', candidateCommit: row.candidateCommit,
      usageUncertain: historicalUsageUncertainty, message: DELIVERY_MESSAGE };
  }

  function canReplaceDevelopment(executions, previous, run) {
    if (executions.some(row => row.active || row.current)) return false;
    if (!previous.executionId) return executions.every(row => ['failed', 'accepted'].includes(row.status)
      && row.binding?.planRevision && row.binding.planRevision !== run.planRevision);
    const old = executions.find(row => row.id === previous.executionId);
    return !!(old?.binding?.planRevision && old.binding.planRevision !== run.planRevision && ['failed', 'accepted'].includes(old.status));
  }

  function engineeringRepairIssue(run, proposals, executions, { allowExpiredWindow = false } = {}) {
    const state = run.automaticDelivery;
    if (state.stage !== 'verification' || state.executionId || state.pendingDispatch || state.usageUncertain || executions.length
      || proposals.some(row => UNSETTLED.has(row.status) || row.status === 'reconciliation_required')
      || proposals.some(row => usableDefinition(row, run))
      || !proposals.some(row => row.id === state.proposalId && ['failed', 'timed_out'].includes(row.status) && matches(planBinding(run), row.binding))
      || orchestrator.engineeringRemaining(run) === 0 || !allowExpiredWindow && orchestrator.engineeringTimeRemaining(run) <= 0) return '';
    return orchestrator.automaticEngineeringRepairIssue?.(run) || '';
  }

  function canCheckSavedEngineeringHandoff(run) {
    const state = run.automaticDelivery;
    return state?.stage === 'verification' && state.verificationConsent === 'usage' && !state.executionId
      && !state.pendingDispatch && !state.proposalId && !state.usageUncertain
      && !run.decisions?.some(item => item.action === 'repair_automatic_engineering' && item.revision === run.planRevision)
      && Boolean(orchestrator.automaticEngineeringRepairIssue?.(run));
  }

  async function savedEngineeringHandoff(project, run, proposals, executions) {
    return canCheckSavedEngineeringHandoff(run) && !proposals.length && !executions.length
      && Boolean((await orchestrator.findSavedEngineeringDraft(project, run)).chosen);
  }

  async function resumePlanning(project, run, failed, action) {
    if (failed?.history?.at(-1)?.code !== 'service_restart') return false;
    const engineering = ENGINEERING.has(failed.id) && !run.engineeringPlan;
    const attempts = failed.id === 'spec' ? run.specificationHistory : engineering ? run.engineeringHistory : null;
    const attempt = attempts?.at(-1);
    if (attempt && failed.startedAt && attempt.startedAt >= failed.startedAt && attempt.requestState !== 'not_started') {
      // A completed response can be reused, but a lost or invalid response is
      // not a reason to silently charge again after a restart.
      if (attempt.requestState !== 'settled' || attempt.receiptState !== 'saved') {
        await publish(project, run, { status: 'interrupted', usageUncertain: attempt.requestState !== 'settled',
          message: attempt.requestState !== 'settled' ? '规划请求是否结束及用量待核对，未再次发送。' : '没有可继续核验的已保存规划响应，请查看本次用量与阶段记录。' });
        return true;
      }
      await action(engineering ? { action: 'revalidate_engineering' } : { action: 'revalidate_spec', attemptId: attempt.id });
    } else await action({ action: 'retry', stageId: failed.id });
    return true;
  }

  function planningCheckpoint(run) {
    if (run.status === 'paused') return { stage: run.approvals?.spec ? 'plan' : 'spec', operation: { action: 'resume' } };
    if (run.status !== 'failed') return null;
    const failed = run.stages.find(item => item.status === 'failed');
    if (!failed) return null;
    const stage = ['intake', 'spec'].includes(failed.id) ? 'spec' : 'plan';
    const engineering = ENGINEERING.has(failed.id) && !run.engineeringPlan;
    const attempt = (failed.id === 'spec' ? run.specificationHistory : engineering ? run.engineeringHistory : null)?.at(-1);
    const key = contentRevision({ failed: failed.id, history: failed.history?.at(-1) ?? null, attemptId: attempt?.id ?? null,
      attemptStatus: attempt?.status ?? null, requestState: attempt?.requestState ?? null, receiptState: attempt?.receiptState ?? null });
    return { stage, key, failed, engineering, attempt };
  }

  async function planningRecovery(project, run) {
    const state = run.automaticDelivery;
    if (!state || !['failed', 'stopped', 'interrupted'].includes(state.status) || !['spec', 'spec-approval', 'plan', 'plan-approval'].includes(state.stage)
      || state.pendingDispatch || state.proposalId || state.executionId || state.usageUncertain || jobs.has(project.id)
      || orchestrator.sourceSuperseded(project, run) || orchestrator.hasSpecificationWork(project.id) || hasUnresolvedMeetingRequests(run)) return null;
    const checkpoint = planningCheckpoint(run);
    if (!checkpoint) return null;
    const { stage, key, failed, engineering, attempt } = checkpoint;
    const descriptor = { stage, requiresModelApproval: true, key: key ?? 'paused' };
    if (checkpoint.operation) return { ...descriptor, operation: checkpoint.operation };
    if (INCOMPLETE_SOURCE.has(attempt?.reason)) return null;
    if (attempt && ['settled', 'not_started'].includes(attempt.requestState) === false) return null;
    if (attempt?.receiptState === 'saved' && attempt.requestState === 'settled') {
      if (failed.id === 'spec' && (await orchestrator.describeRun(project, run)).specificationFailure?.canRevalidate) {
        return { ...descriptor, operation: { action: 'revalidate_spec', attemptId: attempt.id } };
      }
      if (engineering && (await orchestrator.findSavedEngineeringDraft(project, run)).chosen) {
        return { ...descriptor, operation: { action: 'revalidate_engineering' } };
      }
    }
    if (failed.id === 'spec' && orchestrator.specificationRemaining(run) === 0
      || engineering && (orchestrator.engineeringRemaining(run) === 0 || orchestrator.engineeringTimeRemaining(run) <= 0)) return null;
    return { ...descriptor, operation: { action: 'retry', stageId: failed.id } };
  }

  async function reviewSpecification(project, run, action) {
    if (hasUnresolvedMeetingRequests(run)) {
      return publish(project, run, { status: 'interrupted', usageUncertain: true,
        specificationReviewStop: 'requests_unresolved', message: SPECIFICATION_REQUESTS_UNRESOLVED });
    }
    const round = currentMeeting(run);
    if (!round || round.binding.specRevision !== run.specRevision) {
      await publish(project, run, { status: 'running', stage: 'spec', message: '正在发起当前规格的多 Agent 评审。' });
      return action({ action: 'start_spec_meeting', revision: run.specRevision, scenario: 'model_review' });
    }
    if (round.kind !== 'model_review') throw new HttpError(409, '自动交付需要真实模型评审。');
    const input = { revision: run.specRevision, roundId: round.id };
    if (round.clarificationLimitReached || round.status === 'awaiting_decision' && hasUserClarification(run)) {
      throw new HttpError(409, round.clarificationLimitReached || CLARIFICATION_LIMIT);
    }
    if (round.status === 'awaiting_decision') {
      return publish(project, run, { status: 'needs_clarification', stage: 'spec',
        message: '仍有会改变首版范围、权限或关键业务结果的选择需要确认，提交答复后自动重审。' });
    }
    if (round.status === 'blocked') {
      if (canRecheckStageChecklist(run)) {
        await publish(project, run, { status: 'running', stage: 'spec', message: '正在按当前规格重新核对阶段清单定义。' });
        return action({ action: 'advance_spec_meeting', ...input });
      }
      if (round.nodes.find(node => node.status !== 'passed')?.id === 'checklist') {
        if (getStageChecklistRepair(run)) {
          await publish(project, run, { status: 'running', stage: 'spec', message: '正在按当前阻塞意见定点修订阶段清单。' });
          return action({ action: 'repair_spec_checklist', ...input });
        }
        const lastRepair = round.checklistRepairAttempts?.at(-1);
        return publish(project, run, { status: 'failed', stage: 'spec', specificationReviewStop: 'checklist_definition',
          message: lastRepair?.unresolvedFindings?.length
            ? '阶段清单仍有阻塞意见，请查看返工记录中的未解决原因。' : SPECIFICATION_CHECKLIST_UNCHANGED });
      }
      const latest = run.specReview.repairAttempts?.at(-1);
      if (latest?.roundId === round.id && (latest.status === 'no_change' || latest.status === 'failed' && !latest.retryable)) {
        throw new HttpError(409, latest.message);
      }
      await publish(project, run, { status: 'running', stage: 'spec', message: '规格有阻塞意见，正在修订受影响条款并准备同版复核。' });
      return action({ action: 'repair_spec_meeting', ...input });
    }
    if (['in_progress', 'waiting'].includes(round.status)) {
      const matchingNode = round.nodes.find(node => node.status !== 'passed');
      if (round.status === 'waiting') {
        const attempts = matchingNode?.attempts ?? [];
        const latest = attempts.at(-1);
        if (!latest?.retryable || attempts.slice(-MAX_REVIEW_WAIT_ATTEMPTS).every(attempt => attempt.retryable)
          && attempts.length >= MAX_REVIEW_WAIT_ATTEMPTS) {
          throw new HttpError(409, latest?.reason || '规格评审缺少有效回执，请查看等待节点和模型服务记录。');
        }
      }
      await publish(project, run, { status: 'running', stage: 'spec',
        message: round.number > 1 ? '正在同版复核修订后的规格和历史阻塞意见。' : '正在核对规格来源、专业提案及独立评审回执。' });
      return action({ action: 'advance_spec_meeting', ...input });
    }
    if (round.status !== 'awaiting_confirmation') throw new HttpError(409, '规格评审需要核对当前版本才能继续。');
    await publish(project, run, { status: 'running', stage: 'spec-approval', message: '规格评审通过，正在核对同版联合包。' });
    await action({ action: 'approve_spec', revision: run.specRevision, meetingRevision: round.bundleRevision, feedback: APPROVAL });
    return publish(project, run, { stage: 'plan', message: '正在编排架构和开发任务。' });
  }

  function canResumeSpecificationReview(run) {
    const state = run.automaticDelivery;
    if (!state || state.stage !== 'spec' || state.verificationConsent !== 'usage'
      || state.stopRequestedAt || state.pendingDispatch || state.proposalId || state.executionId
      || run.status !== 'awaiting_spec' || run.specReview?.required !== true || hasUnresolvedMeetingRequests(run)) return false;
    const round = currentMeeting(run);
    if (round?.kind !== 'model_review' || round.binding.specRevision !== run.specRevision) return false;
    if (state.status === 'failed' && (state.specificationReviewStop === 'checklist_definition' || state.message === SPECIFICATION_CHECKLIST_UNCHANGED)) {
      return round.status === 'blocked' && (canRecheckStageChecklist(run) || !!getStageChecklistRepair(run));
    }
    if (state.status !== 'interrupted' || (state.specificationReviewStop !== 'requests_unresolved' && state.message !== SPECIFICATION_REQUESTS_UNRESOLVED)) return false;
    if (round.status === 'blocked' && round.nodes.find(node => node.status !== 'passed')?.id === 'checklist') {
      return canRecheckStageChecklist(run) || !!getStageChecklistRepair(run);
    }
    return ['in_progress', 'waiting', 'awaiting_confirmation', 'blocked'].includes(round.status);
  }

  function canResumeOwnedReview(run) {
    const state = run.automaticDelivery;
    if (!(state?.status === 'failed' && state.verificationConsent === 'usage'
      && state.executionId && state.proposalId && !state.stopRequestedAt && !state.usageUncertain
      && !state.pendingDispatch && !state.developmentRetry && run.status === 'succeeded'
      && run.approvals?.plan?.revision === run.planRevision)) return false;
    const routed = (state.automaticDevelopmentRepairs ?? []).findLast(provenOwnerRepair);
    return state.stage === 'testing'
      || state.stage === 'coding' && routed && !routed.preparationRecovery;
  }

  async function recoverUnsentOwnedReview(job, project, run, row, executions, admission) {
    const state = run.automaticDelivery, history = state.automaticDevelopmentRepairs ?? [];
    const transfer = history.findLast(provenOwnerRepair);
    if (!transfer || transfer.preparationRecovery || !hasVerifiedUnsentDevelopment(row)
      || typeof planned.inspectRetryEvidence !== 'function') return false;
    const source = executions.find(item => item.id === transfer.executionId);
    if (!source?.current || source.status !== 'failed' || !matches(planBinding(run), source.binding)) return false;
    const ids = { projectId: project.id, runId: run.id };
    const stillCurrent = () => {
      const saved = store.getPersistedRunSnapshot(project.id, run.id);
      return !closing && jobs.get(project.id) === job && run.automaticDelivery === state
        && saved.automaticDelivery?.updatedAt === state.updatedAt && matches(planBinding(saved), planBinding(run))
        && !orchestrator.sourceSuperseded(project, run);
    };
    const assertAccess = () => {
      if (!stillCurrent()) return false;
      assertDispatch(run, { recoveringDevelopment: true });
      return true;
    };
    if (!assertAccess()) return false;
    const { proposals } = await verification.list(ids);
    const draft = proposals.find(item => item.id === state.proposalId);
    if (!assertAccess() || !settledDevelopmentFailure(run, draft, executions, admission, row.id)) return false;
    const evidence = await planned.inspectRetryEvidence({ ...ids, executionId: row.id }, { assertAccess });
    if (!assertAccess() || evidence.executionId !== row.id || evidence.reviewedExecutionId !== source.id || evidence.manifestHash !== draft.manifestHash) return false;
    const target = automaticDevelopmentRepair(evidence, source, history.filter(item => item !== transfer), draft, run);
    if (target?.scope !== transfer.scope || !target.advice) return false;
    const repairAdvice = { ...target.advice, executionId: source.id, planRevision: run.planRevision, manifestHash: draft.manifestHash, updatedAt: state.updatedAt };
    await publish(project, run, { status: 'running', stage: 'coding', executionId: null, candidateCommit: null,
      developmentRetry: { executionId: row.id, planRevision: run.planRevision, proposalId: draft.id, revision: draft.revision, repairAdvice, preserveCompleted: true },
      automaticDevelopmentRepairs: history.map(item => item === transfer ? { ...item, preparationRecovery: row.id } : item),
      message: '已核对上次准备未启动 Worker 或调用模型，继续派发原定点返工。' });
    return true;
  }

  async function advance(job) {
    const { project, run } = store.getRun(job.projectId, job.runId);
    const saved = store.getPersistedRunSnapshot(job.projectId, job.runId);
    if (orchestrator.sourceSuperseded(project, run)) throw new HttpError(409, '项目需求已换版，旧自动运行已结束。');
    if (job.recoverOwnedReview) {
      job.recoverOwnedReview = false;
      if (!canResumeOwnedReview(run)) return;
      const { executions, capabilities } = await planned.list({ projectId: project.id, runId: run.id });
      const row = executions.find(item => item.id === run.automaticDelivery.executionId);
      if (row && run.automaticDelivery.stage === 'coding') return recoverUnsentOwnedReview(job, project, run, row, executions, capabilities);
      if (row) return recoverSettledDevelopment(job, project, run, row, executions, capabilities, { fromSavedFailure: true });
      return;
    }
    if (run.automaticDelivery.status === 'stop_requested') {
      await job.stopRequest;
      if (run.automaticDelivery.status === 'stop_requested') return finishStop(project, run);
      return;
    }
    if (run.automaticDelivery.checklistRecovery && await continueChecklistRepair(project, run)) return;
    if (run.automaticDelivery.executionId) return observeExecution(job, project, run);
    if (run.automaticDelivery.pendingDispatch) return reconcileDispatch(project, run);
    if (!job.subject) {
      if (run.automaticDelivery.stage === 'verification' && run.automaticDelivery.proposalId) {
        const { proposals } = await verification.list({ projectId: project.id, runId: run.id });
        const row = proposals.find(row => row.id === run.automaticDelivery.proposalId && row.status === 'reconciliation_required');
        if (row) return interruptVerification(project, run, row, proposals);
      }
      const unknown = orchestrator.hasSpecificationWork(project.id) || hasUncertainMeetingRequests(run)
        || run.automaticDelivery.stage === 'coding' && !run.automaticDelivery.developmentRetry;
      return publish(project, run, { status: 'interrupted', ...(unknown ? { usageUncertain: true } : {}),
        message: unknown ? '无法核对原请求、用量或继续授权，已停止自动派发。' : '无法核对本次继续授权或 Agent 设置，历史已保留，请重新核对。' });
    }
    // Planner stages and user answers may still be committing their checkpoint.
    if (saved.status !== run.status || orchestrator.projectActions.has(project.id)) return;
    const action = input => orchestrator.action(project.id, run.id, input, { automatic: true, assertAccess: () => assertDispatch(run),
      assertMeetingReceiptAccess: () => assertDispatch(run, { settlingMeeting: true }) });
    const recoveryIntent = run.automaticDelivery.planningRecovery;
    if (recoveryIntent) {
      const checkpoint = planningCheckpoint(run);
      // The planner action may have committed before the service stopped.
      if (checkpoint && (checkpoint.key ?? 'paused') === recoveryIntent.key) {
        await action(recoveryIntent.operation);
      }
      await publish(project, run, { planningRecovery: null });
      return;
    }
    const repairFrom = run.automaticDelivery.engineeringRepairFrom;
    if (repairFrom) {
      if (run.planRevision !== repairFrom && run.revisionHistory.plan.some(entry => entry.revision === repairFrom)) {
        return publish(project, run, { stage: 'plan', engineeringRepairFrom: null, message: '正在重新编排当前规格的工程计划。' });
      }
      if (run.status !== 'succeeded' || run.planRevision !== repairFrom) throw new HttpError(409, '原工程计划版本已变化，未重复派发。');
      await checkProject(project.id);
      const ids = { projectId: project.id, runId: run.id };
      const [{ proposals }, { executions }] = await Promise.all([verification.list(ids), planned.list(ids)]);
      const savedOnly = await savedEngineeringHandoff(project, run, proposals, executions);
      if (!savedOnly && !engineeringRepairIssue(run, proposals, executions)) throw new HttpError(409, '原工程修复条件或可用预算已变化，未请求模型。');
      return action({ action: 'repair_automatic_engineering', revision: repairFrom, ...(savedOnly ? { savedOnly: true } : {}) });
    }
    if (run.status === 'running') {
      const stage = run.approvals.plan ? 'plan-approval' : run.approvals.spec ? 'plan' : 'spec';
      const message = stage === 'spec' ? '正在整理需求和设计规格。'
        : stage === 'plan' ? '正在编排架构和开发任务。' : '正在固定已校验的开发计划。';
      return publish(project, run, { status: 'running', stage, message });
    }
    if (orchestrator.state(run).driving || orchestrator.state(run).active.size) return;
    if (orchestrator.hasSpecificationWork(project.id)) {
      return publish(project, run, { status: 'interrupted', usageUncertain: true, message: '规划请求或回执待核对，模型用量可能未知。已停止后续派发。' });
    }
    if (run.status === 'awaiting_spec') {
      const clarification = run.spec?.clarificationRequired || run.specQuestions?.some(item => item.blocking && !item.answer.trim());
      if (clarification && usesExplicitScope(run) && hasUserClarification(run)) throw new HttpError(409, CLARIFICATION_LIMIT);
      if (clarification && orchestrator.specificationRemaining(run) === 0) throw new HttpError(409, '规格调用次数已用尽。请补充需求后重新启动。');
      if (clarification) return publish(project, run, { status: 'needs_clarification', stage: 'spec', message: '有业务问题需要补充，提交答复后会自动继续。' });
      if (run.specReview?.required) return reviewSpecification(project, run, action);
      await publish(project, run, { status: 'running', stage: 'spec-approval', message: '正在核对并确认规格版本。' });
      await action({ action: 'approve_spec', revision: run.specRevision, feedback: APPROVAL });
      return publish(project, run, { stage: 'plan', message: '正在编排架构和开发任务。' });
    }
    if (run.status === 'awaiting_review') {
      await publish(project, run, { status: 'running', stage: 'plan-approval', message: '正在核对并确认计划版本。' });
      await action({ action: 'approve_plan', revision: run.planRevision, specRevision: run.specRevision, feedback: APPROVAL });
      return;
    }
    if (run.status === 'succeeded') {
      if (run.automaticDelivery.stage === 'plan-approval') await publish(project, run, { status: 'running', stage: 'verification', message: '正在准备独立验收清单。' });
      assertDispatch(run);
      if (run.automaticDelivery.developmentRetry) return continueDevelopmentRepair(job, project, run);
      return prepareVerification(job, project, run);
    }
    if (run.status === 'failed') {
      const failed = run.stages.find(item => item.status === 'failed');
      if (await resumePlanning(project, run, failed, action)) return;
      if (failed?.id === 'spec') {
        const attempt = run.specificationHistory?.at(-1);
        if (INCOMPLETE_SOURCE.has(attempt?.reason) && orchestrator.specificationRemaining(run) !== 0) {
          if (usesExplicitScope(run) && hasUserClarification(run)) throw new HttpError(409, CLARIFICATION_LIMIT);
          return publish(project, run, { status: 'needs_clarification', stage: 'spec', message: '现有需求需要补充业务范围或验收条件，提交答复后会自动继续。' });
        }
        if (attempt?.requestState === 'settled' && REPAIRABLE_RESPONSE.has(attempt.code) && orchestrator.specificationRemaining(run) !== 0) {
          const described = await orchestrator.describeRun(project, run);
          const input = described.specificationFailure?.canRevalidate ? { action: 'revalidate_spec' } : { action: 'retry', stageId: 'spec' };
          if (input.action === 'revalidate_spec') input.attemptId = attempt.id;
          await action(input);
          return;
        }
      }
      return publish(project, run, { status: 'failed',
        stage: failed && ['intake', 'spec'].includes(failed.id) ? 'spec' : 'plan', message: failed?.error || '规划未能通过校验，请查看失败记录。' });
    }
    return publish(project, run, { status: 'interrupted', message: '规划已暂停或中断，请查看当前记录。' });
  }

  function schedule(job, delay = intervalMs) {
    if (closing) return;
    job.timer = setTimeout(() => {
      job.work = advance(job).catch(async error => {
        if (closing) return;
        const { project, run } = store.getRun(job.projectId, job.runId);
        if (!ACTIVE.has(run.automaticDelivery.status) || run.automaticDelivery.status === 'stop_requested') return;
        if (run.automaticDelivery.pendingDispatch) {
          try { await reconcileDispatch(project, run); }
          catch (cause) {
            await interruptDispatch(project, run);
            console.error('[automatic-delivery]', cause.message);
          }
          return;
        }
        await publish(project, run, { status: 'failed', message: error.status && error.status < 500 ? error.message : '自动运行出现服务错误，请查看服务端日志。' });
        if (!error.status || error.status >= 500) console.error('[automatic-delivery]', error.message);
      }).catch(error => console.error('[automatic-delivery]', error.message)).finally(() => {
        job.work = null;
        const live = store.projects.get(job.projectId)?.runs.find(item => item.id === job.runId);
        const nextDelay = job.nextObservationDelay;
        delete job.nextObservationDelay;
        if (ACTIVE.has(live?.automaticDelivery?.status)) schedule(job, nextDelay);
        else jobs.delete(job.projectId);
      });
    }, delay);
    job.timer.unref();
  }

  function owningJob(projectId) {
    const job = jobs.get(projectId);
    if (!job?.runId) return job;
    const live = store.projects.get(projectId)?.runs.find(run => run.id === job.runId);
    if (ACTIVE.has(live?.automaticDelivery?.status)) return job;
    const saved = store.getPersistedRunSnapshot(projectId, job.runId);
    return ACTIVE.has(saved.automaticDelivery?.status) ? job : undefined;
  }

  const controller = {
    available, readiness, assertDispatch,
    ownsProject: projectId => Boolean(owningJob(projectId)),
    ownsRun: (projectId, runId) => owningJob(projectId)?.runId === runId,
    async start(projectId, input, subject) {
      const consent = input.automaticDelivery;
      if (input.mode !== 'model' || input.failOnceStage || !consent || Object.keys(consent).length !== 1 || consent.modelUsageConfirmed !== true) {
        throw new HttpError(400, '自动交付需要模型模式及本次用量确认。');
      }
      const readinessState = readiness();
      if (!readinessState.ready) throw new HttpError(409, readinessState.reason);
      if (jobs.has(projectId)) throw new HttpError(409, '该项目已有自动交付运行。');
      describeExecutionSubject(subject);
      const settingsRevision = getSettingsRevision();
      const authorizationId = randomUUID(), settingsFingerprint = getSettingsFingerprint(authorizationId);
      const job = { projectId, subject, settingsFingerprint };
      jobs.set(projectId, job);
      try {
        await checkProject(projectId);
        describeExecutionSubject(subject);
        preflight();
        if (settingsRevision !== getSettingsRevision()) throw new HttpError(409, 'Agent 服务配置已变化，请核对后重新启动。');
        if (input.specificationReview === 'required') {
          try { orchestrator.specificationMeetingModels(); }
          catch (error) { throw new HttpError(409, error.message || '规格评审模型尚未配置齐全。'); }
        }
        const automaticDelivery = { status: 'queued', stage: 'spec', message: '已授权自动运行，等待整理规格。', authorizationId, settingsRevision, updatedAt: new Date().toISOString(),
          verificationConsent: 'usage', ...(sealArchive ? { archiveRequired: true } : {}) };
        const run = await orchestrator.createRun(projectId, input, { automaticDelivery, budget: AUTOMATIC_BUDGET,
          saveAuthorization: run => saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint) });
        job.runId = run.id;
        schedule(job, 0);
        return run;
      } catch (error) {
        jobs.delete(projectId);
        throw error;
      }
    },
    async retryStageChecklist(projectId, runId, input, subject) {
      if (input.modelUsageConfirmed !== true) throw new HttpError(400, '请确认同版规格的修复清单复验及后续开发用量。');
      const { project, run } = store.getRun(projectId, runId), previous = run.automaticDelivery;
      const matches = value => value.specRevision === input.specRevision && currentMeeting(value)?.id === input.roundId
        && value.automaticDelivery?.updatedAt === input.updatedAt;
      if (!canReturnToStageChecklist(project, run) || !matches(run)) throw new HttpError(409, '当前规格阶段清单或原运行状态已变化。');
      const ready = readiness();
      if (!ready.ready) throw new HttpError(409, ready.reason);
      describeExecutionSubject(subject);
      const settingsRevision = getSettingsRevision(), authorizationId = randomUUID(), settingsFingerprint = getSettingsFingerprint(authorizationId);
      const job = { projectId, runId, subject, settingsFingerprint };
      jobs.set(projectId, job);
      try {
        await checkProject(projectId);
        const saved = store.getPersistedRunSnapshot(projectId, runId);
        describeExecutionSubject(subject);
        if (closing || settingsRevision !== getSettingsRevision() || !matches(saved) || saved.automaticDelivery.status !== 'failed'
          || !canRecheckStageChecklist(saved) || hasUnresolvedMeetingRequests(saved) || orchestrator.sourceSuperseded(project, saved)) {
          throw new HttpError(409, '当前规格阶段清单、回执或 Agent 配置已变化。');
        }
        await saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint);
        await publish(project, run, { status: 'running', authorizationId, settingsRevision,
          stage: previous.stage, message: '正在复验已修正的阶段清单定义，保留原规格及已通过的评审。' });
        schedule(job, 0);
        return status(project, run);
      } catch (error) {
        jobs.delete(projectId);
        throw error;
      }
    },
    async retryFromFailure(projectId, runId, input, subject) {
      describeExecutionSubject(subject);
      if (typeof input.revision !== 'string' || !HASH.test(input.revision) || typeof input.modelUsageConfirmed !== 'boolean') {
        throw new HttpError(400, '失败检查点或用量确认无效。');
      }
      const { project, run } = store.getRun(projectId, runId);
      const snapshot = store.getPersistedRunSnapshot(projectId, runId);
      const updatedAt = snapshot.automaticDelivery?.updatedAt;
      const { recovery: selected } = await status(project, run, { includeRecoveryInput: true });
      if (selected?.revision !== input.revision || run.automaticDelivery?.updatedAt !== updatedAt || !matches(planBinding(snapshot), planBinding(run))) {
        throw new HttpError(409, '失败检查点已变化，请刷新后继续。');
      }
      const modelUsageConfirmed = input.modelUsageConfirmed;
      if (selected.requiresModelApproval && !modelUsageConfirmed) throw new HttpError(400, '请确认从当前失败点继续的模型用量。');
      const args = selected.input;
      const base = { modelUsageConfirmed, updatedAt };
      switch (selected.action) {
        case 'stage_checklist':
          return controller.retryStageChecklist(projectId, runId, { ...base, ...args }, subject);
        case 'verification':
          return controller.retryVerification(projectId, runId, { ...base, planRevision: run.planRevision,
            ...(verificationContinuationModes.includes(args.mode) ? { mode: args.mode } : {}) }, subject, selected.verificationKey);
        case 'development':
          return controller.retryDevelopment(projectId, runId, { ...base, planRevision: run.planRevision, executionId: args.executionId }, subject);
        case 'planning':
          return claimPlanningRecovery(project, run, selected, subject);
        case 'delivery':
          if (args.binding) return claimArchiveRecovery(project, run, args);
          await retryArchive({ projectId, runId, ...args });
          return status(project, run);
      }
    },
    async retryVerification(projectId, runId, input, subject, expectedCheckpoint) {
      if (input.modelUsageConfirmed !== true) throw new HttpError(400, '请确认本次验收返工及后续开发的模型用量。');
      if (input.mode !== undefined && !verificationContinuationModes.includes(input.mode)) throw new HttpError(400, '验收恢复方式无效。');
      const ready = readiness();
      if (!ready.ready) throw new HttpError(409, ready.reason);
      const { project, run } = store.getRun(projectId, runId);
      const previous = run.automaticDelivery;
      const replacing = input.mode === REPLACE_INTERRUPTED_VERIFICATION;
      const resumable = replacing ? canReplaceInterruptedVerification(project, run) : canReturnToVerification(project, run);
      if (!resumable || input.planRevision !== run.planRevision || input.updatedAt !== previous.updatedAt) {
        throw new HttpError(409, '验收状态或已确认计划版本已变化，请刷新。');
      }
      describeExecutionSubject(subject);
      const settingsRevision = getSettingsRevision();
      const authorizationId = randomUUID(), settingsFingerprint = getSettingsFingerprint(authorizationId);
      const job = { projectId, runId, subject, settingsFingerprint };
      jobs.set(projectId, job);
      try {
        await checkProject(projectId, { replacingVerification: replacing });
        const ids = { projectId, runId };
        const [{ capabilities, proposals }, { executions }] = await Promise.all([verification.list(ids), planned.list(ids)]);
        if (expectedCheckpoint && verificationCheckpoint(run, proposals) !== expectedCheckpoint) {
          throw new HttpError(409, '可用验收清单已变化，请重新核对本次恢复。');
        }
        if (input.mode === REPAIR_FROZEN_CHECKLIST) {
          const execution = executions.find(item => item.id === previous.executionId);
          const target = frozenChecklistRepair(run, execution, executions, proposals);
          const latest = store.getPersistedRunSnapshot(projectId, runId);
          if (!target || closing || getSettingsRevision() !== settingsRevision || latest.automaticDelivery?.updatedAt !== input.updatedAt
            || latest.planRevision !== input.planRevision || orchestrator.sourceSuperseded(project, run)) {
            throw new HttpError(409, '原失败或可复验的清单修订已变化，未发起请求。');
          }
          await saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint);
          await enqueueChecklistRepair(project, run, target, { authorizationId, settingsRevision });
          schedule(job, 0);
          return status(project, run);
        }
        const repair = engineeringRepairIssue(run, proposals, executions, { allowExpiredWindow: input.mode === 'plan' });
        if (input.mode === 'plan' && !repair) throw new HttpError(409, '当前计划的工程修复条件或原预算已变化，未请求模型。');
        if (input.mode === undefined && repair) throw new HttpError(409, '当前工程计划仍缺可验收的定义，请确认修复计划后继续。');
        const graphBlocker = taskGraphBlocker(run);
        if (!repair && graphBlocker) throw new HttpError(409, graphBlocker);
        let usable = proposals.findLast(item => usableDefinition(item, run));
        const previousProposal = proposals.find(item => item.id === previous.proposalId && matches(planBinding(run), item.binding));
        const compilable = canCompileDefinition(previousProposal, run) ? previousProposal : null;
        if (input.mode === COMPILE_SAVED_VERIFICATION && (!compilable || repair)) throw new HttpError(409, '原验收清单的可编译状态已变化。');
        const latestModel = proposals.findLast(item => item.origin === 'model' && matches(planBinding(run), item.binding));
        if (!repair && !usable && !compilable && latestModel?.errorCode === DEPENDENCY_SCOPE_COVERAGE_ERROR) {
          const obstacle = await verificationObstacle(ids, latestModel, run.engineeringPlan?.proposal.views);
          throw new HttpError(409, obstacle?.reason ?? verificationServiceErrors[DEPENDENCY_SCOPE_COVERAGE_ERROR]);
        }
        if (!canReplaceDevelopment(executions, previous, run)) throw new HttpError(409, '当前计划已有开发尝试，不能从清单重复派发。');
        const replacement = replacing && capabilities.interruptedRepair;
        if (replacing && (replacement?.proposalId !== previousProposal?.id || !replacement?.repairOf)) {
          throw new HttpError(409, '原中断请求或用于修复的完整回执已变化，未请求模型。');
        }
        if (!replacing && !repair && !usable && !compilable && !capabilities.canPropose) {
          throw new HttpError(409, capabilities.reason || '请先保存通过校验的联合验收清单。');
        }
        const saved = store.getPersistedRunSnapshot(projectId, runId);
        describeExecutionSubject(subject);
        if (closing || settingsRevision !== getSettingsRevision() || saved.planRevision !== input.planRevision
          || saved.automaticDelivery?.updatedAt !== input.updatedAt || orchestrator.sourceSuperseded(project, run)) {
          throw new HttpError(409, '项目或 Agent 配置已变化，请刷新后继续。');
        }
        await saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint);
        if (!replacement && !repair && !usable && capabilities.canImportDefinition && previous.executionId && previous.proposalId && repairHttpDependencies) {
          const failed = executions.find(item => item.id === previous.executionId && item.status === 'failed' && item.active === false
            && item.proposalId === previous.proposalId && item.binding?.specRevision === run.specRevision);
          if (failed) {
            const fixed = await repairHttpDependencies(planBinding(run), previous.proposalId);
            describeExecutionSubject(subject);
            const latest = store.getPersistedRunSnapshot(projectId, runId);
            if (fixed && !closing && latest.planRevision === input.planRevision && latest.automaticDelivery?.updatedAt === input.updatedAt
              && settingsRevision === getSettingsRevision() && !orchestrator.sourceSuperseded(project, run)) {
              const imported = await verification.importDefinition({ ...ids, contractRevision: capabilities.contractRevision, ...fixed });
              if (usableDefinition(imported.proposal, run)) usable = imported.proposal;
            }
          }
        }
        if (replacement) {
          await publish(project, run, { status: 'running', stage: 'verification', authorizationId, settingsRevision,
            verificationConsent: 'usage', verificationContinuationFrom: replacement.proposalId,
            verificationInterruptedReplacement: replacement,
            message: '正在核对原诊断并接续清单修复。原请求用量待核对。' });
          schedule(job, 0);
          return status(project, run);
        }
        if (repair) {
          const renewedWindow = orchestrator.renewEngineeringRepairWindow?.(run) === true;
          await publish(project, run, { status: 'running', stage: 'verification', authorizationId, settingsRevision,
            engineeringRepairFrom: input.planRevision, verificationConsent: 'usage', savedDefinitionResume: null,
            message: renewedWindow ? '已按本次确认开启有界工程修复时限，调用额度和历史不重置。正在修复原计划。'
              : '正在按原规格和原预算修复工程计划，历史验收清单及用量保留。' });
          schedule(job, 0);
          return status(project, run);
        }
        if (compilable && (!usable || input.mode === COMPILE_SAVED_VERIFICATION)) {
          await publish(project, run, { status: 'running', stage: 'verification', authorizationId, settingsRevision, proposalId: compilable.id,
            verificationConsent: 'usage', verificationContinuationFrom: compilable.id,
            savedDefinitionResume: { id: compilable.id, revision: compilable.revision, planRevision: run.planRevision, compile: true },
            message: '正在核对原模型回执并补齐分任务验收，核对后继续开发。' });
          schedule(job, 0);
          return status(project, run);
        }
        await publish(project, run, { status: 'running', stage: 'verification', authorizationId, settingsRevision, proposalId: usable?.id ?? previousProposal?.id ?? null,
          verificationConsent: 'usage', verificationContinuationFrom: previous.proposalId ?? null,
          ...(previous.executionId ? { executionId: null, candidateCommit: null, archiveCheckpoint: null } : {}),
          ...(usable ? { message: '正在核对已保存的清单，随后进入开发。',
            savedDefinitionResume: { id: usable.id, revision: usable.revision, planRevision: run.planRevision } }
            : { message: '已保留确认过的规格和计划，正在继续准备验收清单。', savedDefinitionResume: null }) });
        schedule(job, 0);
        return status(project, run);
      } catch (error) {
        jobs.delete(projectId);
        throw error;
      }
    },
    async revalidateDevelopment(projectId, runId, input, subject) {
      const { project, run } = store.getRun(projectId, runId), state = run.automaticDelivery;
      const ids = { projectId, runId };
      describeExecutionSubject(subject);
      if (!state || run.planRevision !== input.planRevision || orchestrator.sourceSuperseded(project, run)) throw new HttpError(409, '当前运行或计划已变化。');
      if (state.candidateRevalidation?.executionId === input.executionId && state.executionId !== input.executionId) {
        const { executions } = await planned.list(ids), execution = executions.find(row => row.id === state.executionId);
        if (execution?.current && ['candidateCommit', 'manifestHash', 'validatorRevision'].every(key => state.candidateRevalidation[key] === input[key])) return { execution, duplicate: true };
        throw new HttpError(409, '已接续执行的版本或验证器不匹配。');
      }
      if (!['failed', 'interrupted'].includes(state.status) || state.executionId !== input.executionId || state.updatedAt !== input.updatedAt || jobs.has(projectId)) throw new HttpError(409, '原失败点已经变化或正在接续。');
      const authorization = await recoverAuthorization(run);
      if (!isDeepStrictEqual(describeExecutionSubject(authorization.subject), describeExecutionSubject(subject))) throw new HttpError(409, '原执行授权主体已变化。');
      const job = { ...ids, ...authorization }; jobs.set(projectId, job);
      try {
        await checkProject(projectId);
        const [{ proposals }, { executions, capabilities: admission }] = await Promise.all([verification.list(ids), planned.list(ids)]);
        const draft = proposals.find(row => row.id === state.proposalId), failed = settledDevelopmentFailure(run, draft, executions, admission, input.executionId);
        if (!failed || !failed.actions?.canRevalidateCandidate) throw new HttpError(409, '无法核对同版已结算失败，未派发复验。');
        const candidateRevalidation = Object.fromEntries(['candidateCommit', 'manifestHash', 'validatorRevision'].map(key => [key, input[key]]));
        await publish(project, run, { status: 'running', stage: 'testing', candidateRevalidation: { executionId: failed.id, ...candidateRevalidation },
          message: '沿用原授权核对同一候选，保留已通过任务；正在重新执行验收，不重做该候选编码。' });
        await dispatchDevelopment(job, project, run, { draft, admission, executions, repairedExecution: failed, retry: { candidateRevalidation } });
        schedule(job, 0);
        const next = (await planned.list(ids)).executions.find(row => row.id === run.automaticDelivery.executionId);
        return { execution: next };
      } catch (error) {
        jobs.delete(projectId);
        if (run.automaticDelivery.status === 'running') await publish(project, run, { status: 'interrupted', message: '同候选接续需要核对，请刷新原记录；不会自动重复派发。' });
        throw error;
      }
    },
    async retryDevelopment(projectId, runId, input, subject) {
      if (input.modelUsageConfirmed !== true) throw new HttpError(400, '请确认排查原开发失败后，本次同版重试的模型用量。');
      const { project, run } = store.getRun(projectId, runId);
      const savedFailure = value => value.status === 'succeeded' && value.planRevision === input.planRevision
        && ['failed', 'interrupted'].includes(value.automaticDelivery?.status) && value.automaticDelivery.updatedAt === input.updatedAt
        && value.automaticDelivery.executionId === input.executionId;
      if (!canRetryDevelopment(project, run) || !savedFailure(run)) throw new HttpError(409, '原失败开发或确认计划版本已变化，请刷新。');
      const ready = readiness();
      if (!ready.ready) throw new HttpError(409, ready.reason);
      describeExecutionSubject(subject);
      const settingsRevision = getSettingsRevision(), authorizationId = randomUUID(), settingsFingerprint = getSettingsFingerprint(authorizationId);
      const job = { projectId, runId, subject, settingsFingerprint };
      jobs.set(projectId, job);
      try {
        await checkProject(projectId);
        const ids = { projectId, runId };
        const [{ proposals }, { executions, capabilities }] = await Promise.all([verification.list(ids), planned.list(ids)]);
        const draft = proposals.find(item => item.id === run.automaticDelivery.proposalId);
        const failed = settledDevelopmentFailure(run, draft, executions, capabilities, input.executionId);
        const retainedUncertainty = hasRetainedVerificationUncertainty(proposals) || executions.some(hasRetainedDevelopmentUsage);
        if (!failed || taskGraphBlocker(run) || run.automaticDelivery.status === 'failed' && run.automaticDelivery.usageUncertain
          && !retainedUncertainty && !hasVerifiedUnsentDevelopment(failed)) {
          throw new HttpError(409, '只有停止与用量均已核对、清单和冻结预算仍为同版的失败开发可以重试。');
        }
        const assertRetryAccess = () => {
          describeExecutionSubject(subject);
          return !closing && jobs.get(projectId) === job && settingsRevision === getSettingsRevision()
            && savedFailure(store.getPersistedRunSnapshot(projectId, runId)) && !orchestrator.sourceSuperseded(project, run);
        };
        if (!assertRetryAccess()) {
          throw new HttpError(409, '项目、失败记录或 Agent 配置已变化，未派发开发。');
        }
        let targeted;
        if (input.repairAdvice === undefined && typeof planned.inspectRetryEvidence === 'function') {
          const deletion = approvedIntegrationBrowserDelete(failed, draft, run, finalBrowserFailure(failed, run));
          if (deletion) {
            const evidence = await planned.inspectRetryEvidence({ ...ids, executionId: failed.id }, { assertAccess: assertRetryAccess });
            if (!assertRetryAccess()) throw new HttpError(409, '复核期间项目或已保存的失败记录已变化，未派发开发。');
            if (evidence.executionId === failed.id && evidence.manifestHash === draft.manifestHash) {
              targeted = automaticBrowserDeleteRepair(evidence, failed, deletion, []);
            }
          }
        }
        const rawAdvice = input.repairAdvice ?? targeted?.advice;
        const repairAdvice = rawAdvice === undefined ? null : planned.prepareTaskRepairAdvice({
          ...ids, executionId: failed.id, proposalId: draft.id, revision: draft.revision, manifestHash: draft.manifestHash,
          planRevision: input.planRevision, updatedAt: input.updatedAt, repairAdvice: rawAdvice });
        const repairHistory = run.automaticDelivery.automaticDevelopmentRepairs ?? [];
        await saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint);
        await publish(project, run, { status: 'running', stage: 'coding', authorizationId, settingsRevision,
          executionId: null, candidateCommit: null, usageUncertain: retainedUncertainty,
          ...(sealArchive ? { archiveRequired: true } : {}),
          developmentRetry: { executionId: failed.id, planRevision: run.planRevision, proposalId: draft.id, revision: draft.revision, ...(repairAdvice ? { repairAdvice } : {}) },
          savedDefinitionResume: null,
          ...(targeted && !repairHistory.some(item => item.scope === targeted.scope)
            ? { automaticDevelopmentRepairs: [...repairHistory, { executionId: failed.id, scope: targeted.scope }] } : {}),
          message: targeted?.message ?? '已保留原失败开发与用量，正在核对同版清单及冻结预算后重试。' });
        schedule(job, 0);
        return status(project, run);
      } catch (error) {
        jobs.delete(projectId);
        throw error;
      }
    },
    async requestStop(projectId, runId, subject) {
      describeExecutionSubject(subject);
      const { project, run } = store.getRun(projectId, runId);
      const state = run.automaticDelivery, job = jobs.get(projectId);
      if (state?.stopRequestedAt && ['stop_requested', 'stopped'].includes(state.status)) {
        await job?.stopRequest;
        return status(project, run);
      }
      if (!canRequestStop(project, run)) throw new HttpError(409, '当前自动运行无法请求停止；开发已开始时可在研发记录中请求停止。');
      job.stopRequest = publish(project, run, { status: 'stop_requested', stopRequestedAt: new Date().toISOString(),
        message: '已请求停止自动推进，正在核对已开始的操作和用量。' }, { stopping: true });
      try { await job.stopRequest; }
      finally { job.stopRequest = null; }
      return status(project, run);
    },
    async init() {
      for (const project of store.projects.values()) {
        for (const run of project.runs) {
          const recoverHandoff = canResumeChecklistHandoff(run);
          // A later run supersedes a settled specification repair as the automatic restart target.
          const recoverSpecification = project.runs.at(-1) === run && canResumeSpecificationReview(run);
          const recoverOwnedReview = project.runs.at(-1) === run && canResumeOwnedReview(run);
          const recoverBehaviorReferences = project.runs.at(-1) === run && canResumeSavedBehaviorReferences(run);
          let recoverEngineering = false;
          if (run.automaticDelivery?.status === 'failed' && canCheckSavedEngineeringHandoff(run) && available
            && !orchestrator.sourceSuperseded(project, run) && !jobs.has(project.id)) {
            const ids = { projectId: project.id, runId: run.id };
            const [{ proposals }, { executions }] = await Promise.all([verification.list(ids), planned.list(ids)]);
            recoverEngineering = await savedEngineeringHandoff(project, run, proposals, executions);
          }
          if (run.automaticDelivery?.engine === 'candidate' || !recoverHandoff && !recoverSpecification && !recoverEngineering && !recoverOwnedReview && !recoverBehaviorReferences
            && !ACTIVE.has(run.automaticDelivery?.status)) continue;
          if (available && !orchestrator.sourceSuperseded(project, run) && !jobs.has(project.id)) {
            const job = { projectId: project.id, runId: run.id, subject: null };
            if (run.automaticDelivery.status !== 'stop_requested') {
              try { Object.assign(job, await recoverAuthorization(run)); } catch { /* Missing or stale authorization cannot dispatch. */ }
            }
            if (recoverHandoff) {
              if (!job.subject) continue;
              await publish(project, run, { status: 'running', stage: 'verification', message: '正在接续已确认的验收修订。' });
            }
            if (recoverSpecification) {
              if (!job.subject || orchestrator.hasSpecificationWork(project.id)) continue;
              await publish(project, run, { status: 'running', stage: 'spec', specificationReviewStop: null, usageUncertain: false,
                message: '依据原授权继续当前规格评审，已通过的节点和历史用量保留。' });
            }
            if (recoverEngineering) {
              if (!job.subject) continue;
              await publish(project, run, { status: 'running', engineeringRepairFrom: run.planRevision,
                message: '依据原授权用已保存的工程草案恢复验收交接。' });
            }
            if (recoverOwnedReview) {
              if (!job.subject) continue;
              job.recoverOwnedReview = true;
            }
            if (recoverBehaviorReferences) {
              if (!job.subject) continue;
              const compiled = await orchestrator.withProjectCheckpoint(project.id, () => verification.compileSavedBehaviorReferences({
                projectId: project.id, runId: run.id, proposalId: run.automaticDelivery.proposalId,
              })).catch(() => null);
              if (!compiled || !usableDefinition(compiled.proposal, run) || !matches(planBinding(run), compiled.proposal.binding)) continue;
              await publish(project, run, { status: 'running', proposalId: compiled.proposal.id,
                message: '依据原授权核对已保存的行为引用，保留原测试与全部有效映射。' });
            }
            jobs.set(project.id, job);
            schedule(job);
          } else {
            if (recoverSpecification || recoverEngineering || recoverOwnedReview || recoverBehaviorReferences) continue;
            const state = run.automaticDelivery;
            const unknown = state.pendingDispatch || state.executionId || state.proposalId
              || orchestrator.hasSpecificationWork(project.id, run.id) || hasUncertainMeetingRequests(run);
            const stopped = state.status === 'stop_requested';
            await publish(project, run, { status: stopped ? 'stopped' : 'interrupted', ...(unknown ? { usageUncertain: true } : {}),
              message: unknown ? '重启后无法核对此前请求及模型用量，已保留历史并停止自动派发。'
                : stopped ? '自动推进已停止，历史记录已保留。' : '工作台曾重启，历史记录已保留。可从当前规划阶段查看问题并继续处理。' }, { stopping: stopped });
          }
        }
      }
    },
    status,
    async shutdown() {
      closing = true;
      for (const job of jobs.values()) clearTimeout(job.timer);
      await Promise.allSettled([...jobs.values()].map(job => job.work));
    },
  };

  async function claimPlanningRecovery(project, run, selected, subject) {
    const { id: projectId } = project, runId = run.id;
    if (jobs.has(projectId)) throw new HttpError(409, '该项目已有自动交付运行。');
    const saved = store.getPersistedRunSnapshot(projectId, runId);
    const settingsRevision = getSettingsRevision(), authorizationId = randomUUID(), settingsFingerprint = getSettingsFingerprint(authorizationId);
    const job = { projectId, runId, subject, settingsFingerprint };
    const intent = selected.input;
    jobs.set(projectId, job);
    try {
      await checkProject(projectId);
      describeExecutionSubject(subject);
      const latest = store.getPersistedRunSnapshot(projectId, runId);
      const checkpoint = planningCheckpoint(latest);
      if (closing || settingsRevision !== getSettingsRevision() || !checkpoint || (checkpoint.key ?? 'paused') !== intent.key
        || latest.automaticDelivery?.updatedAt !== saved.automaticDelivery?.updatedAt
        || !matches(planBinding(saved), planBinding(latest)) || orchestrator.sourceSuperseded(project, latest)
        || orchestrator.hasSpecificationWork(projectId) || hasUnresolvedMeetingRequests(latest)) {
        throw new HttpError(409, '规划检查点、回执或 Agent 配置已变化。');
      }
      await saveAuthorization(run, subject, authorizationId, settingsRevision, settingsFingerprint);
      await publish(project, run, { status: 'running', stage: selected.stage, authorizationId, settingsRevision,
        planningRecovery: intent, message: '正在从当前规划检查点继续，已完成阶段和用量历史保留。' });
      schedule(job, 0);
      return status(project, run);
    } catch (error) {
      jobs.delete(projectId);
      throw error;
    }
  }

  async function claimArchiveRecovery(project, run, { binding, failureId }) {
    const { id: projectId } = project, runId = run.id;
    if (jobs.has(projectId) || closing) throw new HttpError(409, '该项目已有自动交付运行或服务正在关闭。');
    const state = run.automaticDelivery;
    const job = { projectId, runId, subject: null };
    jobs.set(projectId, job);
    try {
      const actual = await readArchiveBinding(run, state);
      const saved = store.getPersistedRunSnapshot(projectId, runId).automaticDelivery;
      const sameFailure = saved?.archiveCheckpoint?.status === 'failed' && saved.archiveCheckpoint.failureId === failureId
        && matches(binding, saved.archiveCheckpoint.binding);
      const lateAcceptance = failureId === undefined && saved?.archiveRequired && !saved.archiveCheckpoint && saved.status === 'interrupted'
        && ['coding', 'testing'].includes(saved.stage);
      const revisedArchive = saved?.status === 'failed' && saved.stage === 'delivery'
        && saved.archiveCheckpoint?.status === 'failed' && saved.archiveCheckpoint.failureId === failureId
        && saved.archiveCheckpoint.binding?.planRevision && saved.archiveCheckpoint.binding.planRevision !== run.planRevision;
      if (closing || run.automaticDelivery !== state || saved?.updatedAt !== state.updatedAt
        || !sameFailure && !lateAcceptance && !revisedArchive || !matches(binding, actual) || orchestrator.sourceSuperseded(project, run)) {
        throw new HttpError(409, '源码交付检查点或当前验收候选已变化，请刷新后继续。');
      }
      await publish(project, run, { status: 'running', stage: 'delivery', candidateCommit: binding.candidateCommit,
        archiveCheckpoint: { binding, status: 'sealing' }, message: SEALING_MESSAGE });
      schedule(job, 0);
    } catch (error) {
      jobs.delete(projectId);
      throw error;
    }
    return status(project, run);
  }

  async function status(project, run, { mayStop = true, includeRecoveryInput = false } = {}) {
    const persisted = store.getPersistedRunSnapshot(project.id, run.id);
    const state = persisted.automaticDelivery;
    if (!state) return { enabled: false };
    const { authorizationId, pendingDispatch, settingsRevision, proposalAttempts, verificationRework, verificationRepairAllowance, engineeringRepairFrom,
      verificationConsent, verificationContinuationFrom, savedDefinitionResume, developmentRetry, automaticDevelopmentRepairs, verificationInterruptedReplacement,
      planningRecovery: _planningRecovery, checklistRecovery: _checklistRecovery, specificationReviewStop: _specificationReviewStop, archiveRequired, archiveCheckpoint, ...view } = state;
    const ids = { projectId: project.id, runId: run.id }, ready = readiness().ready;
    const retryable = canReturnToVerification(project, run) && ready;
    const replaceable = mayStop && ready && canReplaceInterruptedVerification(project, run);
    const developmentReached = Boolean(state.executionId || state.checklistRecovery?.executionId || state.automaticDevelopmentRepairs?.length || pendingDispatch?.kind === 'development' || savedDefinitionResume || ['coding', 'testing', 'delivery'].includes(state.stage));
    const verificationReached = developmentReached || state.proposalId || pendingDispatch?.kind === 'verification' || state.stage === 'verification';
    const readVerification = verificationReached || retryable, readDevelopment = developmentReached || retryable || replaceable;
    const [verificationResult, developmentResult] = readVerification && readDevelopment && planned?.readAutomaticStatus
      ? await planned.readAutomaticStatus(ids)
      : await Promise.allSettled([readVerification ? verification?.list(ids) : { proposals: [] },
        readDevelopment ? planned?.list(ids) : { executions: [] }]);
    const proposals = verificationResult.value?.proposals, executions = developmentResult.value?.executions;
    const sourceCurrent = !orchestrator.sourceSuperseded(project, run);
    const draft = proposals?.find(item => item.id === state.proposalId);
    const execution = executions?.find(row => row.id === state.executionId);
    const historicalUsageUncertainty = hasRetainedVerificationUncertainty(proposals) || !!executions?.some(hasRetainedDevelopmentUsage);
    const verifiedUnsent = hasVerifiedUnsentDevelopment(execution);
    const late = sourceCurrent && lateDevelopmentDelivery(run, state, draft, execution, historicalUsageUncertainty);
    const recovered = !archiveRequired && late;
    const repairInterruption = sourceCurrent && !pendingDispatch && draft
      ? await interruptedRepairDetail(run, state, draft, proposals) : null;
    const failedDetail = sourceCurrent && state.status === 'failed' && !pendingDispatch
      && (!state.usageUncertain || verifiedUnsent || historicalUsageUncertainty && automaticUsage(run, [], executions).development.uncertainRequests === 0)
      && ['coding', 'testing'].includes(state.stage) && draft?.current === true && draft.approved === true && draft.status === 'approved'
      && matches(planBinding(run), draft.binding)
      && execution?.current === true && execution.status === 'failed' && execution.active === false
      && execution.proposalId === draft.id && execution.revision === draft.revision && matches(draft.binding, execution.binding)
      && execution.failureHelp?.detail
      ? { message: execution.failureHelp.detail, ...(execution.workflow?.stage ? { stage: CHECKING.has(execution.workflow.stage) ? 'testing' : 'coding' } : {}) }
      : null;
    const acceptedBinding = (archiveCheckpoint || archiveRequired && late) && acceptedArchiveBinding(persisted, state, draft, execution);
    const currentArchive = archiveCheckpoint && matches(archiveCheckpoint.binding, acceptedBinding);
    const downloadAvailable = sourceCurrent && (Boolean(recovered)
      || state.status === 'completed' && execution?.current === true && execution?.actions?.canDownload === true
        && matches(planBinding(run), execution.binding)
        && (!archiveCheckpoint || archiveCheckpoint.status === 'sealed' && currentArchive));
    let retryVerification;
    if (retryable && proposals && executions && frozenChecklistRepair(run, execution, executions, proposals)) {
      retryVerification = { mode: REPAIR_FROZEN_CHECKLIST };
    } else if (replaceable && draft?.id && verificationResult.value?.capabilities?.interruptedRepair?.proposalId === draft.id
      && executions && canReplaceDevelopment(executions, state, run)) {
      retryVerification = { mode: REPLACE_INTERRUPTED_VERIFICATION, agentRole: 'verification_repair' };
    } else if (retryable && proposals && executions && engineeringRepairIssue(run, proposals, executions, { allowExpiredWindow: true })) {
      retryVerification = { mode: 'plan', renewsEngineeringWindow: orchestrator.engineeringTimeRemaining(run) <= 0 };
    } else if (retryable && !engineeringRepairFrom && proposals && executions && !taskGraphBlocker(run) && canReplaceDevelopment(executions, state, run)) {
      if (proposals.some(item => usableDefinition(item, run))) {
        retryVerification = { mode: 'saved' };
      } else if (canCompileDefinition(draft, run)) {
        retryVerification = { mode: COMPILE_SAVED_VERIFICATION };
      } else if (verificationResult.value?.capabilities?.canPropose) {
        const prior = proposals.findLast(item => item.origin === 'model' && matches(planBinding(run), item.binding));
        if (prior?.errorCode !== DEPENDENCY_SCOPE_COVERAGE_ERROR) retryVerification = { mode: 'generate', ...(mayRepairVerificationFailure(prior) ? { agentRole: 'verification_repair' } : {}) };
      }
    }
    const retryStageChecklist = canReturnToStageChecklist(project, run) && readiness().ready
      ? { specRevision: run.specRevision, roundId: currentMeeting(run).id } : null;
    const retryDevelopment = mayStop && ready && canRetryDevelopment(project, run) && proposals && executions
      && (state.status === 'interrupted' || !state.usageUncertain || historicalUsageUncertainty || verifiedUnsent)
      && settledDevelopmentFailure(run, draft, executions, developmentResult.value.capabilities, state.executionId)
      ? { executionId: state.executionId, ...(hasRetainedDevelopmentUsage(execution) ? { unknownUsageCalls: execution.recovery.unknownCallIds.length } : {}) } : null;
    const revisedCompletedPlan = state.status === 'completed' && retryVerification && execution?.status === 'accepted'
      && execution.binding?.planRevision !== run.planRevision && canReplaceDevelopment(executions, state, run);
    const result = { enabled: true, ...view, ...failedDetail, ...repairInterruption, ...recovered,
      ...(revisedCompletedPlan ? { status: 'failed', stage: 'verification', candidateCommit: null,
        message: '计划已修订，原交付仅归属旧计划。请确认新版本的验收与开发用量后继续。' } : {}),
      canRequestStop: mayStop && canRequestStop(project, run),
      ...(sourceCurrent && verifiedUnsent && ['failed', 'interrupted'].includes(state.status) && ['coding', 'testing'].includes(state.stage)
        ? { usageUncertain: historicalUsageUncertainty, message: '已核对开发准备失败时未发出模型调用，本次开发用量为 0。' } : {}),
      ...(retryDevelopment?.unknownUsageCalls ? { message: `已核对原开发进程退出。有 ${retryDevelopment.unknownUsageCalls} 次模型请求的用量仍未知，可按原计划重新开发。` } : {}),
      ...(retryStageChecklist ? { retryStageChecklist } : {}),
      ...(retryDevelopment ? { retryDevelopment } : {}),
      usageByStage: automaticUsage(persisted, proposals, executions), downloadAvailable, ...(retryVerification ? { retryVerification } : {}) };
    const specificationUsageUncertain = hasUncertainMeetingRequests(persisted);
    if (specificationUsageUncertain) result.usageUncertain = true;
    if (sourceCurrent) {
      const failedArchive = sealArchive && archiveCheckpoint?.status === 'failed' && currentArchive;
      const revisedArchive = sealArchive && acceptedBinding && state.status === 'failed' && state.stage === 'delivery'
        && archiveCheckpoint?.status === 'failed' && archiveCheckpoint.binding?.planRevision
        && archiveCheckpoint.binding.planRevision !== run.planRevision;
      const lateArchive = sealArchive && archiveRequired && late && acceptedBinding && !archiveCheckpoint;
      const delivery = revisedArchive ? { binding: acceptedBinding, failureId: archiveCheckpoint.failureId }
        : failedArchive ? { binding: archiveCheckpoint.binding, failureId: archiveCheckpoint.failureId }
        : lateArchive ? { binding: acceptedBinding } : downloadAvailable && retryArchive ? archiveRecovery?.({ ...ids, executionId: state.executionId }) : null;
      if (lateArchive) Object.assign(result, { stage: 'delivery', candidateCommit: acceptedBinding.candidateCommit, usageUncertain: historicalUsageUncertainty || specificationUsageUncertain });
      if (delivery) Object.assign(result, { archiveStatus: 'failed', downloadAvailable: false, message: '源码封包未通过，请从交付阶段重试。' });
      if (!mayStop) return result;
      const planning = ready && !retryStageChecklist && !retryVerification && !retryDevelopment && !delivery
        ? await planningRecovery(project, persisted) : null;
      const verificationKey = retryVerification ? verificationCheckpoint(persisted, proposals) : null;
      const selected = projectAutomaticDeliveryRecovery(persisted, result, { planning, delivery, verificationKey });
      if (selected) {
        const { input, ...publicView } = selected;
        result.recovery = includeRecoveryInput ? { ...selected, verificationKey } : publicView;
      }
    }
    return result;
  }
  return controller;
}
