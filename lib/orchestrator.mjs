import { randomUUID, createHash } from 'node:crypto';
import { startSpecificationMeeting, advanceSpecificationMeeting, assertSpecificationMeeting, currentMeeting, specificationMeetingIssue,
  prepareMeetingAnswers, meetingArtifacts, meetingModelAdvanceLimit, canRecheckStageChecklist, hasUncertainMeetingRequests,
  getStageChecklistRepair, applyStageChecklistAmendments } from './specification-meeting.mjs';
import { mkdir, lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './documents.mjs';
import { CLARIFICATION_LIMIT, citesDeferredScope, hasUserClarification, usesExplicitScope } from './requirement-scope.mjs';
import { MAX_PLANNING_VERSIONS, planningSourceText, planningQuoteSources, contentRevision, preparePlanningSpec, validatePlanningTasks, planningRevision, planningFeedback, assertCurrentRevision, assertSpecApproval } from './planning-review.mjs';
import { createEngineeringModel, engineeringModelPolicy, ENGINEERING_REPAIR_DRAFT_BYTES, LOCAL_CODEX_ENGINEERING_TIMEOUT_MS, parseEngineeringProposal } from './engineering-model.mjs';
import { inspectEngineeringContext, validateEngineeringPlan } from './engineering-plan.mjs';
import { engineeringTasks, finalizeEngineeringWorkflow, renderEngineeringArchitecture, renderEngineeringTasks, assertEngineeringAlignment, reviseEngineeringTasks, reviseEngineeringRouteRoles } from './engineering-planner.mjs';
import { reviseEngineeringRouteContracts } from './engineering-route-contracts.mjs';
import { reviseEngineeringViewSelectors } from './engineering-view-selectors.mjs';
import { readSpecificationReceipt, specificationReceipt, specificationReceiptInfo, specificationData, specificationFromReceipt, writeSpecificationReceipt } from './specification-receipts.mjs';

import { specificationFailure, specificationRepairField } from './specification-failure.mjs';
import { hasUnresolvedMeetingRequests, unresolvedMeetingRequest } from './specification-meeting-recovery.mjs';

import { clarificationFollowUps, clarificationKey, clarificationSources, confirmedSourceText, distinctClarificationQuestions, latestClarificationSources, needsConcreteAnswer, submittedClarifications } from './clarification-sources.mjs';
import { getModelRequestEvidence } from './model-request-evidence.mjs';
import { applyPlatformDefaults, technicalQuestion } from './platform-defaults.mjs';
import { decodePlanningIssue } from './planner.mjs';
import { guardModelContent } from './model-content-guard.mjs';
import { estimateModelCall } from './planned-model-cost.mjs';
import { inspectPlannedTaskGraph } from './planned-task-executor.mjs';
import { inspectVerificationTasks } from './verification-task-scopes.mjs';
import { normalizeVerificationArtifact, verificationArtifactPaths } from './verification-artifacts.mjs';
import { engineeringBrowserIssue, engineeringRepositoryEvidence } from './engineering-browser-readiness.mjs';
import { inspectAutomaticPlanReadiness, mergeReadOnlyIntegration } from './automatic-plan-readiness.mjs';

export const SPECIFICATION_REPAIR_MAX_ATTEMPTS = 3;

export const WORKFLOW = [
  { id: 'intake', title: '读取需求文档', dependsOn: [] },
  { id: 'spec', title: '整理设计规格', dependsOn: ['intake'] },
  { id: 'architecture', title: '设计项目架构', dependsOn: ['spec'] },
  { id: 'tasks', title: '拆解开发任务', dependsOn: ['spec'] },
  { id: 'review', title: '检查依赖与覆盖', dependsOn: ['architecture', 'tasks'] },
  { id: 'export', title: '确认并导出文档', dependsOn: ['review'] },
];

const ACTIVE_STATUSES = new Set(['running', 'paused', 'awaiting_spec', 'awaiting_review']);

function settledChecklistTail(run, round, requests) {
  const attempts = round.modelRequests.attempts;
  const repairs = round.checklistRepairAttempts ?? [];
  if (!Array.isArray(repairs) || repairs.length !== attempts.filter(attempt => attempt.nodeId === 'checklist_repair').length) return false;
  const following = attempts.slice(attempts.indexOf(requests) + 1);
  if (!following.length) return true;
  // The older append protocol and its one-time upgrade can each have a settled repair and a format retry.
  if (following.length > 4 || following.length > repairs.length || !Array.isArray(requests.requests)
    || requests.requests.length !== requests.used || !Number.isFinite(Date.parse(requests.startedAt))) return false;

  // Verify the original rejected target independently of whether its repair allowance is spent.
  const current = { ...round, checklistRepairAttempts: [] };
  const specReview = { ...run.specReview, rounds: run.specReview.rounds.map(item => item === round ? current : item) };
  const target = getStageChecklistRepair({ ...run, specReview });
  if (!target) return false;
  const findingHash = contentRevision(target.findings.map(finding => finding.id).sort());
  const recent = repairs.slice(-following.length);
  return following.every((attempt, index) => {
    const repair = recent[index];
    const started = Date.parse(attempt.startedAt), previous = Date.parse((following[index - 1] ?? requests).startedAt);
    if (attempt.nodeId !== 'checklist_repair' || attempt.reserved !== 1 || ![0, 1].includes(attempt.used)
      || !Array.isArray(attempt.requests) || attempt.requests.length !== attempt.used
      || repair.at !== attempt.startedAt || !Number.isFinite(started) || started < previous
      || repair.roundId !== round.id || repair.revision !== run.specRevision || repair.artifactRevision !== target.artifactRevision
      || !Array.isArray(repair.findingIds) || contentRevision([...repair.findingIds].sort()) !== findingHash
      || !['no_change', 'failed'].includes(repair.status)) return false;
    if (!attempt.used) return repair.status === 'failed';
    const [request] = attempt.requests;
    if (request?.seat !== 'stage_checklist_repair' || request.nodeId !== 'checklist_repair' || request.role !== 'verification') return false;
    if (request.dispatched === false) return repair.status === 'failed' && request.terminationConfirmed === true;
    return request.usage != null && request.terminationConfirmed !== false && request.responseComplete !== false;
  });
}

function settledSpecificationFailure(run) {
  const delivery = run.automaticDelivery;
  if (run.workflowVersion !== 2 || run.mode !== 'model' || run.status !== 'awaiting_spec' || !run.specReview?.required
    || delivery?.status !== 'failed' || delivery.stage !== 'spec' || delivery.usageUncertain || delivery.pendingDispatch
    || delivery.proposalId || delivery.executionId || run.approvals?.spec || run.approvals?.plan || run.planRevision
    || !run.spec || contentRevision(run.spec) !== run.specRevision
    || run.stages?.length !== WORKFLOW.length || !run.stages.every((stage, index) =>
      stage.id === WORKFLOW[index].id && stage.status === (index < 2 ? 'succeeded' : 'pending'))) return false;
  const round = currentMeeting(run), node = round?.nodes?.find(item => item.status !== 'passed');
  const outcome = node?.attempts?.at(-1), modelAttempts = round?.modelRequests?.attempts ?? [];
  const requests = modelAttempts.findLast(attempt => attempt.nodeId === node?.id);
  if (round?.kind !== 'model_review' || round.status !== 'blocked' || round.confirmation || !round.binding
    || round.binding.projectId !== run.projectId || round.binding.runId !== run.id
    || round.binding.sourceRevision !== run.sourceRevision || round.binding.sourceGeneration !== (run.sourceGeneration ?? 0)
    || round.binding.specRevision !== run.specRevision || round.binding.answersRevision !== contentRevision(run.clarificationHistory ?? [])
    || node?.status !== 'rejected' || !node.blocking?.length || outcome?.status !== 'review_rejected'
    || !Number.isInteger(requests?.used) || requests.used < 1) return false;
  const repairs = run.specReview.repairAttempts ?? [];
  const checklistRejection = node.id === 'checklist' && outcome.reviewReceipts?.some(receipt => receipt?.passed === false)
    && settledChecklistTail(run, round, requests);
  const lastRepair = repairs.at(-1), lastAttempt = modelAttempts.at(-1);
  const openFindings = (round.discussion?.routes ?? []).filter(item => item.blocking && item.status === 'open');
  const unchangedRepair = lastRepair?.status === 'no_change' && lastRepair.roundId === round.id
    && lastRepair.revision === run.specRevision && lastAttempt?.nodeId === 'repair' && lastAttempt.used === 1
    && lastAttempt.requests?.length === 1 && !round.issues?.some(item => item.blocking && item.status === 'open')
    && openFindings.length > 0 && lastRepair.findingIds?.length === openFindings.length
    && openFindings.every(item => item.kind !== 'human_decision' && lastRepair.findingIds.includes(item.id));
  return (checklistRejection || unchangedRepair) && !hasUncertainMeetingRequests(run)
    && !repairs.some(item => ['running', 'uncertain'].includes(item.status))
    && run.specificationHistory?.length > 0 && run.specificationHistory.every(attempt =>
      !!attempt.finishedAt && (attempt.requestState === 'not_started' || attempt.requestState === 'settled'
      && attempt.receiptState === 'saved' && !!attempt.receipt && attempt.usage != null));
}

const validCallLimit = value => value === null || Number.isSafeInteger(value) && value > 0 && value <= 20;
// A controller set to unlimited replaces earlier numeric defaults. When a
// deployment explicitly uses a finite policy, it can only tighten saved limits.
const effectiveCallLimit = (saved, configured) => configured === null ? null : Math.min(saved ?? configured, configured);
const titles = { 'spec.md': '设计规格', 'architecture.md': '项目架构', 'task.md': '开发任务', 'review.md': '检查报告', 'handoff.md': '开发交接', 'plan.json': '结构化计划' };

function addEvent(run, message, stageId = null, level = 'info') {
  run.events.push({ sequence: (run.events.at(-1)?.sequence ?? 0) + 1, time: new Date().toISOString(), stageId, level, message });
  run.updatedAt = new Date().toISOString();
}

const unsupportedTaskGraph = message => Object.assign(new HttpError(409, message), { code: 'unsupported_task_graph' });

function assertDependencyExecutionPlan(spec, tasks) {
  try {
    const graph = inspectPlannedTaskGraph({ tasks });
    inspectVerificationTasks(tasks, spec.requirements.map(requirement => requirement.id));
    return graph;
  }
  catch (error) {
    const message = ['unsupported_task_graph', 'invalid_contract'].includes(error?.code) ? error.hint ?? error.message : '无法校验当前任务图的执行条件。';
    throw unsupportedTaskGraph(message);
  }
}

function integrationArtifactPlanIssues(draft, graph, artifacts) {
  const { routes, views } = draft.proposal;
  if (!artifacts.length) return [];
  const { tasks, allPaths, integrationTaskId } = graph;
  const final = tasks.find(task => task.id === integrationTaskId);
  const available = new Set(allPaths);
  const finalWrites = new Set(final.writePaths);
  const issues = [];
  for (const { requirementIds: [requirementId], artifact } of artifacts) {
    const premature = tasks.filter(task => task !== final && task.requirementIds.includes(requirementId));
    if (!final.requirementIds.includes(requirementId)
      || premature.length) {
      issues.push(`请把项目证据需求 ${requirementId} 仅分配给最终集成任务 ${final.id}${premature.length ? `，从前序任务 ${premature.slice(0, 3).map(task => task.id).join('、')} 移除` : ''}`);
    }
    if ([...routes, ...views].some(item => item.requirementIds.includes(requirementId))) {
      issues.push(`项目证据需求 ${requirementId} 由仓库检查验证，请从业务接口和浏览器页面的映射移除`);
    }
    let descriptor;
    try { descriptor = normalizeVerificationArtifact(artifact); }
    catch {
      const detail = artifact.kind === 'node-tests'
        ? '请为最终集成任务声明有界且有效的 tests/*.test.mjs 精确写入路径。'
        : '请为项目目录证据声明有效的 src/ 和 public/ 源码路径及 README.md。';
      issues.push(`项目证据需求 ${requirementId} 的文件范围无效。${detail}`);
      continue;
    }
    const paths = verificationArtifactPaths(descriptor);
    const finalPaths = descriptor.kind === 'delivery' ? [] : descriptor.kind === 'node-tests' ? paths : ['README.md'];
    if (paths.some(file => !available.has(file)) || finalPaths.some(file => !finalWrites.has(file))) {
      issues.push(`项目证据需求 ${requirementId} 的文件归属无效。请将 README.md 或对应的 tests/*.test.mjs 精确路径列入最终集成任务的写入范围，其余证据文件须由该任务或它的前置任务负责`);
    }
  }
  return issues.slice(0, 8);
}

function assertAutomaticPlanEvidence(spec, draft, graph) {
  const artifacts = engineeringRepositoryEvidence(spec, draft.proposal.tasks);
  const repositoryRequirementIds = artifacts.flatMap(artifact => artifact.requirementIds);
  const { issues: ownershipIssues } = inspectAutomaticPlanReadiness({ tasks: graph.tasks, repositoryRequirementIds });
  const issues = [...integrationArtifactPlanIssues(draft, graph, artifacts), ...ownershipIssues.map(issue => issue.message)];
  const browserIssue = engineeringBrowserIssue(spec, draft.proposal, new Set(repositoryRequirementIds));
  const feedback = [...issues, ...(browserIssue ? [browserIssue] : [])].join('。');
  if (feedback) throw unsupportedTaskGraph(feedback.slice(0, 4000).toWellFormed());
}

// Module lanes organize a multi-module plan. Only its direct edges grant readiness.
// Plans outside the worker's admission limits can still be reviewed and exported.
function isModuleWorkflow(engineeringPlan, tasks) {
  return Boolean(engineeringPlan && tasks.length > 1 && tasks.every(task => task.workflowModule));
}

function usesAutomaticTaskGraph(run) {
  return Boolean(run.automaticDelivery && run.executionPreference?.mode !== 'overall');
}

function assertAutomaticEngineeringGraph(run, draft) {
  if (usesAutomaticTaskGraph(run) && draft.proposal.tasks.length > 1) {
    const graph = assertDependencyExecutionPlan(run.spec, engineeringTasks(draft));
    assertAutomaticPlanEvidence(run.spec, draft, graph);
  } else if (run.automaticDelivery) {
    const artifacts = engineeringRepositoryEvidence(run.spec, draft.proposal.tasks);
    const issue = engineeringBrowserIssue(run.spec, draft.proposal, new Set(artifacts.flatMap(item => item.requirementIds)));
    if (issue) throw unsupportedTaskGraph(issue.slice(0, 4000).toWellFormed());
  }
}

function prepareEngineeringDraft(run, draft) {
  const integration = usesAutomaticTaskGraph(run) ? mergeReadOnlyIntegration(draft.proposal.tasks) : null;
  const structural = integration ? validateEngineeringPlan({
    proposal: { ...draft.proposal, tasks: integration.tasks }, spec: run.spec, binding: draft.binding,
  }) : draft;
  let plan = finalizeEngineeringWorkflow(structural, run.spec);
  const normalizedArtifactOwners = [];
  if (usesAutomaticTaskGraph(run) && plan.proposal.tasks.length > 1) {
    const graph = assertDependencyExecutionPlan(run.spec, engineeringTasks(plan));
    const final = graph.tasks.find(task => task.id === graph.integrationTaskId);
    // Only remove redundant task tags when the existing terminal task already
    // owns the source requirement, leaving real work assigned to the earlier task.
    const duplicateProofs = new Set(engineeringRepositoryEvidence(run.spec, plan.proposal.tasks)
      .flatMap(artifact => artifact.requirementIds).filter(id => final.requirementIds.includes(id)));
    const tasks = plan.proposal.tasks.map(task => {
      if (task.id === final.id) return task;
      const requirementIds = task.requirementIds.filter(id => !duplicateProofs.has(id));
      if (requirementIds.length === task.requirementIds.length || !requirementIds.length) return task;
      normalizedArtifactOwners.push({ taskId: task.id, removedRequirementIds: task.requirementIds.filter(id => duplicateProofs.has(id)) });
      return { ...task, requirementIds };
    });
    if (normalizedArtifactOwners.length) plan = validateEngineeringPlan({ proposal: { ...plan.proposal, tasks }, spec: run.spec, binding: plan.binding });
  }
  assertAutomaticEngineeringGraph(run, plan);
  return { plan, normalizedArtifactOwners, ...(integration ? { normalizedIntegrationGate: {
    gateId: integration.gateId, integrationTaskId: integration.integrationTaskId,
  } } : {}) };
}

function assertEngineeringSpecification(project, run) {
  try { inspectEngineeringContext({ spec: run.spec, binding: { projectId: project.id, runId: run.id, specRevision: run.specRevision } }); }
  catch {
    let message = '规格的工程资料格式或内容超限，请检查需求、验收条件和角色说明，保存后再确认；无需重试模型。';
    if (!run.spec.platformDefaults) message = '请先免费采用平台默认方案，再重新确认规格，无需重试模型。';
    else if (run.spec.title.length > 200) message = '规格标题最多200字，请缩短标题并保存修订后再确认。';
    else if (run.spec.requirements.some(r => r.title.length > 200)) message = '每条需求标题最多200字，请缩短超长标题并保存修订后再确认。';
    else if (run.spec.requirements.some(r => r.description.length > 12000 || r.acceptance.length > 30 || r.acceptance.some(a => a.length > 2000))) message = '每条需求说明最多12000字、验收条件最多30条且每条最多2000字，请精简后保存并确认。';
    throw Object.assign(new HttpError(409, message), { planningInput: true });
  }
}

function descendants(run, ids) {
  const found = new Set(ids);
  let changed = true;
  while (changed) {
    changed = false;
    for (const stage of run.stages) {
      if (!found.has(stage.id) && stage.dependsOn.some(id => found.has(id))) { found.add(stage.id); changed = true; }
    }
  }
  return found;
}

export class Orchestrator {
  constructor(store, planner, { stepDelayMs = 350, concurrency = 2, engineeringMaxCalls = null, engineeringTimeoutMs, engineeringTotalTimeoutMs = 600000, specificationMaxCalls = null, specificationTimeoutMs } = {}) {
    this.store = store;
    this.planner = planner;
    this.stepDelayMs = Math.max(0, Math.min(5000, Number(stepDelayMs) || 0));
    this.concurrency = concurrency;
    this.runtime = new Map();
    this.closed = false;
    this.defaultEngineeringTimeout = engineeringTimeoutMs === undefined;
    this.defaultSpecificationTimeout = specificationTimeoutMs === undefined;
    if (this.defaultEngineeringTimeout) engineeringTimeoutMs = 60000;
    if (this.defaultSpecificationTimeout) specificationTimeoutMs = 90000;
    if (!validCallLimit(engineeringMaxCalls) || !Number.isInteger(engineeringTimeoutMs) || engineeringTimeoutMs < 1 || engineeringTimeoutMs > 120000
      || !Number.isInteger(engineeringTotalTimeoutMs) || engineeringTotalTimeoutMs < 1 || engineeringTotalTimeoutMs > 3_600_000) throw new Error('工程规划预算无效。');
    this.engineeringMaxCalls = engineeringMaxCalls;
    this.engineeringTimeoutMs = engineeringTimeoutMs;
    this.engineeringTotalTimeoutMs = engineeringTotalTimeoutMs;
    this.engineering = new Map();
    this.engineeringPending = new Set();
    if (!validCallLimit(specificationMaxCalls) || !Number.isInteger(specificationTimeoutMs) || specificationTimeoutMs < 1 || specificationTimeoutMs > 90000) throw new Error('规格规划预算无效。');
    this.specificationMaxCalls = specificationMaxCalls;
    this.specificationTimeoutMs = specificationTimeoutMs;
    this.specification = new Map();
    this.specificationPending = new Set();
    this.planningInputIssues = new Map();
    this.projectActions = new Set();
    this.projectCheckpoints = new Set();
    this.projectAdmissions = new Set();
    this.checkpointWork = new Set();
  }

  sourceSuperseded(project, run) {
    return run.sourceSuperseded === true || project.currentSourceRevision !== undefined && run.sourceRevision !== project.currentSourceRevision;
  }

  planningPeerBlocks(project, run, allowSettledChecklist) {
    if (this.sourceSuperseded(project, run) || !ACTIVE_STATUSES.has(run.status)) return false;
    const state = this.runtime.get(run.id);
    if (!allowSettledChecklist || state?.active.size || state?.driving || state?.actionBusy || !settledSpecificationFailure(run)) return true;
    // Only a published terminal failure can release automatic admission or retry.
    try {
      const saved = this.store.getPersistedRunSnapshot(project.id, run.id);
      return saved.automaticDelivery?.updatedAt !== run.automaticDelivery.updatedAt
        || saved.specRevision !== run.specRevision || saved.specReview?.currentRoundId !== run.specReview.currentRoundId
        || !settledSpecificationFailure(saved);
    } catch { return true; }
  }

  canStartAutomaticAfterChecklistFailure(project, run) {
    if (run.status !== 'awaiting_spec' || run.automaticDelivery?.status !== 'failed'
      || this.projectAdmissions.has(project.id) || this.projectActions.has(project.id)) return false;
    try {
      this.assertProjectAvailable(project, run);
      return !this.hasSpecificationWork(project.id) && !project.runs.some(peer => this.planningPeerBlocks(project, peer, true));
    } catch { return false; }
  }

  assertProjectAvailable(project, run) {
    if (this.closed || this.projectCheckpoints.has(project.id)) throw Object.assign(new HttpError(409, '项目正在输入变更检查点或服务停止中，请稍后重试。'), { code: 'project_checkpoint' });
    this.assertSimulationIdle?.(project.id);
    if (run && this.sourceSuperseded(project, run)) throw Object.assign(new HttpError(409, '旧输入版本的运行只保留历史，请为当前输入新建运行。'), { code: 'source_superseded' });
  }

  /** Trusted, non-waiting barrier. It does not cancel or claim to stop active work. */
  async withProjectCheckpoint(projectId, work) {
    const project = this.store.get(projectId);
    this.assertProjectAvailable(project);
    if (typeof work !== 'function') throw new HttpError(400, '检查点需要可信工作入口。');
    this.projectCheckpoints.add(projectId);
    let complete;
    const completion = new Promise(resolve => { complete = resolve; }); this.checkpointWork.add(completion);
    try {
      if (this.projectAdmissions.has(projectId) || this.projectActions?.has(projectId) || this.hasSpecificationWork(projectId) || project.runs.some(run => {
        const state = this.runtime.get(run.id);
        return state?.active.size || state?.driving || state?.actionBusy || !Array.isArray(run.stages) || run.stages.some(stage => stage.status === 'running');
      })) throw Object.assign(new HttpError(409, '项目仍有规划操作在途，请等待阶段边界后应用。'), { code: 'project_busy' });
      await this.store.flush(projectId);
      if (this.closed) throw new HttpError(409, '服务正在停止，未开始输入发布。');
      return await work();
    } finally {
      this.projectCheckpoints.delete(projectId);
      this.checkpointWork.delete(completion); complete();
      for (const run of project.runs) if (!this.sourceSuperseded(project, run) && run.status === 'running') this.schedule(project, run);
    }
  }

  usesEngineering(run) { return run.workflowVersion === 2 && run.mode === 'model' && !run.engineeringFallback; }

  hasSpecificationWork(projectId, runId) {
    // Historical name retained for existing callers; this is the shared planning barrier.
    if ([...this.specificationPending, ...this.engineeringPending].some(entry => entry.projectId === projectId && (!runId || entry.runId === runId))) return true;
    const project = this.store.get(projectId);
    return project.runs.some(run => (!runId || run.id === runId) && [...(run.specificationHistory ?? []), ...(run.engineeringHistory ?? []), ...(run.planningIssueHistory ?? [])]
      .some(attempt => attempt.coordinationRequired === true && attempt.coordination?.resolved !== true));
  }

  planningEvidence(entry) {
    const proofs = [entry.nativeResult, entry.nativeError, entry.nativeRequest, entry.receiptEvidence].map(getModelRequestEvidence).filter(Boolean);
    return proofs.find(proof => proof.responseComplete) ?? proofs[0] ?? null;
  }

  planningKnown(entry) {
    const proof = this.planningEvidence(entry);
    return !entry.providerInvoked || !!proof && (!proof.dispatched || proof.responseComplete);
  }

  finalizePlanningAttempt(entry, attempt) {
    const proof = this.planningEvidence(entry);
    attempt.transport = { version: 1, dispatched: !entry.providerInvoked ? false : proof?.dispatched ?? null, responseComplete: proof?.responseComplete === true };
    attempt.requestState = !entry.providerInvoked || proof?.dispatched === false ? 'not_started' : proof?.responseComplete === true ? 'settled' : 'unconfirmed';
    attempt.coordinationRequired = !entry.requestSettled || !entry.receiptSettled || !this.planningKnown(entry);
  }

  async reconcilePlanning(project, entry, attempt, pending) {
    if (!entry.finalized || entry.reconciling || !entry.requestSettled || !entry.receiptSettled || !this.planningKnown(entry)) return;
    if (!attempt.coordinationRequired) { pending.delete(entry); return; }
    if (this.closed) return;
    entry.reconciling = true;
    const previous = attempt.coordination;
    attempt.coordination = { resolved: true, at: new Date().toISOString(), transport: this.planningEvidence(entry) ?? { dispatched: false, responseComplete: false } };
    try { await this.persist(project); pending.delete(entry); }
    catch { if (previous === undefined) delete attempt.coordination; else attempt.coordination = previous; }
    finally { entry.reconciling = false; }
  }

  engineeringBudget(run) {
    const localCodexDefault = this.defaultEngineeringTimeout && this.planner.usesLocalCodex?.('engineering') === true;
    const limit = localCodexDefault ? LOCAL_CODEX_ENGINEERING_TIMEOUT_MS : this.engineeringTimeoutMs;
    const previous = run.engineeringBudget ?? { maxCalls: this.engineeringMaxCalls, timeoutMs: limit, totalTimeoutMs: this.engineeringTotalTimeoutMs };
    if (!previous || Object.keys(previous).sort().join(',') !== 'maxCalls,timeoutMs,totalTimeoutMs' || !validCallLimit(previous.maxCalls) || !Number.isInteger(previous.timeoutMs) || previous.timeoutMs < 1 || previous.timeoutMs > LOCAL_CODEX_ENGINEERING_TIMEOUT_MS || !Number.isInteger(previous.totalTimeoutMs) || previous.totalTimeoutMs < 1 || previous.totalTimeoutMs > 3600000) throw Object.assign(new Error('工程运行预算记录无效。'), { code: 'invalid_input' });
    const legacyUntouched = localCodexDefault && previous.timeoutMs === 60000 && run.automaticDelivery
      && !run.engineeringStartedAt && !run.engineeringCalls && !run.engineeringHistory?.length
      && ['architecture', 'tasks'].every(id => run.stages?.some(stage => stage.id === id && stage.status === 'pending'));
    const maxCalls = effectiveCallLimit(previous.maxCalls, this.engineeringMaxCalls) ?? (run.automaticDelivery ? previous.maxCalls : null);
    return { maxCalls, timeoutMs: legacyUntouched ? limit : Math.min(previous.timeoutMs, limit), totalTimeoutMs: Math.min(previous.totalTimeoutMs, this.engineeringTotalTimeoutMs) };
  }

  engineeringRemaining(run) {
    const reserved = run.engineeringCalls ?? 0, history = run.engineeringHistory ?? [];
    if (!Number.isSafeInteger(reserved) || reserved < 0 || !Array.isArray(history)) throw Object.assign(new Error('工程调用历史无效。'), { code: 'invalid_input' });
    const { maxCalls } = this.engineeringBudget(run);
    return maxCalls === null ? null : Math.max(0, maxCalls - Math.max(reserved, history.length));
  }

  automaticEngineeringRepairIssue(run) {
    if (!run.automaticDelivery || run.status !== 'succeeded' || !run.engineeringPlan
      || run.approvals?.plan?.revision !== run.planRevision || run.approvals?.spec?.revision !== run.specRevision
      || run.planVersion >= MAX_PLANNING_VERSIONS
      || this.hasSpecificationWork(run.projectId)) return '';
    try { assertAutomaticEngineeringGraph(run, run.engineeringPlan); }
    catch (error) { if (error.code === 'unsupported_task_graph') return error.message; throw error; }
    return '';
  }

  async repairAutomaticEngineering(project, run, input, automatic) {
    const feedback = automatic && this.automaticEngineeringRepairIssue(run);
    if (!feedback || run.automaticDelivery.status !== 'running' || run.automaticDelivery.stage !== 'verification'
      || run.automaticDelivery.engineeringRepairFrom !== input.revision || run.automaticDelivery.executionId
      || run.automaticDelivery.pendingDispatch || this.sourceSuperseded(project, run)) {
      throw new HttpError(409, '当前运行没有可在原预算内修复的工程验收依赖。');
    }
    assertCurrentRevision(run.planRevision, input.revision);
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    assertSpecApproval(run);
    const savedOnly = input.savedOnly === true;
    const { chosen } = await this.findSavedEngineeringDraft(project, run, { changedArtifactOwnership: !savedOnly });
    if (!chosen && (savedOnly || this.engineeringRemaining(run) === 0 || this.engineeringTimeRemaining(run) <= 0)) {
      throw new HttpError(409, '没有符合当前工程验收条件的同版回执，未调用模型。');
    }
    if (this.closed || run.automaticDelivery.status !== 'running' || this.sourceSuperseded(project, run)) {
      throw new HttpError(409, '当前运行已停止或来源已经变化，未发布工程修复结果。');
    }
    run.revisionHistory.plan.push(this.snapshot(run, 'plan'));
    run.decisions.push({ action: 'repair_automatic_engineering', revision: input.revision, specRevision: run.specRevision,
      at: new Date().toISOString(), feedback });
    run.planRevision = null;
    run.approvals.plan = null;
    run.tasks = [];
    run.review = null;
    run.feedback = '';
    run.approvedAt = null;
    run.engineeringRepairFeedback = { specRevision: run.specRevision, feedback };
    if (chosen) this.publishSavedEngineeringDraft(run, chosen);
    else delete run.engineeringPlan;
    this.resetStages(run, descendants(run, ['architecture', 'tasks']));
    run.status = 'running';
    addEvent(run, chosen ? '旧计划已保留，已用同版工程回执重校，重新检查计划和独立验收。'
      : '独立验收发现当前计划缺少真实页面证据，已保留旧版并安排工程 Agent 修复。', 'architecture');
  }

  specificationBudget(run) {
    const limit = this.defaultSpecificationTimeout && this.planner.usesLocalCodex?.('spec') ? 120000 : this.specificationTimeoutMs;
    const budget = specificationData(run.specificationBudget ?? { maxCalls: this.specificationMaxCalls, timeoutMs: limit });
    if (Object.keys(budget ?? {}).sort().join(',') !== 'maxCalls,timeoutMs' || !validCallLimit(budget.maxCalls) || !Number.isInteger(budget.timeoutMs) || budget.timeoutMs < 1 || budget.timeoutMs > 120000) throw new Error('规格运行预算记录无效。');
    const maxCalls = effectiveCallLimit(budget.maxCalls, this.specificationMaxCalls) ?? (run.automaticDelivery ? budget.maxCalls : null);
    return { maxCalls, timeoutMs: Math.min(limit, budget.timeoutMs) };
  }

  assertSpecificationCurrent(project, run, entry) {
    if (entry.deadline && Date.now() >= entry.deadline) { entry.timedOut = true; entry.controller.abort(); }
    if (this.closed || entry.controller.signal.aborted || this.specification.get(entry.runId) !== entry) throw Object.assign(new Error('规格调用已中断。'), { code: entry.timedOut ? 'model_timeout' : 'cancelled' });
    if (this.store.get(project.id) !== project || project.id !== entry.projectId || run.id !== entry.runId || !project.runs.includes(run) || run.mode !== 'model' || !['running', 'paused'].includes(run.status)
      || this.sourceSuperseded(project, run) || this.projectCheckpoints.has(project.id) || contentRevision(run.sourceSnapshot ?? project.source) !== entry.sourceRevision
      || (run.sourceRevision ?? entry.sourceRevision) !== entry.sourceRevision || run.specRevision !== entry.specRevision || run.stages.find(stage => stage.id === 'spec') !== entry.stage || entry.stage.status !== 'running' || contentRevision(planningSourceText(run, project.source)) !== entry.inputRevision) throw Object.assign(new Error('规格调用所属运行或输入已失效。'), { code: 'stale_revision' });
  }

  writeSpecificationReceipt(project, run, attempt, receipt, signal) {
    return writeSpecificationReceipt(this.store.directory, project.id, run.id, attempt.id, receipt, signal);
  }

  async requestSpecification(project, run, stage) {
    const history = run.specificationHistory ?? [], reserved = run.specificationCalls ?? 0;
    const budget = this.specificationBudget(run);
    if (!Array.isArray(history) || !Number.isSafeInteger(reserved) || reserved < 0) throw Object.assign(new Error('规格调用历史无效。'), { code: 'invalid_input' });
    if (this.specificationRemaining(run) === 0) throw Object.assign(new Error('规格调用尝试预算已用尽。'), { code: 'budget_exhausted' });
    if (this.hasSpecificationWork(project.id, run.id)) throw Object.assign(new Error('前次规格请求或回执仍待核对。'), { code: 'specification_pending' });
    const entry = { projectId: project.id, runId: run.id, sourceRevision: contentRevision(run.sourceSnapshot ?? project.source), specRevision: run.specRevision, inputRevision: contentRevision(planningSourceText(run, project.source)), projectName: project.name,
      stage, timeoutMs: budget.timeoutMs, controller: new AbortController(), requestSettled: true, receiptSettled: true };
    const source = { ...(run.sourceSnapshot ?? project.source), content: planningSourceText(run, project.source) }, attempt = { id: randomUUID(), attempt: history.length + 1, sourceRevision: entry.sourceRevision, inputRevision: entry.inputRevision,
      status: 'running', startedAt: new Date().toISOString(), finishedAt: null, model: null, usage: { inputTokens: null, outputTokens: null }, finishReason: null, receipt: null, receiptState: 'not_received', requestState: 'not_started', transport: { version: 1, dispatched: false, responseComplete: false }, code: null };
    run.specificationBudget = budget; run.specificationHistory = history; history.push(attempt); this.specification.set(run.id, entry); this.specificationPending.add(entry);
    let timer, receipt, modelPrice, receiptWrites = Promise.resolve(), accepting = true, aborted, receiptError;
    const release = () => { void this.reconcilePlanning(project, entry, attempt, this.specificationPending); };
    const failure = (code, error) => {
      const detail = specificationFailure(code, error?.reason, error?.requirementIndex, { requirementTitle: error?.requirementTitle, field: error?.field, detail: error?.publicDetail });
      Object.assign(attempt, { code, reason: detail.reason, message: detail.message, ...(detail.requirementIndex ? { requirementIndex: detail.requirementIndex } : {}), ...(detail.requirementTitle ? { requirementTitle: detail.requirementTitle } : {}), ...(detail.detail ? { detail: detail.detail } : {}) });
      attempt.status = code === 'cancelled' ? 'interrupted' : 'failed'; return Object.assign(new Error(detail.message), { code });
    };
    try {
      this.assertSpecificationCurrent(project, run, entry);
      run.specificationCalls = Math.max(reserved, history.length - 1) + 1;
      await this.persist(project);
      this.assertSpecificationCurrent(project, run, entry);
      entry.deadline = Date.now() + entry.timeoutMs;
      timer = setTimeout(() => { entry.timedOut = true; entry.controller.abort(); }, entry.timeoutMs);
      const interrupted = new Promise((_, reject) => {
        aborted = () => reject(Object.assign(new Error('规格请求已中断。'), { code: entry.timedOut ? 'model_timeout' : 'cancelled' }));
        entry.controller.signal.addEventListener('abort', aborted, { once: true }); if (entry.controller.signal.aborted) aborted();
      });
      // Observe a timeout during the durable intent write, before the request race is active.
      void interrupted.catch(() => {});
      attempt.requestState = 'dispatch_intent'; attempt.coordinationRequired = true; attempt.transport = { version: 1, dispatched: null, responseComplete: false };
      await this.persist(project); this.assertSpecificationCurrent(project, run, entry);
      entry.requestSettled = false;
      const request = Promise.resolve().then(() => {
        this.assertSpecificationCurrent(project, run, entry);
        this.assertAutomaticDispatch?.(run);
        entry.providerInvoked = true;
        const openQuestions = run.clarificationHistory?.at(-1)?.openQuestions;
        const previousAttempt = history.at(-2);
        const quoteFailure = previousAttempt?.reason === 'requirement_quote_not_found';
        entry.nativeRequest = this.planner.analyzeWithModel(source.content, entry.projectName, { signal: entry.controller.signal, timeoutMs: entry.timeoutMs, usePlatformDefaults: run.workflowVersion === 2, confirmedSources: confirmedSourceText(run), quoteSources: planningQuoteSources(run, project.source),
          ...(this.planner.recordsModelPricing ? { onModelPrice: price => { modelPrice = price; } } : {}),
          afterClarification: Boolean(submittedClarifications(run) || usesExplicitScope(run) && hasUserClarification(run)), repairUnsupportedDraft: quoteFailure, ...(openQuestions?.length ? { openQuestions } : {}), onReceipt: (value, proof) => {
          try {
            this.assertSpecificationCurrent(project, run, entry);
            if (getModelRequestEvidence(proof)?.responseComplete !== true) throw Object.assign(new Error('规格回执缺少原生完整响应证据。'), { code: 'receipt_failed' });
            entry.receiptEvidence = proof;
            if (!accepting || receipt || receiptError) throw Object.assign(new Error('无效或重复规格回执。'), { code: 'receipt_failed' });
            const captured = specificationReceipt(value); receipt = captured.receipt;
            if (captured.credentialResponse) receiptError = 'credential_response';
            Object.assign(attempt, { model: receipt.model, usage: { ...receipt.usage }, finishReason: receipt.finishReason, receiptState: 'writing' });
            entry.receiptSettled = false;
            receiptWrites = Promise.resolve().then(() => this.writeSpecificationReceipt(project, run, attempt, receipt, entry.controller.signal)).then(metadata => {
              metadata = specificationReceiptInfo(metadata, attempt.id);
              entry.receiptSettled = true; release();
              if (accepting && !entry.controller.signal.aborted && !this.closed && this.specification.get(run.id) === entry) {
                attempt.receipt = metadata; attempt.receiptState = 'saved';
                if (modelPrice) attempt.costEstimate = estimateModelCall(receipt, modelPrice);
              }
            }).catch(() => {
              entry.receiptSettled = true; release(); if (accepting && !entry.controller.signal.aborted) attempt.receiptState = 'failed';
              throw Object.assign(new Error('规格回执写入失败。'), { code: 'receipt_failed' });
            });
            void receiptWrites.catch(() => {}); return Promise.race([receiptWrites, interrupted]);
          } catch (error) { receiptError = ['credential_response', 'stale_revision', 'cancelled', 'model_timeout'].includes(error.code) ? error.code : 'receipt_failed'; throw Object.assign(new Error('规格回执未被接受。'), { code: receiptError }); }
        } });
        return Promise.resolve(entry.nativeRequest).then(result => { entry.nativeResult = result; return result; }, error => { entry.nativeError = error; throw error; });
      }).finally(() => { entry.requestSettled = true; release(); });
      const result = await Promise.race([request, interrupted]);
      this.assertSpecificationCurrent(project, run, entry); await Promise.race([receiptWrites, interrupted]); this.assertSpecificationCurrent(project, run, entry);
      if (this.planningEvidence(entry)?.responseComplete !== true) throw Object.assign(new Error('规格原生传输尚未完整核对。'), { code: 'transport_error' });
      if (receiptError) throw Object.assign(new Error('规格回执被拒绝。'), { code: receiptError });
      if (!receipt || !attempt.receipt || attempt.receiptState !== 'saved') throw Object.assign(new Error('规格缺少已保存的私有回执。'), { code: 'receipt_failed' });
      const normalized = await specificationFromReceipt(receipt, source.content, entry.projectName, { signal: entry.controller.signal, timeoutMs: Math.max(1, entry.deadline - Date.now()), usePlatformDefaults: run.workflowVersion === 2, confirmedSources: confirmedSourceText(run), quoteSources: planningQuoteSources(run, project.source) });
      this.assertSpecificationCurrent(project, run, entry);
      const copied = specificationData(result);
      if (contentRevision(copied) !== contentRevision(normalized)) throw Object.assign(new Error('规格与私有回执不等价。'), { code: 'invalid_model_response' });
      attempt.status = 'validated'; return copied;
    } catch (error) {
      const known = new Set(['invalid_input', 'transport_error', 'http_error', 'response_error', 'response_too_large', 'receipt_failed', 'credential_response', 'abnormal_finish', 'invalid_model_response', 'model_timeout', 'cancelled', 'stale_revision', 'persistence_failed']);
      throw failure(entry.timedOut ? 'model_timeout' : entry.controller.signal.aborted || this.closed ? 'cancelled' : receiptError ?? (known.has(error.code) ? error.code : 'invalid_model_response'), error);
    } finally {
      accepting = false; clearTimeout(timer); if (aborted) entry.controller.signal.removeEventListener('abort', aborted);
      this.finalizePlanningAttempt(entry, attempt);
      if (receipt && this.planningEvidence(entry)?.responseComplete !== true) attempt.receiptState = 'unconfirmed';
      if (!entry.receiptSettled) attempt.receiptState = 'unconfirmed';
      attempt.finishedAt = new Date().toISOString(); release();
      try {
        try { await this.persist(project); } catch { attempt.persistenceStatus = 'failed'; throw failure('persistence_failed'); }
        if (attempt.status === 'validated') {
          try { this.assertSpecificationCurrent(project, run, entry); }
          catch (error) { throw failure(entry.timedOut ? 'model_timeout' : this.closed ? 'cancelled' : error.code === 'stale_revision' ? 'stale_revision' : 'cancelled'); }
        }
      } finally { entry.finalized = true; release(); if (this.specification.get(entry.runId) === entry) this.specification.delete(entry.runId); }
    }
  }

  async persist(project) {
    try { await this.store.save(project); }
    catch { throw Object.assign(new Error('运行记录保存失败，请保留现场并检查本地存储后重试。'), { code: 'persistence_failed' }); }
  }

  assertEngineeringCurrent(project, run, entry) {
    if (entry.deadline && Date.now() >= entry.deadline) { entry.timedOut = true; entry.controller.abort(); }
    if (this.closed || entry.controller.signal.aborted || this.engineering.get(run.id) !== entry) throw Object.assign(new Error('工程规划已停止，不能发布迟到结果。'), { code: 'cancelled' });
    try {
      assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), entry.sourceRevision);
      assertCurrentRevision(run.sourceRevision, entry.sourceRevision);
      assertCurrentRevision(run.specRevision, entry.specRevision);
      assertSpecApproval(run);
    } catch { throw Object.assign(new Error('工程规划的规格或需求版本已失效。'), { code: 'stale_revision' }); }
  }

  engineeringReceiptMetadata(receipt) {
    const finishes = new Set(['stop', 'length', 'content_filter', 'tool_calls', 'function_call', 'insufficient_system_resource', 'unknown']);
    if (!receipt || Object.keys(receipt).sort().join(',') !== 'content,finishReason,model,usage' || typeof receipt.content !== 'string' || Buffer.byteLength(receipt.content) > 256 * 1024 || typeof receipt.model !== 'string' || !receipt.model.trim() || receipt.model.length > 200 || !finishes.has(receipt.finishReason)) throw new Error('receipt_failed');
    const usage = receipt.usage;
    if (!usage || Object.keys(usage).sort().join(',') !== 'inputTokens,outputTokens' || !Object.values(usage).every(value => value === null || Number.isSafeInteger(value) && value >= 0)) throw new Error('receipt_failed');
    return { model: receipt.model, usage: { ...usage }, finishReason: receipt.finishReason };
  }

  async writeEngineeringReceipt(project, run, attempt, receipt, signal) {
    const check = () => { if (signal?.aborted) throw Object.assign(new Error('回执保存已中断。'), { code: 'receipt_failed' }); };
    check();
    // Only server-created UUIDs may form private file names; never accept a caller path.
    if (![project.id, run.id, attempt.id].every(id => /^[0-9a-f-]{36}$/u.test(id))) throw new Error('receipt_failed');
    let directory = this.store.directory;
    const base = await lstat(directory);
    check();
    if (!base.isDirectory() || base.isSymbolicLink()) throw new Error('receipt_failed');
    for (const segment of ['.private', 'engineering-receipts', project.id, run.id]) {
      directory = path.join(directory, segment);
      await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      check();
      const stat = await lstat(directory);
      check();
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('receipt_failed');
    }
    const contents = JSON.stringify({ model: receipt.model, finishReason: receipt.finishReason, usage: receipt.usage, content: receipt.content });
    check();
    await writeFile(path.join(directory, `${attempt.id}.json`), contents, { flag: 'wx', mode: 0o600, signal });
    check();
    return { id: attempt.id, sha256: createHash('sha256').update(contents).digest('hex'), bytes: Buffer.byteLength(contents) };
  }

  async readEngineeringReceipt(project, run, attempt) {
    if (![project.id, run.id, attempt?.id].every(id => typeof id === 'string' && /^[0-9a-f-]{36}$/u.test(id)) || !attempt.receipt || attempt.receiptState !== 'saved') throw new HttpError(409, '没有可重新校验的工程草案。');
    const filename = path.join(this.store.directory, '.private', 'engineering-receipts', project.id, run.id, `${attempt.id}.json`);
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new HttpError(409, '工程草案回执不是普通文件，不能重新校验。');
    const bytes = await readFile(filename);
    if (bytes.length !== attempt.receipt.bytes || createHash('sha256').update(bytes).digest('hex') !== attempt.receipt.sha256) throw new HttpError(409, '工程草案回执已变化，不能重新校验。');
    let raw;
    try { raw = JSON.parse(bytes.toString('utf8')); } catch { throw new HttpError(409, '工程草案回执不是有效JSON，不能免费重新校验。'); }
    const receipt = { model: raw.model, finishReason: raw.finishReason, usage: raw.usage, content: raw.content };
    this.engineeringReceiptMetadata(receipt);
    return receipt;
  }

  async engineeringRepairDraft(project, run, entry, attempt) {
    if (attempt?.specRevision !== entry.specRevision || attempt.sourceRevision !== entry.sourceRevision
      || attempt.requestState !== 'settled' || attempt.receiptState !== 'saved' || attempt.finishReason !== 'stop'
      || !Number.isSafeInteger(attempt.receipt?.bytes) || attempt.receipt.bytes > ENGINEERING_REPAIR_DRAFT_BYTES) return undefined;
    try {
      const receipt = await this.readEngineeringReceipt(project, run, attempt);
      const proposal = parseEngineeringProposal(receipt.content);
      if (proposal && typeof proposal === 'object' && !Array.isArray(proposal)) return JSON.stringify(proposal);
    } catch { /* A previous draft is optional repair input. */ }
    return undefined;
  }

  engineeringTimeRemaining(run) {
    const budget = this.engineeringBudget(run);
    const window = run.engineeringRepairWindows?.at(-1);
    if (window) {
      const started = Date.parse(window.startedAt), deadline = Date.parse(window.deadline);
      if (window.reason !== 'explicit_engineering_repair' || window.specRevision !== run.specRevision || window.sourceRevision !== run.sourceRevision
        || !Number.isFinite(started) || !Number.isFinite(deadline) || deadline <= started || deadline - started > budget.totalTimeoutMs
        || started > Date.now() + 1000) return 0;
      return Math.max(0, deadline - Date.now());
    }
    const historyTimes = (run.engineeringHistory ?? []).map(attempt => Date.parse(attempt.startedAt)).filter(Number.isFinite);
    const since = budget.maxCalls === null ? run.engineeringBatchStartedAt ?? run.engineeringStartedAt : run.engineeringStartedAt;
    const started = since ? Date.parse(since) : historyTimes.length ? Math.min(...historyTimes) : NaN;
    if (!Number.isFinite(started)) return (run.engineeringCalls ?? 0) > 0 || (run.engineeringHistory?.length ?? 0) > 0 || run.engineeringStartedAt !== undefined ? 0 : budget.totalTimeoutMs;
    return Math.max(0, budget.totalTimeoutMs - (Date.now() - started));
  }

  renewEngineeringRepairWindow(run) {
    if (this.engineeringTimeRemaining(run) > 0) return false;
    if (!this.automaticEngineeringRepairIssue(run) || this.engineeringRemaining(run) === 0 || this.hasSpecificationWork(run.projectId)) {
      throw new HttpError(409, '工程修复没有可续用的调用余额或仍有在途工作。');
    }
    const started = Date.now(), budget = this.engineeringBudget(run);
    run.engineeringRepairWindows ??= [];
    run.engineeringRepairWindows.push({ reason: 'explicit_engineering_repair', planRevision: run.planRevision,
      specRevision: run.specRevision, sourceRevision: run.sourceRevision, startedAt: new Date(started).toISOString(),
      deadline: new Date(started + budget.totalTimeoutMs).toISOString(), remainingCalls: this.engineeringRemaining(run) });
    return true;
  }

  engineeringDraft(project, run) {
    assertSpecApproval(run);
    if (run.engineeringPlan) {
      const draft = assertEngineeringAlignment(run);
      assertAutomaticEngineeringGraph(run, draft);
      return Promise.resolve(draft);
    }
    let entry = this.engineering.get(run.id);
    if (entry && (entry.specRevision !== run.specRevision || entry.sourceRevision !== run.sourceRevision)) { entry.controller.abort(); this.engineering.delete(run.id); entry = null; }
    if (entry) return entry.promise;
    if (this.hasSpecificationWork(project.id)) return Promise.reject(Object.assign(new Error('前次规划请求或私有回执仍待核对，不能重复派发。'), { code: 'planning_pending' }));
    const budgetError = () => Object.assign(new Error('工程模型总时长预算已用尽；可重新校验保存草案或改用本地规则生成。'), { code: 'invalid_model_response', publicDetail: '工程模型总时长预算已用尽。' });
    const start = feedback => {
      const next = { projectId: project.id, runId: run.id, specRevision: run.specRevision, sourceRevision: run.sourceRevision, controller: new AbortController(), status: 'running', requestSettled: true, receiptSettled: true,
        timeoutMs: Math.max(1, Math.min(this.engineeringBudget(run).timeoutMs, this.engineeringTimeRemaining(run))) };
      this.engineering.set(run.id, next);
      const promise = this.requestEngineering(project, run, next, feedback);
      next.promise = promise;
      return { entry: next, promise };
    };
    const attempt = (feedback, previousDetail) => {
      if (this.engineeringRemaining(run) === 0) return Promise.reject(Object.assign(new Error('工程调用次数已用尽；可免费重新校验保存草案或改用本地规则生成。'), { code: 'budget_exhausted' }));
      if (this.engineeringTimeRemaining(run) <= 0) return Promise.reject(budgetError());
      run.engineeringStartedAt ??= [...(run.engineeringHistory ?? [])].map(attempt => attempt.startedAt).filter(value => Number.isFinite(Date.parse(value))).sort()[0] ?? new Date().toISOString();
      const active = start(feedback);
      const chain = active.promise.catch(error => {
        // Repairs share the frozen run budget and require confirmed transport.
        if (error?.code !== 'invalid_model_response' || !error.publicDetail || this.closed
          || this.engineering.get(run.id) !== active.entry || active.entry.controller.signal.aborted) throw error;
        if (error.publicDetail === previousDetail) throw Object.assign(new Error('工程草案连续返回相同校验错误，自动修正已停止；请重新校验保存草案或改用本地规则生成。'), { code: 'invalid_model_response', publicDetail: error.publicDetail });
        if (this.hasSpecificationWork(project.id)) throw error;
        if (this.engineeringTimeRemaining(run) <= 0) throw budgetError();
        addEvent(run, '工程草案未通过结构校验，正在根据具体原因继续自动修正。', 'architecture');
        this.engineering.delete(run.id);
        return attempt(error.publicDetail, error.publicDetail);
      });
      active.entry.promise = chain;
      return chain;
    };
    return attempt(run.engineeringRepairFeedback?.specRevision === run.specRevision ? run.engineeringRepairFeedback.feedback : '', null);
  }

  async requestEngineering(project, run, entry, feedback = '') {
    if (this.engineeringRemaining(run) === 0) throw Object.assign(new Error('工程调用次数已用尽。'), { code: 'budget_exhausted' });
    run.engineeringBudget = this.engineeringBudget(run);
    const attempt = { id: randomUUID(), attempt: (run.engineeringHistory?.length ?? 0) + 1, specRevision: entry.specRevision, sourceRevision: entry.sourceRevision, modelPolicyHash: engineeringModelPolicy.hash, status: 'running', startedAt: new Date().toISOString(), finishedAt: null, model: null, usage: { inputTokens: null, outputTokens: null }, finishReason: null, receipt: null, receiptState: 'not_received', requestState: 'not_started', transport: { version: 1, dispatched: false, responseComplete: false }, code: null };
    run.engineeringHistory ??= [];
    const previousAttempt = run.engineeringHistory.at(-1);
    run.engineeringHistory.push(attempt);
    this.engineeringPending.add(entry);
    let timer, receipt, modelPrice, receiptWrites = Promise.resolve(), accepting = true, aborted, receiptSettled = true;
    const release = () => { void this.reconcilePlanning(project, entry, attempt, this.engineeringPending); };
    const timeout = () => { entry.timedOut = true; entry.controller.abort(); };
    const failure = (code, error) => {
      if (this.engineering.get(run.id) === entry) delete run.engineeringPlan;
      attempt.code = code;
      const detail = typeof error?.publicDetail === 'string' && error.publicDetail ? error.publicDetail : null;
      if (detail) attempt.detail = detail;
      attempt.status = code === 'cancelled' ? 'interrupted' : 'failed'; entry.status = 'failed';
      const message = code === 'invalid_input' ? '工程设计输入检查未通过：请先应用平台默认网页方案并重新确认规格；直接重试不会补全方案。'
        : detail ? `工程设计草案未通过校验：${detail}` : `工程设计请求未被接受（${code}），未使用规则回退；请核对服务及预算。`;
      return Object.assign(new Error(message), { code, ...(detail ? { publicDetail: detail } : {}) });
    };
    try {
      this.assertEngineeringCurrent(project, run, entry);
      // Persist the reservation before dispatch. Unknown/failed calls never refund it.
      run.engineeringCalls = Math.max(run.engineeringCalls ?? 0, run.engineeringHistory.length - 1) + 1;
      await this.persist(project);
      this.assertEngineeringCurrent(project, run, entry);
      const callTimeoutMs = Math.max(1, Math.min(entry.timeoutMs ?? this.engineeringTimeoutMs, this.engineeringTimeRemaining(run)));
      entry.deadline = Date.now() + callTimeoutMs;
      timer = setTimeout(timeout, callTimeoutMs);
      const interrupted = new Promise((_, reject) => {
        aborted = () => reject(Object.assign(new Error('工程规划请求已停止。'), { code: entry.timedOut ? 'model_timeout' : 'cancelled' }));
        entry.controller.signal.addEventListener('abort', aborted, { once: true });
        if (entry.controller.signal.aborted) aborted();
      });
      // Observe a timeout during the durable intent write, before the request race is active.
      void interrupted.catch(() => {});
      attempt.requestState = 'dispatch_intent'; attempt.coordinationRequired = true; attempt.transport = { version: 1, dispatched: null, responseComplete: false };
      await this.persist(project); this.assertEngineeringCurrent(project, run, entry);
      entry.requestSettled = false;
      const request = Promise.resolve().then(async () => {
        const executableGraph = usesAutomaticTaskGraph(run);
        const previousDraft = executableGraph && feedback ? await this.engineeringRepairDraft(project, run, entry, previousAttempt) : undefined;
        this.assertEngineeringCurrent(project, run, entry);
        this.assertAutomaticDispatch?.(run);
        const model = this.planner.recordsModelPricing ? this.planner.createEngineeringModel({ timeoutMs: callTimeoutMs, onModelPrice: price => { modelPrice = price; } })
          : (this.planner.createEngineeringModel ?? createEngineeringModel)();
        entry.providerInvoked = true;
        entry.nativeRequest = model({ spec: structuredClone(run.spec), binding: { projectId: project.id, runId: run.id, specRevision: entry.specRevision },
          ...(executableGraph ? { executableGraph: true } : {}), ...(feedback ? { feedback } : {}), ...(previousDraft ? { previousDraft } : {}), signal: entry.controller.signal, onReceipt: (value, proof) => {
          if (!accepting || receipt || this.closed || entry.controller.signal.aborted || this.engineering.get(run.id) !== entry) throw new Error('receipt_failed');
          if (getModelRequestEvidence(proof)?.responseComplete !== true) throw Object.assign(new Error('工程回执缺少原生完整响应证据。'), { code: 'receipt_failed' });
          entry.receiptEvidence = proof;
          receipt = structuredClone(value);
          // Transport-provided known usage is retained even if the private disk write fails.
          Object.assign(attempt, this.engineeringReceiptMetadata(receipt));
          attempt.receiptState = 'writing'; receiptSettled = false; entry.receiptSettled = false;
          receiptWrites = Promise.resolve().then(() => this.writeEngineeringReceipt(project, run, attempt, receipt, entry.controller.signal)).then(metadata => {
            receiptSettled = true; entry.receiptSettled = true; release();
            if (accepting && !entry.controller.signal.aborted && !this.closed && this.engineering.get(run.id) === entry) {
              attempt.receipt = metadata; attempt.receiptState = 'saved';
              if (modelPrice) attempt.costEstimate = estimateModelCall(receipt, modelPrice);
            }
          }, () => {
            receiptSettled = true; entry.receiptSettled = true; release();
            if (accepting && !entry.controller.signal.aborted) attempt.receiptState = 'failed';
            throw Object.assign(new Error('私有回执保存失败。'), { code: 'receipt_failed' });
          });
          // Observe even non-cooperative writers without letting their late
          // completion mutate a finalized attempt or hold cancellation open.
          void receiptWrites.catch(() => {});
          return Promise.race([receiptWrites, interrupted]);
        } });
        return Promise.resolve(entry.nativeRequest).then(result => { entry.nativeResult = result; return result; }, error => { entry.nativeError = error; throw error; });
      }).finally(() => { entry.requestSettled = true; release(); });
      const result = await Promise.race([request, interrupted]);
      this.assertEngineeringCurrent(project, run, entry);
      await Promise.race([receiptWrites, interrupted]);
      this.assertEngineeringCurrent(project, run, entry);
      if (this.planningEvidence(entry)?.responseComplete !== true) throw Object.assign(new Error('工程原生传输尚未完整核对。'), { code: 'transport_error' });
      const draft = validateEngineeringPlan({ proposal: result.proposal, spec: run.spec, binding: { projectId: project.id, runId: run.id, specRevision: entry.specRevision } });
      const receipted = receipt?.finishReason === 'stop' ? validateEngineeringPlan({ proposal: parseEngineeringProposal(receipt.content), spec: run.spec, binding: draft.binding }) : null;
      if (!attempt.receipt || result.modelPolicyHash !== engineeringModelPolicy.hash || result.hash !== draft.hash || receipted?.hash !== draft.hash || result.model !== receipt.model || contentRevision(result.usage) !== contentRevision(receipt.usage)) throw new Error('invalid_model_response');
      this.assertEngineeringCurrent(project, run, entry);
      let compiled;
      try { compiled = prepareEngineeringDraft(run, draft); }
      catch (error) {
        if (error.code !== 'unsupported_task_graph') throw error;
        throw Object.assign(new Error('自动交付的工程任务图未通过执行预检。'), { code: 'invalid_model_response', publicDetail: error.message });
      }
      if (compiled.normalizedArtifactOwners.length) attempt.normalizedArtifactOwners = compiled.normalizedArtifactOwners;
      if (compiled.normalizedIntegrationGate) attempt.normalizedIntegrationGate = compiled.normalizedIntegrationGate;
      run.engineeringPlan = structuredClone(compiled.plan);
      attempt.status = 'succeeded'; entry.status = 'succeeded';
      return run.engineeringPlan;
    } catch (error) {
      const known = new Set(['invalid_input', 'transport_error', 'http_error', 'response_error', 'response_too_large', 'receipt_failed', 'credential_response', 'abnormal_finish', 'invalid_model_response', 'model_timeout', 'cancelled', 'stale_revision', 'persistence_failed']);
      throw failure(entry.timedOut ? 'model_timeout' : entry.controller.signal.aborted || this.closed ? 'cancelled' : known.has(error.code) ? error.code : 'invalid_model_response', error);
    } finally {
      accepting = false; clearTimeout(timer); if (aborted) entry.controller.signal.removeEventListener('abort', aborted);
      this.finalizePlanningAttempt(entry, attempt);
      if (receipt && this.planningEvidence(entry)?.responseComplete !== true) attempt.receiptState = 'unconfirmed';
      if (receipt && !attempt.receipt && (!receiptSettled || attempt.receiptState === 'writing')) attempt.receiptState = 'unconfirmed';
      attempt.finishedAt = new Date().toISOString();
      try { await this.persist(project); }
      catch { attempt.persistenceStatus = 'failed'; throw failure('persistence_failed'); }
      finally { entry.finalized = true; release(); }
    }
  }

  state(run) {
    if (!this.runtime.has(run.id)) this.runtime.set(run.id, { driving: false, active: new Map(), actionBusy: false });
    return this.runtime.get(run.id);
  }

  blockDependents(run) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const stage of run.stages) {
        if (stage.status !== 'pending') continue;
        if (stage.dependsOn.some(id => ['failed', 'blocked'].includes(run.stages.find(s => s.id === id)?.status))) {
          stage.status = 'blocked';
          stage.error = '前置阶段失败，等待上游恢复。';
          addEvent(run, `${stage.title}被上游失败阻塞。`, stage.id);
          changed = true;
        }
      }
    }
  }

  async init() {
    for (const project of this.store.projects.values()) {
      let changed = false;
      for (const run of project.runs) {
        if (run.automaticDelivery?.engine === 'candidate') continue;
        if (run.engineeringBudget) { const tightened = this.engineeringBudget(run); if (contentRevision(tightened) !== contentRevision(run.engineeringBudget)) { run.engineeringBudget = tightened; changed = true; } }
        if (run.specificationBudget) {
          const budget = run.specificationBudget, tightened = this.specificationBudget(run);
          if (contentRevision(tightened) !== contentRevision(budget)) { run.specificationBudget = tightened; changed = true; }
        }
        for (const attempt of [...(run.specificationHistory ?? []), ...(run.engineeringHistory ?? []), ...(run.planningIssueHistory ?? [])]) {
          const interrupted = ['running', 'validated'].includes(attempt.status);
          const legacyUnknown = !attempt.transport && attempt.receiptState !== 'saved' && ['transport_error', 'response_error', 'response_too_large', 'model_timeout', 'cancelled', 'service_restart'].includes(attempt.code);
          if (interrupted || legacyUnknown || attempt.requestState === 'unconfirmed' || attempt.requestState === 'dispatch_intent' || attempt.coordinationRequired && !attempt.coordination?.resolved) {
            const notSent = attempt.transport?.version === 1 && attempt.transport.dispatched === false && attempt.requestState === 'not_started';
            const stopped = attempt.transport?.version === 1 && attempt.transport.responseComplete === true && attempt.receiptState !== 'writing' && attempt.receiptState !== 'unconfirmed';
            if (interrupted) { attempt.status = 'interrupted'; attempt.code = 'service_restart'; attempt.finishedAt = new Date().toISOString(); }
            if (!attempt.coordination?.resolved) { attempt.coordinationRequired = !notSent && !stopped; attempt.requestState = notSent ? 'not_started' : stopped ? 'settled' : 'unconfirmed'; }
            if (attempt.receiptState === 'writing') attempt.receiptState = 'unconfirmed'; changed = true;
          }
        }
        if (this.sourceSuperseded(project, run)) continue;
        if (!['running', 'paused'].includes(run.status)) continue;
        changed = true;
        for (const attempt of run.engineeringHistory ?? []) if (attempt.status === 'running') {
          attempt.status = 'interrupted'; attempt.code = 'service_restart'; attempt.finishedAt = new Date().toISOString();
        }
        if (run.stages.every(stage => stage.status === 'succeeded')) {
          run.status = 'succeeded';
          addEvent(run, '服务重启后确认所有阶段均已完成。', null, 'success');
          continue;
        }
        const interrupted = run.stages.filter(stage => stage.status === 'running');
        if (!interrupted.length && !run.stages.some(stage => stage.status === 'failed')) {
          const pending = run.stages.find(stage => stage.status === 'pending');
          if (pending) interrupted.push(pending);
        }
        for (const stage of interrupted) {
          stage.status = 'failed';
          stage.error = '上次运行因服务重启中断，请重试该阶段。';
          stage.finishedAt = new Date().toISOString();
          stage.history ??= [];
          stage.history.push({ attempt: stage.attempt, status: 'failed', code: 'service_restart', startedAt: stage.startedAt, finishedAt: stage.finishedAt, error: stage.error });
        }
        this.blockDependents(run);
        run.status = 'failed';
        addEvent(run, '上次运行已中断，成功产物已保留，可重试失败阶段。', null, 'error');
      }
      if (changed) await this.persist(project);
    }
  }

  inheritedClarifications(project, requestedRunId) {
    const versions = project.sourceVersions;
    if (!Array.isArray(versions) || versions.length < 2) return null;
    const previousRevision = versions.at(-2)?.revision;
    if (!previousRevision) return null;
    let previous;
    if (requestedRunId !== undefined) {
      if (typeof requestedRunId !== 'string' || !requestedRunId) throw new HttpError(400, '继承运行编号无效。');
      previous = project.runs.find(run => run.id === requestedRunId);
      if (!previous) throw new HttpError(404, '未找到要继承的历史运行。');
      if (previous.sourceRevision !== previousRevision) throw new HttpError(409, '只能继承上一输入版本的运行。');
    } else {
      previous = [...project.runs].reverse().find(run => run.sourceRevision === previousRevision
        && (run.clarificationHistory?.length || run.specQuestions?.some(question => String(question.answer ?? '').trim())));
    }
    if (!previous) return null;
    const normalize = question => question.trim().replace(/\s+/gu, ' ').toLowerCase();
    const seen = new Set(), rounds = [];
    const add = (bag, question, answer, extras) => {
      if (typeof question !== 'string' || typeof answer !== 'string' || !answer.trim()) return;
      const key = normalize(question);
      if (!key || seen.has(key)) return;
      seen.add(key); bag.push({ ...extras, question, answer: answer.trim(), blocking: false, inherited: true });
    };
    const initial = [];
    for (const question of previous.specQuestions ?? []) add(initial, question.question, question.answer, { id: question.id });
    if (initial.length) rounds.push({ kind: 'inherited', fromRunId: previous.id, originalKind: 'spec_questions', revision: previous.specRevision ?? previous.sourceRevision,
      at: previous.updatedAt ?? previous.createdAt ?? new Date().toISOString(), answers: initial });
    for (const round of previous.clarificationHistory ?? []) {
      const answers = [];
      for (const question of round.answers ?? []) add(answers, question.question, question.answer, { id: question.id, ...(question.field ? { field: question.field } : {}) });
      if (answers.length) rounds.push({ kind: 'inherited', fromRunId: previous.id, originalKind: round.kind ?? 'clarification',
        revision: round.revision ?? previous.sourceRevision, at: round.at ?? previous.updatedAt ?? new Date().toISOString(), answers });
    }
    while (rounds.length > 1 && planningSourceText({ sourceSnapshot: project.source, clarificationHistory: rounds }, project.source).length > 100000) rounds.shift();
    while (rounds.length === 1 && rounds[0].answers.length && planningSourceText({ sourceSnapshot: project.source, clarificationHistory: rounds }, project.source).length > 100000) rounds[0].answers.pop();
    if (!rounds.length || !rounds[0].answers.length) return null;
    const answers = rounds.flatMap(round => round.answers);
    return { history: rounds, metadata: { runId: previous.id, sourceRevision: previous.sourceRevision, specRevision: previous.specRevision ?? null,
      at: new Date().toISOString(), answerCount: answers.length } };
  }

  async createRun(projectId, options = {}, { automaticDelivery, budget, saveAuthorization } = {}) {
    const { mode = 'local', failOnceStage, inheritFromRunId, expectedSourceRevision, expectedSourceGeneration, specificationReview } = options;
    if (this.closed) throw new HttpError(409, '服务正在停止，请稍后重试。');
    if (specificationReview !== undefined && specificationReview !== 'required') {
      throw new HttpError(400, 'specificationReview 必须为 required。');
    }
    const project = this.store.get(projectId);
    if (this.projectActions.has(projectId)) throw new HttpError(409, '该项目正在保存操作，请稍后重试。');
    this.assertProjectAvailable(project);
    if (this.hasSpecificationWork(projectId)) throw new HttpError(409, '该项目仍有规格请求或私有回执待核对。');
    if (this.projectAdmissions.has(projectId)) throw new HttpError(409, '项目正在创建运行，请稍后重试。');
    this.projectAdmissions.add(projectId);
    try {
    const expectsRevision = Object.hasOwn(options, 'expectedSourceRevision'), expectsGeneration = Object.hasOwn(options, 'expectedSourceGeneration');
    if (expectsRevision || expectsGeneration) {
      if (!expectsRevision || !expectsGeneration || typeof expectedSourceRevision !== 'string' || !/^[0-9a-f]{64}$/u.test(expectedSourceRevision)
        || !Number.isSafeInteger(expectedSourceGeneration) || expectedSourceGeneration < 0) throw new HttpError(400, '请同时提供有效的需求内容版本和输入代次。');
      // Admission blocks source publication until this run is persisted. Keep
      // this comparison and the source snapshot in the same synchronous turn.
      const current = this.store.getSourceVersion(projectId);
      if (current.revision !== expectedSourceRevision || current.generation !== expectedSourceGeneration) throw new HttpError(409, '需求版本已变化，请刷新核对后再重新规划。');
    }
    const freshAutomatic = mode === 'model' && automaticDelivery?.status === 'queued'
      && automaticDelivery.stage === 'spec' && typeof saveAuthorization === 'function';
    if (project.runs.some(run => this.planningPeerBlocks(project, run, freshAutomatic))) {
      throw new HttpError(409, '该项目已有活动运行，请先完成或恢复它。');
    }
    if (!['local', 'model'].includes(mode)) throw new HttpError(400, '请选择本地规则或模型模式。');
    if (mode === 'model' && !this.planner.getModelConfig().configured) throw new HttpError(400, '尚未配置规格模型。请在「API 服务」添加模型，再到「Agent 角色」为需求分析选择服务，或使用本地规则模式。');
    if (failOnceStage && !['architecture', 'tasks', 'review'].includes(failOnceStage)) throw new HttpError(400, '不支持该演示故障阶段。');
    const now = new Date().toISOString(), inherited = this.inheritedClarifications(project, inheritFromRunId);
    const run = {
      id: randomUUID(), projectId, mode, workflowVersion: 2, verificationBehaviorVersion: 1, status: 'running', createdAt: now, updatedAt: now,
      sourceSnapshot: structuredClone(project.source), sourceRevision: contentRevision(project.source),
      sourceGeneration: project.sourceGeneration ?? 0,
      specRevision: null, planRevision: null, specVersion: 0, planVersion: 0, specQuestions: [],
      approvals: { spec: null, plan: null }, revisionHistory: { spec: [], plan: [] }, decisions: [],
      ...(specificationReview === 'required' ? { specReview: { required: true, currentRoundId: null, rounds: [] } } : {}),
      stages: WORKFLOW.map(stage => ({ ...stage, dependsOn: [...stage.dependsOn], status: 'pending', attempt: 0, startedAt: null, finishedAt: null, error: null, history: [] })),
      spec: null, tasks: [], artifacts: [], events: [], review: null, feedback: '', approvedAt: null,
      clarificationHistory: inherited?.history ?? [],
      ...(automaticDelivery ? { automaticDelivery,
        specificationBudget: { ...this.specificationBudget({}), maxCalls: effectiveCallLimit(this.specificationMaxCalls, budget.specificationMaxCalls) },
        engineeringBudget: { ...this.engineeringBudget({}), maxCalls: effectiveCallLimit(this.engineeringMaxCalls, budget.engineeringMaxCalls) },
      } : {}),
      ...(inherited?.metadata ? { inheritedFrom: inherited.metadata } : {}),
      simulation: failOnceStage ? { failOnceStage } : null,
    };
    addEvent(run, `已冻结需求快照，开始${mode === 'model' ? '模型' : '本地规则'}规划。`);
    if (inherited) addEvent(run, `已继承上一版运行 ${inherited.metadata.runId.slice(-8)} 的 ${inherited.metadata.answerCount} 条回答；新版正文优先，仍需重新确认规格。`);
    if (failOnceStage) addEvent(run, '已启用演示故障：指定阶段首次尝试将失败，重试后正常执行。');
    if (saveAuthorization) await saveAuthorization(run);
    project.runs.push(run);
    await this.persist(project);
    this.schedule(project, run);
    return run;
    } finally { this.projectAdmissions.delete(projectId); }
  }

  schedule(project, run) {
    if (run.automaticDelivery?.engine === 'candidate') return;
    if (!this.closed && !this.projectCheckpoints.has(project.id) && !this.sourceSuperseded(project, run)) queueMicrotask(() => this.drive(project, run).catch(error => {
      if (this.projectCheckpoints.has(project.id) || this.sourceSuperseded(project, run)) return;
      run.status = 'failed';
      addEvent(run, `调度器无法继续：${error.message}`, null, 'error');
      this.persist(project).catch(() => {});
    }));
  }

  async drive(project, run) {
    const state = this.state(run);
    if (state.driving || state.actionBusy || this.closed || this.projectAdmissions.has(project.id) || this.projectCheckpoints.has(project.id) || this.sourceSuperseded(project, run)) return;
    state.driving = true;
    let resolveIdle;
    state.driveIdle = new Promise(resolve => { resolveIdle = resolve; });
    try {
      this.blockDependents(run);
      if (run.status === 'paused') {
        if (state.active.size === 0 && run.stages.some(stage => stage.status === 'failed')) {
          run.status = 'failed';
          addEvent(run, '暂停前启动的阶段执行失败，请查看错误并重试。', null, 'error');
          await this.persist(project);
        }
        return;
      }
      if (run.status !== 'running') return;
      if (run.stages.every(stage => stage.status === 'succeeded')) {
        run.status = 'succeeded';
        addEvent(run, '文档已确认并导出，软件开发计划准备完成。', null, 'success');
        await this.persist(project);
        return;
      }
      if (run.workflowVersion === 2 && run.stages.find(stage => stage.id === 'spec')?.status === 'succeeded' && run.approvals?.spec?.revision !== run.specRevision) {
        run.status = 'awaiting_spec';
        addEvent(run, run.spec?.clarificationRequired || run.specQuestions?.some(item => item.blocking && !item.answer.trim())
          ? '需求仍待补充。请查看问题，提交答复后继续整理规格。'
          : run.specReview?.required ? run.automaticDelivery ? '规格草案已生成，等待自动规格评审与同版确认。'
            : '规格草案已生成。请完成多 Agent 评审并联合确认后再拆解任务。'
            : '规格草案已生成，请核对并确认后再拆解任务。');
        await this.persist(project);
        return;
      }
      const ready = run.stages.filter(stage => stage.status === 'pending' && stage.dependsOn.every(id => run.stages.find(s => s.id === id)?.status === 'succeeded'));
      for (const stage of ready) {
        if (this.projectCheckpoints.has(project.id) || this.sourceSuperseded(project, run)) return;
        if (state.active.size >= this.concurrency) break;
        if (stage.id === 'export' && (run.workflowVersion === 2 ? run.approvals?.plan?.revision !== run.planRevision || !run.planRevision : !run.approvedAt)) {
          run.status = 'awaiting_review';
          addEvent(run, '计划检查完成，请核对当前计划版本，确认后导出规划文档包。');
          await this.persist(project);
          return;
        }
        const promise = this.executeStage(project, run, stage).catch(() => {
          run.status = 'failed';
          addEvent(run, '运行记录保存失败，已停止后续派发；请保留现场并检查本地存储。', stage.id, 'error');
        }).finally(() => {
          state.active.delete(stage.id);
          this.schedule(project, run);
        });
        state.active.set(stage.id, promise);
      }
      if (state.active.size === 0) {
        if (run.stages.some(stage => ['failed', 'blocked'].includes(stage.status))) {
          run.status = 'failed';
          addEvent(run, '运行失败，已完成的分支与产物保留。查看失败阶段后可重试。', null, 'error');
        } else {
          run.status = 'failed';
          const pending = run.stages.find(stage => stage.status === 'pending');
          if (pending) { pending.status = 'failed'; pending.error = '计划无法继续，依赖关系或调度状态无效。'; }
          addEvent(run, '没有可执行阶段，请检查计划依赖。', null, 'error');
        }
        await this.persist(project);
      }
    } finally { state.driving = false; resolveIdle(); state.driveIdle = null; }
  }

  async executeStage(project, run, stage) {
    this.assertProjectAvailable(project, run);
    const specRevision = run.specRevision, sourceRevision = run.sourceRevision ?? contentRevision(run.sourceSnapshot ?? project.source);
    let specificationPublication;
    stage.status = 'running';
    stage.attempt++;
    stage.startedAt = new Date().toISOString();
    stage.finishedAt = null;
    stage.error = null;
    addEvent(run, `${stage.title}开始，第 ${stage.attempt} 次尝试。`, stage.id);
    try {
      await this.persist(project);
      if (this.stepDelayMs) await delay(this.stepDelayMs);
      if (run.simulation?.failOnceStage === stage.id && stage.attempt === 1) throw new Error('演示故障：本次尝试主动失败。可重试该阶段以观察分支保留与恢复。');
      const result = await this.performStage(project, run, stage);
      if (this.projectCheckpoints.has(project.id) || this.sourceSuperseded(project, run)) throw new HttpError(409, '输入版本已失效，未发布阶段结果。');
      if (stage.id === 'spec' && run.mode === 'model') {
        if (this.closed || this.store.get(project.id) !== project || !project.runs.includes(run) || contentRevision(run.sourceSnapshot ?? project.source) !== sourceRevision || (run.sourceRevision ?? sourceRevision) !== sourceRevision || run.specRevision !== specRevision) throw Object.assign(new Error('规格所属版本已失效，未发布结果。'), { code: 'stale_revision' });
        specificationPublication = { fields: Object.fromEntries(Object.keys(result).filter(key => key !== 'artifacts').map(key => [key, { present: Object.hasOwn(run, key), value: run[key] }])), artifacts: [...run.artifacts], historyLength: stage.history.length };
        const attempt = run.specificationHistory.at(-1); attempt.status = 'succeeded';
      }
      if (this.usesEngineering(run) && ['architecture', 'tasks', 'review', 'export'].includes(stage.id)) {
        if (this.closed) throw new Error('服务已停止，未发布工程规划阶段结果。');
        assertCurrentRevision(run.specRevision, specRevision);
        assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), sourceRevision);
        assertCurrentRevision(run.sourceRevision, sourceRevision);
        assertSpecApproval(run);
      }
      const now = new Date().toISOString();
      for (const [key, value] of Object.entries(result)) if (key !== 'artifacts') run[key] = value;
      for (const artifact of result.artifacts ?? []) {
        run.artifacts = run.artifacts.filter(existing => existing.name !== artifact.name);
        run.artifacts.push({ ...artifact, title: titles[artifact.name] ?? artifact.name, stageId: stage.id, createdAt: now });
      }
      stage.status = 'succeeded';
      stage.finishedAt = now;
      if (run.workflowVersion === 2 && stage.id === 'review' && !run.planRevision) {
        if (run.planVersion >= MAX_PLANNING_VERSIONS) throw new Error('计划版本已达到上限，请新建运行。');
        if (isModuleWorkflow(run.engineeringPlan, run.tasks)) run.dependencyExecution = true;
        run.planRevision = planningRevision(run);
        run.planVersion++;
      }
      stage.history.push({ attempt: stage.attempt, status: 'succeeded', startedAt: stage.startedAt, finishedAt: now, error: null });
      if (stage.id === 'spec' && run.workflowVersion === 2 && (run.spec?.clarificationRequired || run.specQuestions?.some(item => item.blocking && !item.answer.trim()))) {
        addEvent(run, '已保存规格草案，等待补充需求。', stage.id);
      } else addEvent(run, `${stage.title}完成${result.artifacts?.length ? `，生成 ${result.artifacts.map(a => a.name).join('、')}` : ''}。`, stage.id, 'success');
      await this.persist(project);
    } catch (error) {
      if (stage.id === 'spec' && run.mode === 'model') {
        if (specificationPublication) {
          for (const [key, prior] of Object.entries(specificationPublication.fields)) { if (prior.present) run[key] = prior.value; else delete run[key]; }
          run.artifacts = specificationPublication.artifacts; stage.history.length = specificationPublication.historyLength;
        }
        const attempt = run.specificationHistory?.at(-1);
        if (attempt && ['validated', 'succeeded'].includes(attempt.status)) {
          attempt.status = 'failed';
          if (error.code === 'persistence_failed') attempt.code = 'persistence_failed';
          else if (error.isSpecValidation) {
            const detail = specificationFailure('invalid_model_response', error.reason ?? 'malformed_spec_fields', error.requirementIndex, { requirementTitle: error.requirementTitle, field: error.field, detail: error.publicDetail ?? error.message });
            Object.assign(attempt, { code: 'invalid_model_response', reason: detail.reason, message: detail.message, ...(detail.requirementIndex ? { requirementIndex: detail.requirementIndex } : {}), ...(detail.requirementTitle ? { requirementTitle: detail.requirementTitle } : {}), ...(detail.detail ? { detail: detail.detail } : {}) });
          } else attempt.code = 'stale_revision';
        }
      }
      stage.status = 'failed';
      stage.finishedAt = new Date().toISOString();
      stage.error = error.message || '阶段执行失败。';
      stage.history.push({ attempt: stage.attempt, status: 'failed', startedAt: stage.startedAt, finishedAt: stage.finishedAt, error: stage.error });
      addEvent(run, `${stage.title}失败：${stage.error}`, stage.id, 'error');
      this.blockDependents(run);
      await this.persist(project);
    }
  }

  inheritedAnswers(run) {
    const normalize = question => question.trim().replace(/\s+/gu, ' ').toLowerCase(), answers = new Map();
    for (const round of run.clarificationHistory ?? []) if (round.kind === 'inherited') for (const item of round.answers ?? []) {
      if (typeof item.question === 'string' && typeof item.answer === 'string' && item.answer.trim()) answers.set(normalize(item.question), item.answer.trim());
    }
    return answers;
  }

  recordedMeetingDecisions(run) {
    const answerKey = (id, question, answer) => contentRevision([id, question, answer]);
    const confirmed = new Set((run.clarificationHistory ?? []).filter(item => item.kind === 'specification_meeting_decision')
      .flatMap(item => item.answers.map(answer => answerKey(answer.id, answer.question, answer.answer))));
    const present = Array.isArray(run.spec?.meetingDecisions) ? run.spec.meetingDecisions : [];
    const savedSources = new Set(present.filter(item => item?.basis === '原文或已确认答复').map(contentRevision));
    const stored = (run.specReview?.rounds ?? []).flatMap(round => {
      const user = (round.issues ?? []).flatMap(issue => {
        const decision = issue.resolution;
        return decision?.issueId === issue.id && decision.basis === '用户明确裁决'
          && decision.fromSpecRevision === round.binding.specRevision
          && confirmed.has(answerKey(issue.id, decision.question, decision.answer)) ? [decision] : [];
      });
      const source = round.status === 'superseded'
        ? (round.sourceResolutions ?? []).filter(decision => savedSources.has(contentRevision(decision))) : [];
      return [...user, ...source];
    });
    return [...new Map(stored.map(decision => [contentRevision(decision), decision])).values()];
  }

  prepareSpec(project, run, raw, previous = [], answers = {}, { modelDraft = false, meetingDecisions = [] } = {}) {
    const spec = applyPlatformDefaults(raw); delete spec.sourceClarifications;
    // Decision history comes from saved review evidence and the internal answer
    // action. Draft input, whether edited by the user or returned by a model, cannot approve an issue.
    delete spec.meetingDecisions;
    const recorded = [...this.recordedMeetingDecisions(run), ...meetingDecisions];
    if (recorded.length) spec.meetingDecisions = structuredClone(recorded);
    if (run.clarificationHistory?.length) spec.sourceClarifications = structuredClone(run.clarificationHistory);
    const sources = clarificationSources(run);
    const currentSources = latestClarificationSources(run);
    delete spec.clarificationSources;
    if (sources.length) spec.clarificationSources = { version: 'confirmed-qa-v1', records: sources };
    if (modelDraft && usesExplicitScope(run)) {
      if (spec.clarificationRequired && hasUserClarification(run)) throw new HttpError(400, CLARIFICATION_LIMIT);
      if (spec.requirements?.length) {
        const deferred = new Set(spec.requirements.filter(item => citesDeferredScope(run, item.sourceQuote)).map(item => item.id));
        spec.requirements = spec.requirements.filter(item => !deferred.has(item.id))
          .map(item => Array.isArray(item.dependsOn) && item.dependsOn.some(id => deferred.has(id))
            ? { ...item, dependsOn: item.dependsOn.filter(id => !deferred.has(id)) } : item);
        if (!spec.requirements.length) throw new HttpError(400, '规格仅提取了待确认或后续事项，尚未形成首版可验收条款。');
      }
    }
    if (modelDraft && Array.isArray(spec.questions)) {
      if (usesExplicitScope(run) && spec.requirements?.length) spec.questions = [];
      else spec.questions = submittedClarifications(run)
        ? [...clarificationFollowUps(run).values()].map(item => item.question).filter(question => !technicalQuestion(question))
        : distinctClarificationQuestions(spec.questions);
    }
    const prior = previous.map(q => technicalQuestion(q.question) ? { ...q, answer: q.answer || '技术方案由平台固定，无需用户选型。' } : q);
    const result = preparePlanningSpec(spec, planningSourceText(run, project.source), prior, Object.fromEntries(Object.entries(answers).filter(([id]) => !previous.some(q => q.id === id && technicalQuestion(q.question)))), planningQuoteSources(run, project.source));
    for (const requirement of result.spec.requirements) {
      delete requirement.sourceRef; delete requirement.sourceRefs;
      if (sources.length) requirement.sourceRefs = currentSources.filter(record => record.decision === 'confirmed' && record.quotes.some(quote => quote.includes(requirement.sourceQuote))).map(record => record.id);
    }
    const inherited = this.inheritedAnswers(run);
    if (inherited.size) {
      for (const question of result.specQuestions) {
        if (String(question.answer ?? '').trim()) continue;
        const answer = inherited.get(question.question.trim().replace(/\s+/gu, ' ').toLowerCase());
        if (answer) { question.answer = answer; question.inherited = true; }
      }
      const next = new Map(result.specQuestions.map(question => [question.id, question]));
      for (const item of result.spec.clarifications ?? []) {
        const question = next.get(item.id);
        if (!question?.answer) continue;
        item.answer = question.answer;
        if (question.inherited) item.inherited = true;
      }
    }
    result.specRevision = contentRevision(result.spec);
    return result;
  }

  async performStage(project, run, stage) {
    const p = this.planner;
    const source = run.sourceSnapshot ?? project.source;
    if (run.workflowVersion === 2) assertCurrentRevision(contentRevision(source), run.sourceRevision);
    switch (stage.id) {
      case 'intake':
        if (!source.content.trim()) throw new Error('需求正文为空。');
        addEvent(run, `读取 ${source.filename}，共 ${source.content.length} 字符；原始文本只作为需求数据处理。`, stage.id);
        return {};
      case 'spec': {
        const workflowVersion = run.workflowVersion === 2 ? 2 : 1;
        const spec = run.mode === 'model' ? await this.requestSpecification(project, run, stage) : p.analyzeRequirements(source.content, project.name, { workflowVersion });
        if (run.workflowVersion !== 2) return { spec, artifacts: [{ name: 'spec.md', content: p.renderSpec(spec) }] };
        let result;
        try { result = this.prepareSpec(project, run, spec, [], {}, { modelDraft: run.mode === 'model' }); }
        catch (error) {
          // Validation of a model response is a specification failure, not a stale run.
          if (error instanceof HttpError && error.status === 400 && !error.isSpecValidation) { error.isSpecValidation = true; error.reason ??= 'malformed_spec_fields'; error.publicDetail ??= error.message; }
          throw error;
        }
        return { ...result, specVersion: (run.specVersion ?? 0) + 1, artifacts: [{ name: 'spec.md', content: this.renderSpec(result.spec) }] };
      }
      case 'architecture':
        if (run.workflowVersion === 2) assertSpecApproval(run);
        if (this.usesEngineering(run)) {
          const plan = await this.engineeringDraft(project, run);
          return { artifacts: [{ name: 'architecture.md', content: renderEngineeringArchitecture(plan) }] };
        }
        return { artifacts: [{ name: 'architecture.md', content: `${p.renderArchitecture(run.spec)}${run.engineeringFallback ? `\n\n> 工程草案来源：模型工程请求失败后由用户显式选择本地规则生成；仍须计划确认。\n` : ''}` }] };
      case 'tasks': {
        if (run.workflowVersion === 2) assertSpecApproval(run);
        if (this.usesEngineering(run)) {
          const plan = await this.engineeringDraft(project, run), tasks = engineeringTasks(plan);
          validatePlanningTasks(run.spec, tasks); p.validateTaskGraph(tasks);
          return { tasks, artifacts: [{ name: 'task.md', content: renderEngineeringTasks(p, run.spec, tasks) }] };
        }
        const generated = p.generateTasks(run.spec, { workflowVersion: run.workflowVersion === 2 ? 2 : 1 });
        const tasks = run.workflowVersion === 2 ? validatePlanningTasks(run.spec, generated) : generated;
        p.validateTaskGraph(tasks);
        return { tasks, artifacts: [{ name: 'task.md', content: `${p.renderTasks(run.spec, tasks)}${run.engineeringFallback ? `\n\n> 工程任务来源：模型工程请求失败后由用户显式选择本地规则生成；仍须计划确认。\n` : ''}` }] };
      }
      case 'review': {
        if (run.workflowVersion === 2) { assertSpecApproval(run); validatePlanningTasks(run.spec, run.tasks); }
        if (run.engineeringPlan) assertEngineeringAlignment(run);
        const review = p.reviewPlan(run.spec, run.tasks);
        if (!review.passed) throw new Error(`计划检查未通过：${review.issues.join('；')}`);
        return { review, artifacts: [{ name: 'review.md', content: p.renderReview(review) }] };
      }
      case 'export':
        if (run.workflowVersion === 2) {
          assertSpecApproval(run);
          if (run.engineeringPlan) assertEngineeringAlignment(run);
          assertCurrentRevision(planningRevision(run), run.planRevision);
          if (run.approvals?.plan?.revision !== run.planRevision || run.approvals.plan.specRevision !== run.specRevision) throw new HttpError(409, '当前计划尚未确认。');
        }
        return { artifacts: [
          { name: 'handoff.md', content: p.renderHandoff(run.spec, run.tasks, run.review, run.feedback) },
          { name: 'plan.json', content: JSON.stringify({ project: project.name, runId: run.id, sourceFilename: source.filename, sourceRevision: run.sourceRevision, ...(run.sourceGeneration !== undefined ? { sourceGeneration: run.sourceGeneration } : {}), workflowVersion: run.workflowVersion, specRevision: run.specRevision, planRevision: run.planRevision, approvals: run.approvals, mode: run.mode, ...(run.clarificationHistory?.length ? { clarificationHistory: run.clarificationHistory } : {}), spec: run.spec, tasks: run.tasks, review: run.review, feedback: run.feedback, ...(run.dependencyExecution === true ? { dependencyExecution: true } : {}), ...(run.executionPreference ? { executionPreference: run.executionPreference } : {}), ...(run.engineeringPlan ? { engineeringPlan: run.engineeringPlan } : {}), ...(run.engineeringFallback ? { engineeringFallback: run.engineeringFallback } : {}), ...(run.inheritedFrom ? { inheritedFrom: run.inheritedFrom } : {}) }, null, 2) },
        ] };
      default: throw new Error('未知工作流阶段。');
    }
  }

  renderSpec(spec) {
    const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const answers = (spec.clarifications ?? []).map(item => `- ${item.id} ${escape(item.question)}\n  答复：${escape(item.answer || '尚未答复')}`);
    const sourceAnswers = (spec.sourceClarifications ?? []).flatMap(round => round.answers.map(q => `- ${round.kind === 'inherited' ? '[继承上一版] ' : ''}${escape(q.question)}\n  答复：${escape(q.answer)}`));
    const sourceNotes = (spec.clarificationSources?.records || []).map(record => `- ${record.id}：${escape(record.decision === 'confirmed' ? '已确认' : record.decision === 'rejected' ? '未采纳' : record.decision === 'unresolved' ? '需要进一步确认' : '已回答')}；问题：${escape(record.question)}；答复：${escape(record.answer)}`);
    const sourceSection = sourceNotes.length ? `\n\n## 问答来源关联\n\n${sourceNotes.join('\n')}` : '';
    const platform = spec.platformDefaults ? `\n\n## 平台默认交付方案\n\n${escape(spec.platformDefaults.description)}` : '';
    return `${sourceAnswers.length ? `## 用户补充的需求信息\n\n${sourceAnswers.join('\n')}\n\n` : ''}${this.planner.renderSpec(spec)}${platform}${sourceSection}${answers.length ? `\n\n## 结构化问题答复\n\n${answers.join('\n')}` : ''}`;
  }

  snapshot(run, kind) {
    return structuredClone({
      version: kind === 'spec' ? run.specVersion : run.planVersion,
      revision: kind === 'spec' ? run.specRevision : run.planRevision,
      specRevision: run.specRevision, at: new Date().toISOString(), spec: run.spec,
      specQuestions: run.specQuestions, tasks: run.tasks, artifacts: run.artifacts,
      stages: run.stages, review: run.review, approvals: run.approvals,
      ...(run.dependencyExecution === true ? { dependencyExecution: true } : {}),
      ...(run.executionPreference ? { executionPreference: run.executionPreference } : {}),
      ...(run.engineeringPlan ? { engineeringPlan: run.engineeringPlan, engineeringHistory: run.engineeringHistory } : {}),
      ...(run.engineeringFallback ? { engineeringFallback: run.engineeringFallback } : {}),
    });
  }

  resetStages(run, ids) {
    for (const stage of run.stages) if (ids.has(stage.id)) {
      stage.status = 'pending'; stage.error = null; stage.startedAt = null; stage.finishedAt = null;
    }
    run.artifacts = run.artifacts.filter(item => !ids.has(item.stageId));
  }

  specificationRemaining(run) {
    const { maxCalls } = this.specificationBudget(run);
    return maxCalls === null ? null : Math.max(0, maxCalls - Math.max(run.specificationCalls ?? 0, run.specificationHistory?.length ?? 0));
  }

  async savedSpecification(project, run) {
    const attempt = run.specificationHistory?.at(-1);
    const eligible = attempt?.status === 'failed' && attempt.code === 'invalid_model_response'
      || attempt?.status === 'interrupted' && attempt.code === 'service_restart';
    if (!eligible || attempt.receiptState !== 'saved' || attempt.requestState !== 'settled'
      || attempt.sourceRevision !== run.sourceRevision || attempt.inputRevision !== contentRevision(planningSourceText(run, project.source))) throw new HttpError(409, '没有与当前输入匹配的可重新校验响应。');
    const proof = contentRevision(attempt), source = planningSourceText(run, project.source), quotes = planningQuoteSources(run, project.source);
    const receipt = await readSpecificationReceipt(this.store.directory, project.id, run.id, structuredClone(attempt));
    const spec = await specificationFromReceipt(receipt, source, project.name, { timeoutMs: 5000, usePlatformDefaults: run.workflowVersion === 2, confirmedSources: confirmedSourceText(run), quoteSources: quotes });
    if (proof !== contentRevision(attempt) || source !== planningSourceText(run, project.source)) throw new HttpError(409, '保存响应或输入版本已变化，请刷新后重新核对。');
    return { attempt, proof, result: this.prepareSpec(project, run, spec, [], {}, { modelDraft: true }) };
  }

  specificationRepairAnswers(run) {
    const draft = run.specificationRepair;
    if (draft?.sourceRevision === run.sourceRevision && draft.answers && typeof draft.answers === 'object' && !Array.isArray(draft.answers)) return { ...draft.answers };
    const round = [...(run.clarificationHistory ?? [])].reverse().find(item => item?.kind === 'spec_repair');
    if (!round) return {};
    return Object.fromEntries((round.answers ?? []).filter(item => typeof item?.field === 'string' && typeof item.answer === 'string').map(item => [item.field, item.answer]));
  }

  describeEngineeringFailure(run) {
    if (!['architecture', 'tasks'].some(id => run.stages.find(stage => stage.id === id)?.status === 'failed')) return null;
    const attempt = [...(run.engineeringHistory ?? [])].reverse().find(item => item.status === 'failed');
    const timeRemainingMs = this.engineeringTimeRemaining(run);
    const remaining = this.engineeringRemaining(run), pending = this.hasSpecificationWork(run.projectId);
    const canRetry = remaining !== 0 && (remaining === null || timeRemainingMs > 0) && !pending;
    const canRevalidate = !pending && Boolean(attempt?.receiptState === 'saved' && attempt?.receipt && attempt.status !== 'running');
    return {
      code: pending ? 'planning_pending' : remaining === 0 ? 'budget_exhausted' : attempt?.code ?? 'invalid_model_response', attemptId: attempt?.id ?? null, remaining, timeRemainingMs, pending, canRetry, canRevalidate, canUseLocal: !pending && !run.engineeringPlan,
      message: '架构与任务共用一次工程设计请求；该草案未通过平台结构校验，因此两个阶段都没有生成结果。',
      ...(attempt?.detail ? { detail: attempt.detail } : {}),
      nextStep: pending ? '前次规划请求或私有回执仍待核对；没有远端完整响应及本地写入证据前，不能再次请求模型或切换需求。'
        : canRevalidate ? '可先尝试免费重新校验已保存的工程草案，不调用模型；若仍不符合规则，再决定是否重试。'
        : canRetry ? remaining === null ? '工程设计调用次数不限。手动重试会开始新一轮工程设计并请求模型。' : `工程设计还可尝试 ${remaining} 次，总时长预算还剩约 ${Math.ceil(timeRemainingMs / 1000)} 秒；重试会继续请求模型。`
          : remaining === 0 ? '工程调用次数已用尽；可免费重新校验保存草案或改用本地规则生成。'
          : '工程模型总时长预算已用尽；可重新校验保存草案或改用本地规则生成。',
    };
  }

  syncMeetingArtifacts(run) {
    const artifacts = meetingArtifacts(run), names = new Set(artifacts.map(item => item.name));
    run.artifacts = run.artifacts.filter(item => !names.has(item.name));
    run.artifacts.push(...artifacts.map(artifact => ({ ...artifact, stageId: 'spec', createdAt: new Date().toISOString() })));
  }

  modelMeetingRound(run, models) {
    const round = currentMeeting(run);
    const earlier = run.specReview.rounds.filter(item => item !== round && item.modelRequests);
    const bound = round.modelRequests?.configuration ?? earlier.at(-1)?.modelRequests.configuration;
    if (bound && bound !== models.fingerprint) throw new HttpError(409, '模型配置与已冻结的评审配置不同，请恢复该配置，或用新规划运行发起评审。');
    const used = earlier.flatMap(item => item.modelRequests.attempts)
      .reduce((count, attempt) => count + (attempt.used ?? attempt.reserved), 0);
    round.modelRequests ??= { configuration: models.fingerprint,
      limit: Math.max(0, Math.min(models.maxCalls - used, 2 * (4 * run.spec.requirements.length + 30))), attempts: [] };
    return round.modelRequests;
  }

  specificationMeetingRepair(run, round) {
    const attempts = run.specReview.repairAttempts ?? [];
    if (attempts.some(item => ['running', 'uncertain'].includes(item.status))) throw new HttpError(409, '此前规格返工请求仍待核对，已停止自动重发。');
    if (attempts.length >= SPECIFICATION_REPAIR_MAX_ATTEMPTS) throw new HttpError(409, '规格自动返工次数已用尽，请查看最新阻塞意见。');
    if (run.specVersion >= MAX_PLANNING_VERSIONS) throw new HttpError(409, '规格版本已达上限，请新建运行。');
    if (attempts.some(item => item.roundId === round.id && item.status === 'no_change')) throw new HttpError(409, '本版没有可安全应用的自动修订，请核对阻塞意见。');
    if (round.clarificationLimitReached) throw new HttpError(409, round.clarificationLimitReached);
    if (round.issues?.some(issue => issue.blocking && issue.status === 'open')) {
      throw new HttpError(409, '还有需裁决的业务问题，请先核对意见中的权限、范围或规则。');
    }
    const ids = new Set(run.spec.requirements.map(requirement => requirement.id));
    const blockers = (round.discussion?.routes ?? []).filter(item => item.blocking && item.status === 'open');
    const findings = blockers.filter(item => item.nodeId !== 'checklist' && item.kind !== 'human_decision' && item.requirementIds.length
      && item.requirementIds.every(id => ids.has(id)));
    if (!findings.length || findings.length !== blockers.length) throw new HttpError(409, '阻塞意见缺少可安全定位的规格条款，请核对问题分流。');
    return findings;
  }

  async applySpecificationMeetingRepair(project, run, state, round, models, findings, signal, checkAccess) {
    const allowedIds = new Set(findings.flatMap(finding => finding.requirementIds));
    const prior = run.specReview.repairAttempts?.filter(item => item.roundId === round.id && item.retryable).at(-1);
    const result = await models.repair({ spec: structuredClone(run.spec), source: structuredClone(run.sourceSnapshot),
      confirmedAnswers: structuredClone((run.clarificationHistory ?? []).flatMap(item => item.answers)),
      findings: structuredClone(findings), ...(prior ? { retryFeedback: '上一次响应未通过修订格式或条款范围校验。仅修改本轮意见明确涉及的编号，按规定字段输出。' } : {}), signal });
    checkAccess();
    if (round.binding.specRevision !== run.specRevision) throw new HttpError(409, '规格已换版，迟到的修订不会生效。');
    if (!result.changes.length) return { status: 'no_change', message: '没有可安全补齐的规格内容。请核对本轮阻塞及未定规则。', basis: result.basis };
    const seen = new Set();
    const spec = structuredClone(run.spec);
    for (const { requirementId, description, acceptance, formatAcceptance } of result.changes) {
      if (!allowedIds.has(requirementId) || seen.has(requirementId)) throw new HttpError(400, '自动修订只能修改本轮阻塞涉及的条款。');
      seen.add(requirementId);
      const requirement = spec.requirements.find(item => item.id === requirementId);
      if (description !== undefined) requirement.description = description;
      if (acceptance !== undefined) requirement.acceptance = acceptance;
      if (formatAcceptance !== undefined) requirement.formatAcceptance = formatAcceptance;
    }
    if (contentRevision(spec) === run.specRevision) return { status: 'no_change', message: '自动返工没有形成实际规格变更。', basis: result.basis };
    this.planningAction(project, run, state, { action: 'revise_spec', revision: run.specRevision, spec,
      feedback: '规格主笔依据本轮阻塞意见自动修订，历史问题须由原评审席复核。' });
    delete run.planningInputIssue;
    this.planningInputIssues.delete(run.id);
    return { status: 'revised', message: '已生成修订版，原阻塞仍需逐项复核。', newRevision: run.specRevision, basis: result.basis };
  }

  answerSpecificationMeeting(project, run, issue, input) {
    const decisions = prepareMeetingAnswers(run, issue, input);
    if (!input.continue) { run.planningIssueDraft = { id: issue.id, answers: Object.fromEntries(decisions.map(d => [d.issueId, d.answer])), at: new Date().toISOString() }; return; }
    this.applyMeetingDecisions(project, run, decisions, true);
  }

  applyMeetingDecisions(project, run, decisions, fromUser) {
    if (run.specVersion >= MAX_PLANNING_VERSIONS) throw new HttpError(409, '规格版本已达上限，请新建运行。');
    const round = currentMeeting(run), spec = structuredClone(run.spec), at = new Date().toISOString();
    run.revisionHistory.spec.push(this.snapshot(run, 'spec'));
    if (fromUser) {
      run.clarificationHistory ??= [];
      run.clarificationHistory.push({ kind: 'specification_meeting_decision', revision: run.sourceRevision, at,
        answers: decisions.map(d => ({ id: d.issueId, question: d.question, answer: d.answer, blocking: true })) });
    }
    for (const requirement of spec.requirements) for (const decision of decisions) if (decision.requirementIds.includes(requirement.id)) {
      requirement.description += `\n${fromUser ? '用户明确裁决' : '依据原文或已确认答复修订'}：${decision.answer}`;
      requirement.acceptance = [...new Set([...requirement.acceptance, decision.answer])];
    }
    const result = this.prepareSpec(project, run, spec, run.specQuestions, {}, { meetingDecisions: decisions });
    if (result.specRevision === run.specRevision) throw new HttpError(409, '裁决未形成实际修订。');
    for (const issue of round.issues) {
      const decision = decisions.find(d => d.issueId === issue.id);
      if (decision) { issue.status = 'resolved_pending_recheck'; issue.resolution = decision; }
    }
    for (const route of round.discussion?.routes ?? []) {
      if (route.issueId && decisions.some(decision => decision.issueId === route.issueId)) route.status = 'resolved_pending_recheck';
    }
    round.status = 'superseded'; Object.assign(run, result); run.specVersion++;
    run.approvals = { spec: null, plan: null }; run.planRevision = null; run.tasks = []; run.review = null;
    delete run.dependencyExecution; delete run.executionPreference; delete run.engineeringPlan; delete run.engineeringFallback; delete run.planningIssueDraft;
    this.resetStages(run, descendants(run, ['architecture', 'tasks']));
    run.artifacts = run.artifacts.filter(item => item.name !== 'spec.md');
    run.artifacts.push({ name: 'spec.md', title: '设计规格', content: this.renderSpec(run.spec), stageId: 'spec', createdAt: at });
    startSpecificationMeeting(run, { revision: run.specRevision, scenario: round.scenario });
    this.syncMeetingArtifacts(run); addEvent(run, `已依据${fromUser ? '用户裁决' : '原文或已确认答复'}形成新规格版本；全部专业席、自测和独立Review须重新检查，工程继续等待。`, 'spec');
  }

  planningIssue(project, run) {
    if (!this.sourceSuperseded(project, run)) {
      const meetingIssue = specificationMeetingIssue(run); if (meetingIssue) return meetingIssue;
    }
    if (run.workflowVersion !== 2 || run.mode !== 'model' || this.sourceSuperseded(project, run)
      || contentRevision(run.sourceSnapshot ?? project.source) !== run.sourceRevision) return null;
    const input = this.planningInputIssues.get(run.id) ?? run.planningInputIssue;
    const inputIssue = input && input.status === run.status && input.specRevision === run.specRevision && input.planRevision === run.planRevision ? input : null;
    const unanswered = (run.specQuestions ?? []).filter(item => !item.answer?.trim());
    const clarification = run.status === 'awaiting_spec' && unanswered.length > 0;
    const submitted = submittedClarifications(run);
    const followUps = submitted ? clarificationFollowUps(run) : new Map();
    const stage = inputIssue || clarification ? run.stages.find(item => item.id === (inputIssue?.stageId ?? 'spec')) : run.status === 'failed' ? run.stages.find(item => item.status === 'failed') : null;
    if (!stage || !['spec', 'architecture', 'tasks', 'review'].includes(stage.id)) return null;
    if (usesExplicitScope(run) && hasUserClarification(run)) return {
      id: contentRevision([run.id, run.sourceRevision, run.specRevision, stage.id, stage.attempt]),
      stageId: stage.id, title: stage.title, message: inputIssue?.message || stage.error || CLARIFICATION_LIMIT,
      questions: [], qa: [], answers: {}, allowQuestions: false, canExplain: false, autoExplain: false, canSave: false, canContinue: false,
    };
    const engineering = ['architecture', 'tasks'].includes(stage.id);
    const attempt = run.status === 'failed' ? (engineering ? run.engineeringHistory : run.specificationHistory)?.at(-1) : null;
    const failure = run.status === 'failed' && stage.id === 'spec' ? specificationFailure(attempt?.code, attempt?.reason, attempt?.requirementIndex,
      { requirementTitle: attempt?.requirementTitle, detail: attempt?.detail }) : null;
    const options = clarification ? unanswered.slice(0, 20).map(item => item.question.slice(0, 4000).toWellFormed()) : (failure?.repairFields ?? []).map(item => item.question);
    const unsupportedDraft = failure?.reason === 'requirement_quote_not_found';
    const allowQuestions = Boolean(inputIssue) || clarification || Boolean(!submitted && failure?.repairable && !['requirement_quote_not_found', 'invalid_json', 'invalid_model_response', 'abnormal_finish'].includes(failure.reason))
      || engineering && attempt?.code === 'invalid_input' || stage.id === 'review';
    const canAnswer = Boolean(inputIssue) || clarification || Boolean(failure?.repairable) || engineering && ['invalid_input', 'invalid_model_response'].includes(attempt?.code) || stage.id === 'review';
    const existingQuestions = clarification && !inputIssue;
    const seen = new Set();
    const questionList = existingQuestions ? unanswered.flatMap(item => {
      const key = clarificationKey(item.question), followUp = followUps.get(key);
      if (seen.has(key) || submitted && !followUp) return [];
      seen.add(key);
      return [{ id: item.id, question: followUp?.question ?? item.question, ...(followUp ? { previousAnswer: followUp.answer } : {}) }];
    }) : [];
    const obsoleteQuestions = existingQuestions && submitted && !questionList.length;
    const oldMessage = (inputIssue?.message ?? (clarification ? '设计规格还有业务信息需要确认，请补充下面的问题。'
      : failure ? [failure.message, failure.detail].filter(Boolean).join(' ')
        : engineering && attempt?.detail ? `本次工程草案没有通过检查。 ${attempt.detail}`
          : stage.error || '规划未能完成，请查看当前阶段。')).slice(0, 4000);
    const id = contentRevision([run.id, run.sourceRevision, run.specRevision, run.planRevision, stage.id, stage.attempt, attempt?.id, options, oldMessage]);
    const message = obsoleteQuestions ? '已保留你的答复。这次草案里的剩余问题已回答，或属于可在规格中注明的细节，可以直接用已保存的回答重新整理。'
      : existingQuestions && submitted ? '请核对以下尚未明确的答复。' : oldMessage;
    const latest = run.planningIssueHistory?.findLast(item => item.issueId === id);
    const pending = this.hasSpecificationWork(project.id);
    const remaining = this.specificationRemaining(run);
    const explanation = allowQuestions && latest?.status === 'succeeded' ? latest.result : null;
    const generated = explanation?.questions ?? [];
    const distinct = new Set(distinctClarificationQuestions(generated));
    const qa = existingQuestions ? questionList
      : generated.flatMap((question, index) => distinct.delete(question) ? [{ id: `Q-${String(index + 1).padStart(3, '0')}`, question }] : []);
    const draft = run.planningIssueDraft?.id === id ? run.planningIssueDraft : null;
    const previousAnswer = draft?.answer ?? (run.specificationRepair && run.specificationRepair.sourceRevision === run.sourceRevision
      ? Object.values(run.specificationRepair.answers).join('\n') : '');
    const answers = draft?.answers ?? (qa.length === 1 && previousAnswer ? { [qa[0].id]: previousAnswer } : {});
    return { id, stageId: stage.id, title: stage.title, message, questions: allowQuestions ? options : [], allowQuestions, canExplain: !pending, pending,
      qa, answers, autoExplain: allowQuestions && !existingQuestions && !latest && !pending,
      fromInput: Boolean(inputIssue), answer: previousAnswer,
      canSave: canAnswer && !pending, canContinue: canAnswer && !pending && remaining !== 0 && (remaining === null || (run.specVersion ?? 0) < MAX_PLANNING_VERSIONS),
      canRebuild: Boolean(obsoleteQuestions) && !pending && remaining !== 0 && (remaining === null || (run.specVersion ?? 0) < MAX_PLANNING_VERSIONS),
      canRetrySpec: Boolean(unsupportedDraft) && !pending && remaining !== 0,
      ...(explanation ? { explanation } : {}),
      ...(['failed', 'interrupted'].includes(latest?.status) ? { explanationError: '这次未生成可用的问题，可重试生成。' } : {}) };
  }

  async explainPlanningIssue(project, run, issue, assertAccess) {
    if (!issue.canExplain) throw new HttpError(409, '前次模型请求仍待核对，请稍后再查看。');
    if (issue.explanation || !issue.allowQuestions) return;
    const entry = { projectId: project.id, runId: run.id, controller: new AbortController(), requestSettled: true, receiptSettled: true };
    const attempt = { id: randomUUID(), issueId: issue.id, sourceRevision: run.sourceRevision, status: 'running', startedAt: new Date().toISOString(),
      usage: { inputTokens: null, outputTokens: null }, receipt: null, receiptState: 'not_received', requestState: 'not_started',
      transport: { version: 1, dispatched: false, responseComplete: false } };
    run.planningIssueHistory ??= [];
    run.planningIssueHistory.push(attempt);
    if (issue.fromInput && this.planningInputIssues.has(run.id)) run.planningInputIssue = this.planningInputIssues.get(run.id);
    this.specificationPending.add(entry);
    const timeout = setTimeout(() => entry.controller.abort(), this.specificationTimeoutMs);
    let onAbort, modelPrice;
    try {
      await this.persist(project);
      attempt.requestState = 'dispatch_intent';
      attempt.coordinationRequired = true;
      attempt.transport.dispatched = null;
      await this.persist(project);
      assertAccess();
      if (this.closed || entry.controller.signal.aborted) throw new Error('cancelled');
      entry.providerInvoked = true;
      entry.requestSettled = false;
      let receipt;
      entry.nativeRequest = this.planner.analyzeWithModel(planningSourceText(run, project.source), project.name, {
        signal: entry.controller.signal, timeoutMs: this.specificationTimeoutMs,
        ...(this.planner.recordsModelPricing ? { onModelPrice: price => { modelPrice = price; } } : {}),
        planningIssue: { message: issue.message, questions: issue.questions, allowQuestions: issue.allowQuestions },
        onReceipt: async (value, proof) => {
          if (getModelRequestEvidence(proof)?.responseComplete !== true || receipt || entry.controller.signal.aborted) throw new Error('receipt_failed');
          entry.receiptEvidence = proof;
          const checked = specificationReceipt(value);
          receipt = checked.receipt;
          Object.assign(attempt, { model: receipt.model, finishReason: receipt.finishReason, usage: receipt.usage, receiptState: 'writing' });
          entry.receiptSettled = false;
          try {
            const info = await this.writeSpecificationReceipt(project, run, attempt, receipt, entry.controller.signal);
            if (entry.controller.signal.aborted || entry.finalized) return;
            attempt.receipt = specificationReceiptInfo(info, attempt.id);
            attempt.receiptState = 'saved';
            if (modelPrice) attempt.costEstimate = estimateModelCall(receipt, modelPrice);
          } catch (error) {
            if (!entry.finalized) attempt.receiptState = 'failed';
            throw error;
          } finally {
            entry.receiptSettled = true;
            if (entry.finalized) void this.reconcilePlanning(project, entry, attempt, this.specificationPending);
          }
          if (checked.credentialResponse) throw new Error('credential_response');
        },
      });
      const request = Promise.resolve(entry.nativeRequest).then(value => { entry.nativeResult = value; return value; }, error => { entry.nativeError = error; throw error; })
        .finally(() => { entry.requestSettled = true; if (entry.finalized) void this.reconcilePlanning(project, entry, attempt, this.specificationPending); });
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new Error('cancelled'));
        entry.controller.signal.addEventListener('abort', onAbort, { once: true });
        if (entry.controller.signal.aborted) onAbort();
      });
      const result = await Promise.race([request, aborted]);
      assertAccess();
      if (this.closed || entry.controller.signal.aborted || this.planningIssue(project, run)?.id !== issue.id
        || this.planningEvidence(entry)?.responseComplete !== true || attempt.receiptState !== 'saved' || receipt?.finishReason !== 'stop') throw new Error('invalid_model_response');
      const validated = decodePlanningIssue(JSON.parse(receipt.content.replace(/^\s*```(?:json)?\s*/iu, '').replace(/\s*```\s*$/u, '').trim()), issue.allowQuestions);
      if (contentRevision(specificationData(result)) !== contentRevision(validated)) throw new Error('invalid_model_response');
      attempt.result = validated;
      attempt.status = 'succeeded';
    } catch {
      attempt.status = 'failed';
      attempt.code = 'planning_issue_failed';
    } finally {
      clearTimeout(timeout);
      if (onAbort) entry.controller.signal.removeEventListener('abort', onAbort);
      this.finalizePlanningAttempt(entry, attempt);
      if (attempt.receiptState === 'writing') attempt.receiptState = 'unconfirmed';
      attempt.finishedAt = new Date().toISOString();
      addEvent(run, attempt.status === 'succeeded' ? '已保存模型对当前规划问题的说明。' : '本次未收到可用的规划问题说明。', issue.stageId);
      try { await this.persist(project); }
      catch (error) { attempt.status = 'failed'; delete attempt.result; throw error; }
      finally { entry.finalized = true; void this.reconcilePlanning(project, entry, attempt, this.specificationPending); }
    }
    assertAccess();
  }

  answerPlanningIssue(project, run, issue, input) {
    if (!issue.canSave || input.continue === true && !issue.canContinue) throw new HttpError(409, '当前问题尚不能保存或继续，请刷新核对。');
    if (typeof input.continue !== 'boolean') throw new HttpError(400, '回答的提交方式无效。');
    const history = run.clarificationHistory ?? [], at = new Date().toISOString();
    const legacy = !Object.hasOwn(input, 'answers');
    let answers, saved;
    if (legacy) {
      if (typeof input.answer !== 'string' || !input.answer.isWellFormed()
        || input.answer.includes('\0') || !input.answer.trim() || input.answer.length > 8000) throw new HttpError(400, '请输入不超过8000字的回答。');
      saved = { answer: input.answer.trim() };
      answers = [{ id: `P-${history.length + 1}`, question: '用户针对当前规划问题补充的信息', answer: saved.answer, blocking: false }];
    } else {
      if (!input.answers || Object.getPrototypeOf(input.answers) !== Object.prototype || Object.hasOwn(input, 'answer')) throw new HttpError(400, '请按当前问题分别回答。');
      const rebuild = input.continue && issue.canRebuild && Object.keys(input.answers).length === 0;
      const allowed = new Set(issue.qa.map(item => item.id));
      if (!rebuild && (!allowed.size || Object.keys(input.answers).some(id => !allowed.has(id)))) throw new HttpError(409, '问题已更新，请刷新后回答。');
      answers = issue.qa.flatMap((item, index) => {
        if (!Object.hasOwn(input.answers, item.id)) return [];
        const value = input.answers[item.id];
        if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0') || value.length > 4000) throw new HttpError(400, '每条回答须为不超过4000字的文本。');
        if (input.continue && item.previousAnswer && value.trim() && needsConcreteAnswer(item.question, value)) throw new HttpError(400, `第 ${index + 1} 题仍需明确答复。请写出具体选择，或说明首版暂不包含或由系统决定。`);
        return value.trim() ? [{ id: item.id, question: item.question, answer: value.trim(), blocking: true }] : [];
      });
      if (!rebuild && (!answers.length || input.continue && answers.length !== issue.qa.length)) throw new HttpError(400, '请先回答本轮全部问题再提交。');
      saved = { answers: Object.fromEntries(answers.map(item => [item.id, item.answer])) };
    }
    if (!input.continue) {
      if (issue.fromInput && this.planningInputIssues.has(run.id)) run.planningInputIssue = this.planningInputIssues.get(run.id);
      run.planningIssueDraft = { id: issue.id, ...saved, at };
      return;
    }
    const openQuestions = legacy ? [...new Set([...(run.status === 'awaiting_spec' ? issue.questions : []), ...(issue.explanation?.questions ?? [])])].slice(0, 20)
      : answers.slice(0, 20).map(item => item.question.slice(0, 4000).toWellFormed());
    const priorAnswers = !legacy && run.status === 'awaiting_spec'
      ? (run.specQuestions ?? []).filter(item => item.answer?.trim() && !answers.some(answer => answer.question === item.question)) : [];
    const next = answers.length ? [...history, { kind: 'planning_issue', revision: run.sourceRevision, at,
      ...(openQuestions.length ? { openQuestions } : {}),
      answers: [...priorAnswers, ...answers] }] : history;
    if (planningSourceText({ ...run, clarificationHistory: next }, project.source).length > 100000) throw new HttpError(400, '需求和回答合计超过100000字，请精简回答。');
    if (run.specRevision && run.spec) run.revisionHistory.spec.push(this.snapshot(run, 'spec'));
    if (run.planRevision && run.tasks.length) run.revisionHistory.plan.push(this.snapshot(run, 'plan'));
    run.clarificationHistory = next;
    delete run.planningIssueDraft;
    delete run.planningInputIssue;
    delete run.specificationRepair;
    run.specQuestions = [];
    run.approvals = { spec: null, plan: null };
    run.planRevision = null;
    run.tasks = [];
    run.review = null;
    delete run.dependencyExecution;
    delete run.executionPreference;
    delete run.engineeringPlan;
    delete run.engineeringFallback;
    this.resetStages(run, descendants(run, ['spec']));
    run.status = 'running';
    run.decisions.push({ action: 'answer_planning_issue', revision: run.sourceRevision, issueId: issue.id, at });
    addEvent(run, answers.length ? `已保存本轮 ${answers.length} 条问答，继续整理规格。` : '正在用已保存的回答重新整理规格。', 'spec');
  }

  async describeRun(project, run) {
    const issue = this.planningIssue(project, run);
    const canStartAutomaticAfterChecklistFailure = this.canStartAutomaticAfterChecklistFailure(project, run);
    const view = issue || canStartAutomaticAfterChecklistFailure ? { ...run, ...(issue ? { planningIssue: issue } : {}),
      ...(canStartAutomaticAfterChecklistFailure ? { canStartAutomaticAfterChecklistFailure } : {}) } : run;
    if (run.mode !== 'model' || run.status !== 'failed') return view;
    if (run.stages.find(s => s.id === 'spec')?.status !== 'failed') {
      const engineeringFailure = this.describeEngineeringFailure(run);
      return engineeringFailure ? { ...view, engineeringFailure } : view;
    }
    const attempt = run.specificationHistory?.at(-1), input = contentRevision(planningSourceText(run, project.source));
    let detail = specificationFailure(attempt?.code, attempt?.reason, attempt?.requirementIndex, { requirementTitle: attempt?.requirementTitle, detail: attempt?.detail }), canRevalidate = false, draftRequirement;
    if (!this.sourceSuperseded(project, run) && run.workflowVersion === 2) {
      try { await this.savedSpecification(project, run); detail = specificationFailure('saved_response_valid'); canRevalidate = true; }
      catch (error) {
        if (error.reason) detail = specificationFailure(error.code, error.reason, error.requirementIndex, { requirementTitle: error.requirementTitle, field: error.field, detail: error.publicDetail });
      }
      if (issue && detail.reason === 'requirement_quote_not_found' && detail.requirementIndex && attempt?.inputRevision === input) {
        try {
          const receipt = await readSpecificationReceipt(this.store.directory, project.id, run.id, attempt);
          const draft = JSON.parse(receipt.content.replace(/^\s*```(?:json)?\s*/iu, '').replace(/\s*```\s*$/u, '').trim());
          const item = Array.isArray(draft?.requirements) ? draft.requirements[detail.requirementIndex - 1] : null;
          const excerpt = (value, length) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, length).toWellFormed() : '';
          if (item && typeof item.title === 'string') draftRequirement = { index: detail.requirementIndex, title: excerpt(item.title, 200),
            description: excerpt(item.description, 1200), sourceQuote: excerpt(item.sourceQuote, 400) };
        } catch { /* Avoid displaying unverified draft content. */ }
      }
    }
    if (run.status !== 'failed' || run.specificationHistory?.at(-1) !== attempt || input !== contentRevision(planningSourceText(run, project.source))) return run;
    const remaining = this.specificationRemaining(run), superseded = this.sourceSuperseded(project, run), pending = this.hasSpecificationWork(project.id);
    const supplement = detail.repairable && !canRevalidate && !superseded ? {
      available: true, fields: detail.repairFields, saved: this.specificationRepairAnswers(run), canSave: true, canRetry: remaining !== 0,
      note: '补充内容会作为新的需求来源保存，不覆盖原始需求；重新整理后仍需你确认规格。',
    } : { available: false, fields: [], saved: {}, canSave: false, canRetry: false, note: '' };
    const nextStep = canRevalidate ? '已保存的回答不会丢失。请点击“重新校验已保存响应”，无需再次调用模型。'
      : supplement.available && remaining !== 0 ? '补充信息后可继续整理规格，系统会再次请求模型。'
        : supplement.available ? '本次规格调用次数已用尽。补充信息仍可保存；请新建规划后继续。'
          : remaining === 0 ? '本次规格调用次数已用尽。已保存的回答仍保留，请勿继续重试；可以复制补充信息后新建规划。'
            : '已保存的回答仍保留。可核对原因后重试；重试会新增一次模型请求。';
    return { ...view, ...(draftRequirement ? { planningIssue: { ...issue, draftRequirement,
      message: '这条模型草案找不到可核对的引用。已保存的需求和答复会用于重新整理。' } } : {}),
      specificationFailure: { ...detail, attemptId: attempt?.id ?? null, remaining, pending, canRetry: remaining !== 0 && !superseded && !pending, canRevalidate: canRevalidate && !pending, supplement: pending ? { ...supplement, canRetry: false } : supplement, nextStep: pending ? '前次规划请求或私有回执仍待核对；本地结束不表示远端已停，不能重复请求或切换输入。' : nextStep } };
  }

  appendSpecificationRepair(project, run, answers, now) {
    const attempt = run.specificationHistory?.at(-1);
    const roundNo = (run.clarificationHistory?.length ?? 0) + 1;
    const questions = Object.entries(answers).map(([field, answer], index) => ({
      id: `S-${String(roundNo).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`,
      field, question: specificationRepairField(field, attempt?.requirementIndex)?.question ?? field, answer, blocking: false,
    }));
    const round = { kind: 'spec_repair', revision: run.sourceRevision, at: now, answers: questions };
    const nextSource = planningSourceText({ ...run, clarificationHistory: [...(run.clarificationHistory ?? []), round] }, project.source);
    if (nextSource.length > 100000) throw new HttpError(400, '原需求和补充回答合计超过100000字符，请精简补充信息。');
    if (run.specRevision && run.spec) run.revisionHistory.spec.push(this.snapshot(run, 'spec'));
    run.clarificationHistory = [...(run.clarificationHistory ?? []), round];
    delete run.specificationRepair;
    return round;
  }

  supplementSpecification(project, run, state, input) {
    if (run.workflowVersion !== 2 || run.mode !== 'model' || run.status !== 'failed' || state.active.size || this.hasSpecificationWork(project.id)
      || run.stages.some(stage => stage.status === 'running') || run.stages.find(stage => stage.id === 'spec')?.status !== 'failed'
      || project.runs.some(item => item !== run && !this.sourceSuperseded(project, item) && ACTIVE_STATUSES.has(item.status))) throw new HttpError(409, '当前运行尚不能补充规格信息，请先结束其他活动运行。');
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    if (input.revision !== run.sourceRevision) throw new HttpError(409, '需求版本已变化，请刷新后重新核对。');
    if (input.retry !== undefined && typeof input.retry !== 'boolean') throw new HttpError(400, '补充操作的重试标记无效。');
    const answers = input.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.getPrototypeOf(answers) !== Object.prototype || Object.getOwnPropertySymbols(answers).length) throw new HttpError(400, '补充信息必须是字段到文本的对象。');
    const attempt = run.specificationHistory?.at(-1);
    const detail = specificationFailure(attempt?.code, attempt?.reason, attempt?.requirementIndex, { requirementTitle: attempt?.requirementTitle, detail: attempt?.detail });
    if (!detail.repairable) throw new HttpError(409, '当前失败不能通过补充需求信息处理，请核对失败原因后重试。');
    const allowed = new Set(detail.repairFields.map(field => field.id)), cleaned = {};
    for (const [key, value] of Object.entries(answers)) {
      if (!allowed.has(key)) throw new HttpError(400, '补充信息包含当前失败不支持的字段。');
      if (typeof value !== 'string') throw new HttpError(400, '补充信息必须是文本。');
      const answer = value.trim();
      if (!answer) continue;
      if (answer.length > 4000) throw new HttpError(400, '每项补充信息不能超过 4000 字符。');
      cleaned[key] = answer;
    }
    if (!Object.keys(cleaned).length) throw new HttpError(400, '请至少填写一项补充信息。');
    const retry = input.retry === true, now = new Date().toISOString();
    if (!retry) {
      run.specificationRepair = { answers: cleaned, sourceRevision: run.sourceRevision, savedAt: now };
      addEvent(run, '已保存规格补充信息，未调用模型；可在剩余次数内重新整理规格。', 'spec');
      return;
    }
    if (this.specificationRemaining(run) === 0) throw new HttpError(409, '本次规格调用次数已用尽，补充信息仍可单独保存；请新建规划后继续。');
    this.appendSpecificationRepair(project, run, cleaned, now);
    this.resetStages(run, descendants(run, ['spec']));
    run.status = 'running';
    run.decisions.push({ action: 'supplement_spec', revision: run.sourceRevision, at: now, fields: Object.keys(cleaned) });
    addEvent(run, '已保存补充信息并重新整理规格；新规格仍需确认，尚未生成下游计划。', 'spec');
  }

  useLocalEngineering(project, run, state, input) {
    if (run.workflowVersion !== 2 || run.mode !== 'model' || run.status !== 'failed' || state.active.size || this.hasSpecificationWork(project.id)
      || run.stages.some(stage => stage.status === 'running')
      || !['architecture', 'tasks'].some(id => run.stages.find(stage => stage.id === id)?.status === 'failed')
      || project.runs.some(item => item !== run && !this.sourceSuperseded(project, item) && ACTIVE_STATUSES.has(item.status))) throw new HttpError(409, '当前运行尚不能改用本地工程规则，请先结束其他活动运行。');
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    assertCurrentRevision(contentRevision(run.spec), run.specRevision);
    assertSpecApproval(run);
    if (run.engineeringPlan) throw new HttpError(409, '当前运行已有工程草案，请直接重试失败阶段。');
    const now = new Date().toISOString();
    run.engineeringFallback = { version: 1, specRevision: run.specRevision, at: now, reason: '模型工程草案未通过后由用户显式选择本地规则生成' };
    delete run.engineeringPlan;
    this.engineering.get(run.id)?.controller.abort(); this.engineering.delete(run.id);
    this.resetStages(run, descendants(run, ['architecture', 'tasks']));
    run.status = 'running';
    run.decisions.push({ action: 'use_local_engineering', revision: run.specRevision, at: now });
    addEvent(run, '模型工程草案失败；已由用户选择改用本地规则生成架构和任务，未调用模型，仍需计划确认。', 'architecture');
  }

  async findSavedEngineeringDraft(project, run, { changedArtifactOwnership = false } = {}) {
    const candidates = [...(run.engineeringHistory ?? [])].reverse().filter(attempt => (attempt.status === 'failed'
      || attempt.status === 'interrupted' && attempt.code === 'service_restart' && attempt.requestState === 'settled') && attempt.receiptState === 'saved' && attempt.receipt
      && (!changedArtifactOwnership || attempt.status === 'failed' && attempt.code === 'invalid_model_response' && attempt.requestState === 'settled')
      && attempt.specRevision === run.specRevision && attempt.sourceRevision === run.sourceRevision);
    let chosen = null, lastError = null;
    for (const attempt of candidates) {
      try {
        const receipt = await this.readEngineeringReceipt(project, run, attempt);
        if (receipt.finishReason !== 'stop') throw new HttpError(409, '工程草案未正常结束，不能免费重新校验。');
        const proposal = parseEngineeringProposal(receipt.content);
        const draft = validateEngineeringPlan({ proposal, spec: structuredClone(run.spec), binding: { projectId: project.id, runId: run.id, specRevision: run.specRevision } });
        const compiled = prepareEngineeringDraft(run, draft);
        if (changedArtifactOwnership && !compiled.normalizedArtifactOwners.length && !compiled.normalizedIntegrationGate) continue;
        chosen = { attempt, ...compiled };
        break;
      } catch (error) { lastError = error; }
    }
    return { chosen, lastError };
  }

  publishSavedEngineeringDraft(run, chosen) {
    run.engineeringPlan = structuredClone(chosen.plan); delete run.engineeringFallback;
    (run.engineeringRevalidations ??= []).push({ attemptId: chosen.attempt.id, at: new Date().toISOString(), normalizedRouteParameters: true,
      ...(chosen.normalizedArtifactOwners.length ? { normalizedArtifactOwners: chosen.normalizedArtifactOwners } : {}),
      ...(chosen.normalizedIntegrationGate ? { normalizedIntegrationGate: chosen.normalizedIntegrationGate } : {}),
      proposalHash: chosen.plan.hash, policyHash: chosen.plan.policyHash });
    addEvent(run, `已重新校验保存的工程草案（第 ${chosen.attempt.attempt} 次），未调用模型；原失败与用量保留。`, 'architecture', 'success');
  }

  async revalidateEngineering(project, run, state, input, allowSettledChecklist) {
    if (run.workflowVersion !== 2 || run.mode !== 'model' || run.status !== 'failed' || state.active.size || this.hasSpecificationWork(project.id)
      || run.stages.some(stage => stage.status === 'running')
      || !['architecture', 'tasks'].some(id => run.stages.find(stage => stage.id === id)?.status === 'failed')
      || project.runs.some(item => item !== run && this.planningPeerBlocks(project, item, allowSettledChecklist))) throw new HttpError(409, '当前运行尚不能重新校验工程草案，请先结束其他活动运行。');
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    assertCurrentRevision(contentRevision(run.spec), run.specRevision);
    assertSpecApproval(run);
    if (run.engineeringPlan) throw new HttpError(409, '当前运行已有工程草案，请直接重试失败阶段。');
    const { chosen, lastError } = await this.findSavedEngineeringDraft(project, run);
    if (!chosen) throw new HttpError(409, `保存的工程草案仍不符合结构规则${lastError?.message ? `：${lastError.message}` : ''}；请重试该阶段或新建运行。`);
    if (this.closed || this.store.get(project.id) !== project || !project.runs.includes(run) || contentRevision(run.sourceSnapshot ?? project.source) !== run.sourceRevision
      || contentRevision(run.spec) !== run.specRevision || run.status !== 'failed') throw new HttpError(409, '工程草案所属运行已变化，未发布结果。');
    this.publishSavedEngineeringDraft(run, chosen);
    this.engineering.get(run.id)?.controller.abort(); this.engineering.delete(run.id);
    this.resetStages(run, descendants(run, ['architecture', 'tasks']));
    run.status = 'running';
  }

  async revalidateSpecification(project, run, state, input, allowSettledChecklist) {
    if (run.workflowVersion !== 2 || run.mode !== 'model' || run.status !== 'failed' || state.active.size || this.hasSpecificationWork(project.id)
      || run.stages.some(s => s.status === 'running') || run.stages.find(s => s.id === 'spec')?.status !== 'failed'
      || project.runs.some(r => r !== run && this.planningPeerBlocks(project, r, allowSettledChecklist))) throw new HttpError(409, '当前运行尚不能重新校验，请先结束其他活动运行。');
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    const attempt = run.specificationHistory?.at(-1);
    if (input.attemptId !== attempt?.id) throw new HttpError(409, '保存响应版本已变化，请刷新后重新核对。');
    if (run.specVersion >= MAX_PLANNING_VERSIONS) throw new HttpError(409, '规格版本已达上限，请新建运行。');
    const originalSpecRevision = run.specRevision;
    let saved;
    try { saved = await this.savedSpecification(project, run); }
    catch (error) { throw new HttpError(409, specificationFailure(error.code, error.reason, error.requirementIndex).message); }
    this.assertProjectAvailable(project, run);
    if (this.closed || this.store.get(project.id) !== project || !project.runs.includes(run) || contentRevision(run.sourceSnapshot ?? project.source) !== run.sourceRevision || run.specificationHistory.at(-1) !== saved.attempt || contentRevision(saved.attempt) !== saved.proof || saved.attempt.inputRevision !== contentRevision(planningSourceText(run, project.source)) || run.specRevision !== originalSpecRevision || run.status !== 'failed') throw new HttpError(409, '响应所属运行已变化，未发布规格。');
    run.revisionHistory.spec.push(this.snapshot(run, 'spec'));
    this.resetStages(run, descendants(run, ['spec']));
    Object.assign(run, saved.result); run.specVersion++;
    run.approvals = { spec: null, plan: null }; run.planRevision = null; run.tasks = []; run.review = null; delete run.dependencyExecution; delete run.executionPreference; delete run.engineeringPlan; delete run.engineeringFallback;
    const at = new Date().toISOString(), stage = run.stages.find(s => s.id === 'spec');
    stage.status = 'succeeded'; stage.finishedAt = at;
    stage.history.push({ attempt: stage.attempt, status: 'succeeded', kind: 'receipt_revalidation', finishedAt: at, error: null });
    (run.specificationRevalidations ??= []).push({ attemptId: attempt.id, receipt: structuredClone(attempt.receipt), inputRevision: attempt.inputRevision, specRevision: run.specRevision, at });
    run.artifacts.push({ name: 'spec.md', title: titles['spec.md'], stageId: 'spec', content: this.renderSpec(run.spec), createdAt: at });
    run.status = 'awaiting_spec';
    addEvent(run, '已重新校验保存响应，未调用模型；原失败与用量记录保留，请核对并确认新规格。', 'spec', 'success');
  }

  usePlatformDefaults(project, run, state, input) {
    if (run.workflowVersion !== 2 || !run.spec || !['awaiting_spec', 'awaiting_review', 'failed'].includes(run.status)
      || state.active.size || this.hasSpecificationWork(project.id) || run.stages.some(s => s.status === 'running')
      || project.runs.some(r => r !== run && !this.sourceSuperseded(project,r) && ACTIVE_STATUSES.has(r.status))) throw new HttpError(409, '当前不能修改方案，请先等待运行结束。');
    if (run.stages.find(s => s.id === 'spec')?.status !== 'succeeded') throw new HttpError(409, '请先完成规格整理或重新校验保存响应。');
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    assertCurrentRevision(run.specRevision, input.revision);
    assertCurrentRevision(contentRevision(run.spec), run.specRevision);
    if (run.specVersion >= MAX_PLANNING_VERSIONS) throw new HttpError(409, '规格版本已达上限，请新建运行。');
    const result = this.prepareSpec(project, run, input.spec ?? run.spec, run.specQuestions, input.answers ?? {});
    if (result.specRevision === run.specRevision) throw new HttpError(409, '当前规格已采用平台默认方案。');
    if (run.revisionHistory.spec.some(item => item.revision === result.specRevision)) throw new HttpError(409, '不能恢复为旧规格版本，请保留本次修订依据。');
    run.revisionHistory.spec.push(this.snapshot(run,'spec'));
    if (run.planRevision) run.revisionHistory.plan.push(this.snapshot(run,'plan'));
    const previous = run.specRevision;
    Object.assign(run,result); run.specVersion++; run.planRevision=null; run.approvals={spec:null,plan:null};
    run.tasks=[];run.review=null;run.feedback='';run.approvedAt=null;delete run.dependencyExecution;delete run.executionPreference;delete run.engineeringPlan;delete run.engineeringFallback;
    this.resetStages(run,descendants(run,['architecture','tasks']));
    run.artifacts=run.artifacts.filter(a=>a.name!=='spec.md');
    run.artifacts.push({name:'spec.md',title:titles['spec.md'],stageId:'spec',content:this.renderSpec(run.spec),createdAt:new Date().toISOString()});
    run.status='awaiting_spec';
    run.decisions.push({action:'use_platform_defaults',revision:previous,newRevision:run.specRevision,at:new Date().toISOString(),feedback:'采用平台统一Web方案；旧确认失效，需重新核对规格。'});
    addEvent(run,'已免费应用平台默认网页方案，原文及回答保留；请核对并确认新规格。');
  }

  async action(projectId, runId, input = {}, { assertAccess = () => {}, assertMeetingReceiptAccess = assertAccess, automatic = false } = {}) {
    assertAccess();
    if (this.closed) throw new HttpError(409, '服务正在停止，请稍后重试。');
    const { project, run } = this.store.getRun(projectId, runId);
    this.assertProjectAvailable(project, run);
    const state = this.state(run);
    if (state.actionBusy || this.projectActions.has(projectId)) throw new HttpError(409, '该项目的操作正在保存，请稍后重试。');
    state.actionBusy = true;
    this.projectActions.add(projectId);
    const planningAction = ['clarify_spec', 'approve_spec', 'revise_spec', 'reject_spec', 'approve_plan', 'revise_plan', 'revise_route_roles', 'revise_route_contracts', 'revise_view_selectors', 'reject_plan'].includes(input.action);
    const repairAutomaticEngineering = input.action === 'repair_automatic_engineering';
    const supplementAction = input.action === 'supplement_spec';
    const meetingAction = ['start_spec_meeting', 'advance_spec_meeting', 'repair_spec_meeting', 'repair_spec_checklist'].includes(input.action);
    const issueAction = ['explain_planning_issue', 'answer_planning_issue'].includes(input.action);
    const decisionAction = planningAction || repairAutomaticEngineering || supplementAction || issueAction || meetingAction || ['approve', 'revalidate_spec', 'revalidate_engineering', 'use_local_engineering', 'use_platform_defaults'].includes(input.action);
    // Invalid requests during execution must never replace the stage objects
    // held by executeStage. Rollback is safe only at a quiescent review point.
    let before = null;
    try {
      const action = input.action;
      const automaticRetry = automatic && run.mode === 'model' && run.automaticDelivery?.status === 'running';
      if (action !== 'pause' && this.hasSpecificationWork(projectId)) throw new HttpError(409, '该项目仍有规划请求或私有回执待核对，不能重复派发或变更当前运行。');
      if (decisionAction) {
        if (project.runs.some(item => this.state(item).active.size || item !== run && !this.sourceSuperseded(project, item) && item.status === 'running')) throw new HttpError(409, '请等待该项目正在执行的阶段结束后再审阅。');
        // A displayed review checkpoint may still be saving. Keep approvals
        // invisible until every entered driver has finished that publication.
        await Promise.all(project.runs.map(item => this.state(item).driveIdle).filter(Boolean));
        // A complete request may wait for publication while its owner is revoked.
        // Check the trusted caller again before creating or approving a version.
        assertAccess();
        if (this.closed || project.runs.some(item => this.state(item).active.size)) throw new HttpError(409, '该项目尚未进入可保存的审阅停点。');
        if (action !== 'explain_planning_issue' && !run.stages.some(stage => stage.status === 'running')) before = structuredClone(run);
      }
      if (['retry', 'resume'].includes(action) && project.runs.some(item => item !== run && (this.state(item).active.size
        || this.planningPeerBlocks(project, item, action === 'retry' && automaticRetry)))) throw new HttpError(409, '该项目已有其他活动运行，请先完成它。');
      if (['retry', 'resume'].includes(action) && this.hasSpecificationWork(projectId)) throw new HttpError(409, '该项目规格请求或私有回执仍待核对，不能重复派发。');
      if (meetingAction) {
        if (run.status !== 'awaiting_spec') throw new HttpError(409, '请在规格确认停点进行评审。');
        assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
        if (run.automaticDelivery) {
          const mayTakeOver = ['failed', 'stopped', 'interrupted'].includes(run.automaticDelivery.status);
          if (!run.specReview?.required || (!automatic && !mayTakeOver) || (action === 'start_spec_meeting' && input.scenario !== 'model_review')) {
            throw new HttpError(409, '自动交付的规格评审由本次授权推进。');
          }
        }
        if (run.spec?.clarificationRequired || run.specQuestions?.some(item => item.blocking && !item.answer?.trim())) {
          throw new HttpError(409, '需求仍待澄清，请保存阻塞问题的答复并重新核对规格草案。');
        }
        if (run.decisions?.some(decision => decision.action === 'reject_spec' && decision.revision === run.specRevision)) {
          throw new HttpError(409, '本版规格已退回，请保存修订后评审新版本。');
        }
        if (action === 'start_spec_meeting') {
          if (Object.keys(input).some(key => !['action', 'revision', 'scenario'].includes(key))) throw new HttpError(400, '评审启动包含未知字段。');
          if (automatic && this.usesEngineering(run)) assertEngineeringSpecification(project, run);
          if (contentRevision(run.spec?.meetingDecisions ?? []) !== contentRevision(this.recordedMeetingDecisions(run))) {
            throw new HttpError(409, '本版规格的裁决记录缺少已保存的依据，请核对并保存一次规格修订后再启用评审。');
          }
          startSpecificationMeeting(run, input);
          if (input.scenario === 'model_review') {
            try { this.modelMeetingRound(run, this.specificationMeetingModels()); }
            catch (error) { throw new HttpError(409, error.message || '规格评审模型尚未配置齐全。'); }
          }
        } else {
          if (Object.keys(input).some(key => !['action', 'revision', 'roundId'].includes(key))) throw new HttpError(400, '不接受客户端提交Review结论或完成状态。');
          const round = currentMeeting(run);
          const checkMeetingAccess = (access = assertMeetingReceiptAccess) => {
            access();
            if (this.closed || this.sourceSuperseded(project, run)) throw new HttpError(409, '评审已停止或来源失效。');
          };
          const repairing = action === 'repair_spec_meeting';
          const repairingChecklist = action === 'repair_spec_checklist';
          const repairingMeeting = repairing || repairingChecklist;
          if (repairingMeeting && round?.kind !== 'model_review') throw new HttpError(409, '自动返工需要当前模型评审的阻塞意见。');
          if (repairingChecklist && !automaticRetry) throw new HttpError(409, '阶段清单补充定义由当前自动交付授权推进。');
          if (round?.kind === 'model_review') {
            const rechecking = !repairingMeeting && canRecheckStageChecklist(run);
            const checklistRepair = repairingChecklist && !canRecheckStageChecklist(run) ? getStageChecklistRepair(run) : null;
            const expected = repairingMeeting ? 1 : meetingModelAdvanceLimit(run);
            if (input.roundId !== round.id || input.revision !== run.specRevision || round.binding.specRevision !== run.specRevision
              || !expected || (repairingChecklist && !checklistRepair)
              || !(repairingMeeting ? round.status === 'blocked' : rechecking || ['in_progress', 'waiting'].includes(round.status))) {
              throw new HttpError(409, '评审已换版或本阶段无法执行该操作，请刷新。');
            }
            if ((rechecking || repairingChecklist) && hasUnresolvedMeetingRequests(run)) throw new HttpError(409, '前次评审请求尚未终止或通过同版复核，暂不能重新核对阶段清单。');
            const findings = repairing ? this.specificationMeetingRepair(run, round) : checklistRepair?.findings;
            const request = { nodeId: repairingChecklist ? 'checklist_repair' : repairing ? 'repair' : round.nodes.find(node => node.status !== 'passed')?.id,
              startedAt: new Date().toISOString(), reserved: 0, used: null, requests: [] };
            const controller = new AbortController();
            let models;
            try {
              models = this.specificationMeetingModels({ signal: controller.signal, expectedRequests: expected,
                onRequest: info => {
                  checkMeetingAccess(assertAccess);
                  if (request.requests.length >= request.reserved) throw new Error('本版规格评审模型调用额度不足。');
                  const entry = { ...info, usage: null };
                  request.requests.push(entry);
                  return entry;
                },
                onUsage: (entry, usage, costEstimate) => {
                  if (!controller.signal.aborted) Object.assign(entry, { usage, costEstimate });
                },
                onOutcome: (entry, outcome) => {
                  const { dispatched, terminationConfirmed, responseComplete } = outcome;
                  Object.assign(entry, { dispatched, terminationConfirmed, responseComplete });
                },
              });
            } catch (error) { throw new HttpError(409, error.message || '规格评审模型尚未配置齐全。'); }
            const ledger = this.modelMeetingRound(run, models);
            const remaining = ledger.limit - ledger.attempts.reduce((used, item) => used + (item.used ?? item.reserved), 0);
            if (remaining <= 0) throw new HttpError(409, '本版规格评审模型次数已用尽。已收到的审阅证据仍保留。');
            if (repairingChecklist && remaining < checklistRepair.minimumCalls) {
              throw new HttpError(409, '剩余原评审额度不足以补充清单并完成独立复审。');
            }
            if (rechecking && remaining < meetingModelAdvanceLimit(run, { includeConfirmation: true })) {
              throw new HttpError(409, '本版模型预算不足以重新核对阶段清单和联合确认。');
            }
            request.reserved = Math.min(remaining, expected);
            ledger.attempts.push(request);
            const repair = repairingMeeting ? { roundId: round.id, revision: run.specRevision, status: 'running',
              message: repairingChecklist ? '正在依据原需求定点修订受影响的阶段清单定义。' : '正在根据阻塞意见修订规格。',
              at: request.startedAt, findingIds: findings.map(finding => finding.id),
              ...(checklistRepair ? { artifactRevision: checklistRepair.artifactRevision, repairProtocol: checklistRepair.repairProtocol,
                ...(checklistRepair.protocolUpgrade ? { protocolUpgrade: true } : {}) } : {}) } : null;
            if (repairingChecklist) (round.checklistRepairAttempts ??= []).push(repair);
            else if (repair) (run.specReview.repairAttempts ??= []).push(repair);
            // The reservation is durable before any model work.
            await this.persist(project);
            before = structuredClone(run);
            try {
              if (repair) {
                try {
                  if (repairingChecklist) {
                    const checklistArtifact = round.nodes.find(node => node.id === 'checklist').artifact;
                    const result = await models.repairChecklist({ spec: structuredClone(run.spec), source: structuredClone(run.sourceSnapshot),
                      confirmedAnswers: (run.clarificationHistory ?? []).flatMap(item => item.answers), findings: structuredClone(findings),
                      featureReviews: structuredClone(checklistArtifact?.featureReviews ?? round.featureReviews ?? []),
                      checklist: structuredClone(checklistRepair.checklist), signal: controller.signal,
                      ...(checklistRepair.retryFeedback ? { retryFeedback: checklistRepair.retryFeedback } : {}) });
                    checkMeetingAccess(assertAccess);
                    const unresolvedFindings = result.unresolvedFindings ?? [];
                    const amendmentStart = round.checklistAmendments?.length ?? 0;
                    if (result.amendments.length) {
                      if (!applyStageChecklistAmendments(run, result)) {
                        throw Object.assign(new Error('核对每项引文是否同时对应已确认条款，且补充确实改变被指出字段。'),
                          { code: 'meeting_model_invalid_output' });
                      }
                      Object.assign(repair, { status: 'revised', amendmentStart, amendmentCount: round.checklistAmendments.length - amendmentStart,
                        message: unresolvedFindings.length ? '已保存可应用的定点修订，仍有未解决的意见，等待同版复核。'
                          : '已保存阶段清单的定点修订，等待原审阅席复核同版证据。' });
                    } else Object.assign(repair, { status: 'no_change', message: unresolvedFindings.length
                      ? '返工 Agent 给出了未解决原因，当前清单无可应用的修改。' : '返工 Agent 未返回可应用的清单修订。' });
                    if (unresolvedFindings.length) repair.unresolvedFindings = structuredClone(unresolvedFindings);
                  } else Object.assign(repair, await this.applySpecificationMeetingRepair(project, run, state, round, models, findings,
                    controller.signal, () => checkMeetingAccess(assertAccess)));
                } catch (error) {
                  const uncertain = request.requests.some(unresolvedMeetingRequest);
                  const hadReceipt = request.requests.length > 0 && !uncertain;
                  const retryable = !uncertain && (error.retryable === true || hadReceipt && (error.code === 'meeting_model_invalid_output' || error.status === 400));
                  const stopped = run.automaticDelivery?.status === 'stop_requested';
                  Object.assign(repair, { status: uncertain ? 'uncertain' : 'failed', retryable: retryable && !stopped,
                    ...(repairingChecklist && retryable ? { feedback: error.message } : {}), message: uncertain
                    ? '规格返工回执或用量仍待核对，已停止自动重发。'
                    : stopped ? '本次自动返工已停止，已收到的用量回执保留。'
                    : '自动修订未能保存为符合条件的规格，请查看本轮阻塞。' });
                }
                addEvent(run, repair.message, 'spec', repair.status === 'revised' ? 'info' : 'warning');
              } else {
                await advanceSpecificationMeeting(run, input, { executor: models, timeoutMs: models.timeoutMs ?? 48000,
                  signal: controller.signal, assertAccess: checkMeetingAccess });
                const latest = round.nodes.find(node => node.id === request.nodeId)?.attempts.at(-1);
                if (latest?.retryable && request.requests.some(unresolvedMeetingRequest)) latest.retryable = false;
              }
            } finally {
              controller.abort();
              request.used = request.requests.length;
            }
          } else {
            await advanceSpecificationMeeting(run, input, { executor: this.specificationMeetingExecutor,
              timeoutMs: this.specificationMeetingTimeoutMs ?? 3000, assertAccess: checkMeetingAccess });
          }
          if (currentMeeting(run).status === 'needs_source_revision') this.applyMeetingDecisions(project, run, currentMeeting(run).sourceResolutions, false);
        }
        this.syncMeetingArtifacts(run); addEvent(run, `${currentMeeting(run).kind === 'model_review' ? '模型' : '离线'}规格评审：${currentMeeting(run).status}，未放行工程规划。`, 'spec');
      } else if (issueAction) {
        const issue = this.planningIssue(project, run);
        if (!issue || issue.id !== input.issueId) throw new HttpError(409, '问题或输入版本已变化，请刷新后继续。');
        if (action === 'explain_planning_issue') {
          if (issue.kind === 'specification_meeting') throw new HttpError(409, '离线评审已列明问题与选项，不请求付费模型解释。');
          if (input.automatic !== undefined && typeof input.automatic !== 'boolean') throw new HttpError(400, '问题生成方式无效。');
          if (input.automatic && !issue.autoExplain) return run;
          await this.explainPlanningIssue(project, run, issue, assertAccess);
          return run;
        }
        if (issue.kind === 'specification_meeting') this.answerSpecificationMeeting(project, run, issue, input);
        else this.answerPlanningIssue(project, run, issue, input);
      } else if (supplementAction) {
        this.supplementSpecification(project, run, state, input);
      } else if (repairAutomaticEngineering) {
        await this.repairAutomaticEngineering(project, run, input, automatic);
      } else if (planningAction) {
        this.planningAction(project, run, state, input, { automatic });
      } else if (action === 'use_platform_defaults') {
        this.usePlatformDefaults(project, run, state, input);
      } else if (action === 'revalidate_spec') {
        await this.revalidateSpecification(project, run, state, input, automaticRetry);
      } else if (action === 'revalidate_engineering') {
        await this.revalidateEngineering(project, run, state, input, automaticRetry);
      } else if (action === 'use_local_engineering') {
        this.useLocalEngineering(project, run, state, input);
      } else if (action === 'pause') {
        if (run.status !== 'running') throw new HttpError(409, '只有执行中的运行可以暂停。');
        run.status = 'paused';
        addEvent(run, '已请求在阶段边界暂停；正在执行的阶段会先完成。');
      } else if (action === 'resume') {
        if (run.status !== 'paused') throw new HttpError(409, '只有暂停的运行可以继续。');
        run.status = 'running';
        addEvent(run, '继续执行待处理阶段。');
      } else if (action === 'approve') {
        if (run.workflowVersion === 2) throw new HttpError(409, '请分别确认当前规格版本和计划版本；旧确认操作不能绕过版本门禁。');
        if (run.status !== 'awaiting_review') throw new HttpError(409, '请等待计划检查完成后再确认导出。');
        run.feedback = planningFeedback(input.feedback);
        run.approvedAt = new Date().toISOString();
        run.status = 'running';
        addEvent(run, '用户已审阅并确认旧版开发计划，开始导出文档。', null, 'success');
      } else if (action === 'retry') {
        if (run.status !== 'failed' || state.active.size) throw new HttpError(409, '请等待失败运行结束后重试。');
        const failed = run.stages.filter(stage => stage.status === 'failed' && (!input.stageId || stage.id === input.stageId));
        if (!failed.length) throw new HttpError(409, '所选阶段不是可重试的失败阶段。');
        if (this.usesEngineering(run) && !run.engineeringPlan && failed.some(stage => ['architecture', 'tasks'].includes(stage.id)) && this.engineeringRemaining(run) === 0) throw new HttpError(409, '本次工程调用次数已用尽，可免费重新校验已有响应或改用本地规则。');
        if (this.usesEngineering(run) && failed.some(stage => ['architecture', 'tasks'].includes(stage.id)) && !run.engineeringPlan) {
          if (this.engineeringRemaining(run) === null) run.engineeringBatchStartedAt = new Date().toISOString();
          this.engineering.get(run.id)?.controller.abort(); this.engineering.delete(run.id);
          for (const stage of run.stages) if (['architecture', 'tasks'].includes(stage.id) && stage.status === 'failed' && !failed.includes(stage)) failed.push(stage);
        }
        if (run.mode === 'model' && failed.some(stage => stage.id === 'spec') && this.specificationRemaining(run) === 0) throw new HttpError(409, '本次规格调用次数已用尽，不能再次请求模型；已保存回答仍保留，可免费重新校验已有有效响应。');
        let usedRepair = false;
        if (run.mode === 'model' && failed.some(stage => stage.id === 'spec') && run.specificationRepair?.sourceRevision === run.sourceRevision) {
          const allowed = new Set(['goal', 'users', 'scope', 'exclude', 'acceptance', 'evidence', 'note']);
          const saved = Object.fromEntries(Object.entries(run.specificationRepair.answers ?? {}).filter(([field, answer]) => allowed.has(field) && typeof answer === 'string' && answer.trim() && answer.length <= 4000).map(([field, answer]) => [field, answer.trim()]));
          if (Object.keys(saved).length) { this.appendSpecificationRepair(project, run, saved, new Date().toISOString()); usedRepair = true; }
        }
        const reset = descendants(run, failed.map(stage => stage.id));
        for (const stage of run.stages) if (reset.has(stage.id) && ['failed', 'blocked'].includes(stage.status)) {
          stage.status = 'pending'; stage.error = null; stage.startedAt = null; stage.finishedAt = null;
        }
        run.status = 'running';
        addEvent(run, `重试 ${failed.map(stage => stage.title).join('、')}，保留已成功阶段与历史日志。${usedRepair ? '已带入保存的规格补充信息。' : ''}`);
      } else throw new HttpError(400, '不支持该操作。');
      if (planningAction) delete run.planningInputIssue;
      await this.persist(project);
      if (repairAutomaticEngineering) this.engineering.delete(run.id);
      if (planningAction || action === 'answer_planning_issue' && input.continue) this.planningInputIssues.delete(run.id);
      if (['revise_spec', 'clarify_spec', 'use_platform_defaults', 'supplement_spec', 'use_local_engineering'].includes(input.action) || action === 'answer_planning_issue' && input.continue) { this.engineering.get(run.id)?.controller.abort(); this.engineering.delete(run.id); }
      this.schedule(project, run);
      return run;
    } catch (error) {
      // Planning decisions have no in-flight stages; a failed save must not grant an in-memory approval.
      if (before) {
        const automaticState = run.automaticDelivery;
        for (const key of Object.keys(run)) delete run[key];
        Object.assign(run, before);
        if (automaticState?.status === 'stop_requested') run.automaticDelivery = automaticState;
        if (run.mode === 'model' && ['awaiting_spec', 'awaiting_review'].includes(run.status)
          && ['approve_spec', 'revise_spec', 'clarify_spec', 'approve_plan', 'revise_plan'].includes(input.action)
          && (error?.status === 400 || error?.planningInput === true)) {
          const message = guardModelContent(error.message.slice(0, 4000).toWellFormed(), process.env.LLM_API_KEY || '').content;
          const issue = { status: run.status, stageId: input.action.endsWith('_spec') ? 'spec' : 'review',
            specRevision: run.specRevision, planRevision: run.planRevision, message };
          this.planningInputIssues.set(run.id, issue);
          if (this.planningInputIssues.size > 100) this.planningInputIssues.delete(this.planningInputIssues.keys().next().value);
        }
      }
      throw error;
    } finally { state.actionBusy = false; this.projectActions.delete(projectId); }
  }

  planningAction(project, run, state, input, { automatic = false } = {}) {
    const { action } = input;
    if (run.workflowVersion !== 2) throw new HttpError(409, '旧版运行仅支持旧版导出确认，请新建运行使用规格和计划版本门禁。');
    if (Object.hasOwn(input, 'dependencyExecution') && (action !== 'revise_plan' || input.dependencyExecution !== true)) {
      throw new HttpError(400, '仅修订开发计划时可选择按依赖执行。');
    }
    if (Object.hasOwn(input, 'executionMode') && (action !== 'revise_plan' || Object.hasOwn(input, 'dependencyExecution')
      || !['overall', 'dependency'].includes(input.executionMode) || !run.engineeringPlan || run.tasks.length < 2)) {
      throw new HttpError(400, '仅修订多任务工程计划时可选择整体开发或按依赖开发。');
    }
    if (Object.hasOwn(input, 'confirmWritePaths') && (action !== 'revise_plan' || input.confirmWritePaths !== true || !run.engineeringPlan)) {
      throw new HttpError(400, '仅修订工程计划时可以明确提交精确可写文件改动。');
    }
    if (state.active.size || run.stages.some(stage => stage.status === 'running')) throw new HttpError(409, '请等待当前阶段结束后审阅或修订。');
    assertCurrentRevision(contentRevision(run.sourceSnapshot ?? project.source), run.sourceRevision);
    const specAction = action.endsWith('_spec');
    const allowed = action === 'revise_spec' ? ['awaiting_spec', 'awaiting_review']
      : ['revise_plan', 'revise_view_selectors'].includes(action) ? ['awaiting_review', 'succeeded'] : [specAction ? 'awaiting_spec' : 'awaiting_review'];
    if (!allowed.includes(run.status)) throw new HttpError(409, '当前运行不在该操作的审阅停点。');
    if (['revise_plan', 'revise_view_selectors'].includes(action) && run.status === 'succeeded') {
      if (!run.planRevision || run.approvals?.plan?.revision !== run.planRevision) throw new HttpError(409, '当前版本没有可修订的已确认计划。');
      if (project.runs.some(item => item !== run && this.planningPeerBlocks(project, item, true))) throw new HttpError(409, '同项目已有其他活动规划，请先处理该运行再修订计划。');
    }
    assertCurrentRevision(specAction ? run.specRevision : run.planRevision, input.revision);
    assertCurrentRevision(contentRevision(run.spec), run.specRevision);
    const feedback = planningFeedback(input.feedback, action.startsWith('reject_'));
    const now = new Date().toISOString();
    const kind = specAction ? 'spec' : 'plan';
    const decision = { action, revision: input.revision, specRevision: run.specRevision, at: now, feedback };
    if (action === 'clarify_spec') {
      if (usesExplicitScope(run) && hasUserClarification(run)) throw new HttpError(409, CLARIFICATION_LIMIT);
      if (run.mode !== 'model' || !run.spec.clarificationRequired || run.spec.requirements.length) throw new HttpError(409, '当前规格不在需求澄清阶段。');
      if (this.hasSpecificationWork(project.id)) throw new HttpError(409, '前次规格调用仍待核对，请稍后继续。');
      if (run.specVersion >= MAX_PLANNING_VERSIONS && this.specificationRemaining(run) !== null) throw new HttpError(409, '规格版本已达上限，请新建运行。');
      if (this.specificationRemaining(run) === 0) throw new HttpError(409, '本次规格整理次数已用尽，可先保存回答；请将已确认的信息补充到需求后重新编排。');
      const result = preparePlanningSpec(run.spec, planningSourceText(run, project.source), run.specQuestions, input.answers ?? {});
      if (result.specQuestions.some(q => !q.answer.trim())) throw new HttpError(400, '请回答全部待澄清问题；暂不确定的内容可以明确写出首版暂不包含。');
      const round = { revision: run.specRevision, at: now, answers: structuredClone(result.specQuestions) };
      const next = { ...run, clarificationHistory: [...(run.clarificationHistory ?? []), round] };
      if (planningSourceText(next, project.source).length > 100000) throw new HttpError(400, '原需求和补充回答合计超过100000字符，请精简回答。');
      run.revisionHistory.spec.push(this.snapshot(run, 'spec'));
      Object.assign(run, result, { clarificationHistory: next.clarificationHistory });
      run.approvals = { spec: null, plan: null }; run.planRevision = null;
      run.tasks = []; run.review = null; delete run.dependencyExecution; delete run.executionPreference; delete run.engineeringPlan; delete run.engineeringFallback;
      this.resetStages(run, descendants(run, ['spec']));
      run.status = 'running'; decision.newRevision = run.specRevision;
      addEvent(run, '已保存补充回答，正在重新整理规格；新规格仍需单独确认。');
    } else if (action.startsWith('approve_')) {
      if (specAction && run.specReview?.required) {
        if (!currentMeeting(run)) throw new HttpError(409, '请先完成当前规格的多 Agent 评审，再联合确认。');
        if (typeof input.meetingRevision !== 'string') throw new HttpError(409, '须一并核对并确认规格、评审纪要和阶段清单，不能绕过规格评审。');
        assertSpecificationMeeting(run, input.meetingRevision);
      }
      if (!run.spec.requirements.length || run.spec.clarificationRequired) throw new HttpError(409, '需求仍待澄清，请回答问题并重新整理规格后再确认。');
      if (run.decisions.some(item => item.action === `reject_${kind}` && item.revision === input.revision)) throw new HttpError(409, '该版本已被驳回，请先修订内容再确认。');
      if ((run.specQuestions ?? []).some(item => item.blocking && !item.answer.trim())) throw new HttpError(409, '仍有阻塞问题未答复，请先修订规格并保存问题答复。');
      if (!specAction) {
        assertCurrentRevision(run.specRevision, input.specRevision);
        assertSpecApproval(run);
        assertCurrentRevision(planningRevision(run), run.planRevision);
        const engineeringPlan = run.engineeringPlan ? assertEngineeringAlignment(run) : null;
        if (automatic && engineeringPlan) assertAutomaticEngineeringGraph(run, engineeringPlan);
        validatePlanningTasks(run.spec, run.tasks);
        if (run.dependencyExecution === true && (automatic || !isModuleWorkflow(run.engineeringPlan, run.tasks))) {
          const graph = assertDependencyExecutionPlan(run.spec, run.tasks);
          if (automatic && engineeringPlan) assertAutomaticPlanEvidence(run.spec, engineeringPlan, graph);
        }
        if (!run.review?.passed || run.review.issues?.length) throw new HttpError(409, '计划检查仍有阻塞问题，不能确认。');
      }
      if (specAction && this.usesEngineering(run)) assertEngineeringSpecification(project, run);
      run.approvals[kind] = specAction ? { revision: run.specRevision, at: now, feedback } : { revision: run.planRevision, specRevision: run.specRevision, at: now, feedback };
      if (specAction && run.specReview?.required) {
        const round = currentMeeting(run);
        round.confirmation = { at: now, specRevision: run.specRevision, bundleRevision: round.bundleRevision, feedback,
          kind: automatic ? 'authorized_automatic_confirmation_of_model_review'
            : round.kind === 'model_review' ? 'human_confirmation_of_model_review' : 'human_confirmation_of_offline_review',
          ...(automatic ? { authorizationId: run.automaticDelivery.authorizationId } : {}) };
        run.approvals.spec.meetingRevision = round.bundleRevision; this.syncMeetingArtifacts(run);
      }
      if (specAction && this.usesEngineering(run) && this.engineeringRemaining(run) === null) run.engineeringBatchStartedAt = now;
      if (!specAction) { run.feedback = feedback; run.approvedAt = now; }
      run.status = 'running';
      addEvent(run, specAction ? '已确认当前规格版本，开始架构与任务规划。' : '已确认当前计划版本，开始导出规划文档。', null, 'success');
    } else if (action.startsWith('reject_')) {
      if (run.decisions.some(item => item.action === action && item.revision === input.revision)) throw new HttpError(409, '该版本已经驳回，请先修订。');
      run.approvals[kind] = null;
      addEvent(run, `用户驳回当前${specAction ? '规格' : '计划'}版本：${feedback}`);
    } else if (specAction) {
      if (run.specVersion >= MAX_PLANNING_VERSIONS) throw new HttpError(409, '规格版本已达到 20 版上限，请新建运行。');
      if (input.spec && !run.spec?.clarificationRequired && typeof input.spec.summary === 'string' && !input.spec.summary.trim()) throw new HttpError(400, '需求摘要为空，请概括要解决的问题和首版要实现的内容。');
      const result = this.prepareSpec(project, run, input.spec ?? run.spec, run.specQuestions, input.answers ?? {});
      if (result.specRevision === run.specRevision) throw new HttpError(409, '规格内容和问题答复均未变化，请作出实际修订。');
      if (run.revisionHistory.spec.some(item => item.revision === result.specRevision)) throw new HttpError(409, '不能恢复为旧规格版本，请保留本次修订依据。');
      const artifact = { name: 'spec.md', title: titles['spec.md'], stageId: 'spec', content: this.renderSpec(result.spec), createdAt: now };
      run.revisionHistory.spec.push(this.snapshot(run, 'spec'));
      if (run.planRevision) run.revisionHistory.plan.push(this.snapshot(run, 'plan'));
      Object.assign(run, result);
      run.specVersion++;
      run.planRevision = null;
      run.approvals = { spec: null, plan: null };
      run.tasks = []; run.review = null; run.feedback = ''; run.approvedAt = null;
      delete run.dependencyExecution;
      delete run.executionPreference;
      delete run.engineeringPlan;
      delete run.engineeringFallback;

      this.resetStages(run, descendants(run, ['architecture', 'tasks']));
      run.artifacts = run.artifacts.filter(item => item.name !== 'spec.md');
      run.artifacts.push(artifact);
      run.status = 'awaiting_spec';
      decision.newRevision = run.specRevision;
      addEvent(run, '已保存新规格版本；旧确认及下游计划已失效，历史结果保留。');
    } else {
      if (run.planVersion >= MAX_PLANNING_VERSIONS) throw new HttpError(409, '计划版本已达到 20 版上限，请新建运行。');
      assertSpecApproval(run);
      assertCurrentRevision(planningRevision(run), run.planRevision);
      let tasks;
      let engineeringPlan = run.engineeringPlan;
      const requestedMode = input.executionMode ?? (input.dependencyExecution === true ? 'dependency' : undefined);
      const previousMode = run.dependencyExecution === true ? 'dependency' : 'overall';
      const executionPreference = requestedMode && requestedMode !== previousMode && (input.executionMode || run.executionPreference)
        ? { mode: requestedMode, version: run.planVersion + 1 } : run.executionPreference;
      if (['revise_route_roles', 'revise_route_contracts', 'revise_view_selectors'].includes(action)) {
        if (!engineeringPlan) throw new HttpError(409, '当前运行没有可修订的工程接口草案。');
        if (Object.keys(input).some(key => !['action', 'revision', 'changes', 'feedback'].includes(key))) throw new HttpError(400, '接口修订包含未授权字段。');
        const revise = action === 'revise_view_selectors' ? reviseEngineeringViewSelectors
          : action === 'revise_route_contracts' ? reviseEngineeringRouteContracts : reviseEngineeringRouteRoles;
        ({ tasks, engineeringPlan } = revise(run, input.changes));
      } else {
        tasks = validatePlanningTasks(run.spec, input.tasks, { previous: run.tasks });
        if (requestedMode === 'dependency') assertDependencyExecutionPlan(run.spec, tasks);
        if (engineeringPlan) {
          if (contentRevision(tasks) === contentRevision(run.tasks)) assertEngineeringAlignment(run);
          else ({ tasks, engineeringPlan } = reviseEngineeringTasks(run, tasks, { confirmWritePaths: input.confirmWritePaths === true }));
        }
      }
      const moduleWorkflow = isModuleWorkflow(engineeringPlan, tasks);
      const executionMode = requestedMode ?? executionPreference?.mode;
      const dependencyExecution = executionMode ? executionMode === 'dependency' : run.dependencyExecution === true || moduleWorkflow;
      if (requestedMode !== 'dependency' && dependencyExecution && !moduleWorkflow) assertDependencyExecutionPlan(run.spec, tasks);
      const architecture = engineeringPlan ? { name: 'architecture.md', title: titles['architecture.md'], stageId: 'architecture', content: renderEngineeringArchitecture(engineeringPlan), createdAt: now } : null;
      const revisionRun = architecture ? { ...run, artifacts: run.artifacts.map(item => item.name === 'architecture.md' ? architecture : item) } : run;
      const revision = planningRevision({ ...revisionRun, dependencyExecution, executionPreference }, tasks, engineeringPlan);
      if (revision === run.planRevision) throw new HttpError(409, '任务计划内容未变化，请作出实际修订。');
      if (run.revisionHistory.plan.some(item => item.revision === revision)) throw new HttpError(409, '不能恢复为旧计划版本，请保留本次修订依据。');
      const artifact = { name: 'task.md', title: titles['task.md'], stageId: 'tasks', content: engineeringPlan ? renderEngineeringTasks(this.planner, run.spec, tasks) : this.planner.renderTasks(run.spec, tasks), createdAt: now };
      run.revisionHistory.plan.push(this.snapshot(run, 'plan'));
      run.tasks = tasks; run.planRevision = revision; run.planVersion++;
      if (dependencyExecution) run.dependencyExecution = true;
      else delete run.dependencyExecution;
      if (executionPreference) run.executionPreference = executionPreference;
      if (engineeringPlan) run.engineeringPlan = engineeringPlan;
      run.approvals.plan = null; run.review = null; run.feedback = ''; run.approvedAt = null;
      this.resetStages(run, new Set(['review', 'export']));
      run.artifacts = run.artifacts.filter(item => item.name !== 'task.md');
      if (architecture) run.artifacts = run.artifacts.map(item => item.name === 'architecture.md' ? architecture : item);
      run.artifacts.push(artifact);
      run.status = 'running';
      decision.newRevision = run.planRevision;
      addEvent(run, '已保存新计划版本；旧计划确认已失效，重新运行覆盖与依赖检查。');
    }
    run.decisions.push(decision);
  }

  async shutdown() {
    this.closed = true;
    for (const entry of new Set([...this.specification.values(), ...this.specificationPending])) entry.controller.abort();
    for (const entry of this.engineering.values()) entry.controller.abort();
    for (const entry of this.engineeringPending) entry.controller.abort();
    await Promise.allSettled([...this.checkpointWork]);
    await Promise.allSettled([...this.runtime.values()].flatMap(state => [...state.active.values()]));
    await this.store.flush();
  }
}
