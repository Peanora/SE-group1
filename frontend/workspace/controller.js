import { renderTaskSchedule, wireTaskSchedule } from './task-schedule.js';
import { renderRunTrace } from './run-trace.tsx';
import { clearEventEvidence, renderEventEvidence, renderStageEvidence, renderWorkflowEvidence } from './run-evidence.tsx';
import { showDeliveryOverview, showExecutionTimeline, showProjects, showRunHistory, showRunTimeline } from './projections.tsx';
import { candidateDeliverySteps, candidateDiagnostic, candidateUsage, candidateWorkflowEvidence, currentCandidateStep } from './candidate-progress.js';
import { canEditPlanTasks, createPlanningReview } from '../../public/planning-review.js';
import { createSpecRepair } from '../../public/spec-repair.js';
import { createPlanningIssue } from '../../public/planning-issue.js';
import { createSpecificationMeeting, specificationMeetingBundle, specificationMeetingStatus } from '../../public/specification-meeting.js';
import { createExecutionPanel } from '../../public/execution-panel.js';
import { createVerificationPlans } from '../../public/verification-plans.js';
import { createPlannedExecutionPanel, executionRoleProgress } from '../../public/planned-execution.js';
import { createProjectEvolution } from '../../public/project-evolution.js';
import { createSourceChanges } from '../../public/source-changes.js';
import { createSimulatedTasks, SIM_STATUS } from '../../public/simulated-tasks.js';
import { createWorkspaceLayout, WORKSPACE_VIEWS } from '../../public/workspace-layout.js';
import { createWorkspaceNotices } from '../../public/workspace-notices.js';
import { deliverySteps } from '../../public/delivery-workflow.js';
import { evaluateDeliveryGates } from '../../lib/delivery-gates.mjs';
import { createTaskOrchestration } from '../../public/task-orchestration-view.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const escape = (value = '') => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const taskOrchestration = createTaskOrchestration($('#records-body'), {
  escape, onLayoutChange: () => { if (state.tab === 'tasks') renderRecords(); },
  onChangeDependency: (...values) => { assertEditableTaskGraph(); planningReview.changeDependency(...values); },
  onSaveGraph: async dependencyExecution => { assertEditableTaskGraph(); await planningReview.saveTaskGraph(dependencyExecution); },
  onError: error => showError(error, 'tasks'),
});
const state = { health: null, projects: [], project: null, run: null, automatic: null, stageId: 'spec', taskId: null, artifactName: 'task.md', tab: 'events', raw: false, busy: false, epoch: 0, selectionPending: false, pollTimer: null, feedback: '', importFile: null, filename: 'requirements.md' };
wireTaskSchedule($('#records-body'));
let sourceReadyProject = '';
let expandedAutomaticRun = '';
let automaticSourceConsent = null;
let automaticRetryConsent = null;
let automaticReuseConsent = null;
let taskExecutionSignature = '';
const notices = createWorkspaceNotices({ errorBanner: $('#error-banner'), errorText: $('#error-text'), dismissButton: $('#dismiss-error'), toast: $('#toast'),
  getContext: () => ({ projectId: state.project?.id || '', runId: state.run?.id || '' }), locate: locateWorkspaceProblem });
const workspaceLayout = createWorkspaceLayout({ getContext: () => ({ projectId: state.selectionPending ? '' : state.project?.id || '', runId: state.run?.id || '',
  busy: state.busy, runStatus: state.run?.status, historical: historicalRun(), hiddenViews: candidateMode() && candidateRun() ? ['plan', 'tasks'] : [] }),
  isViewReady: view => view !== 'source' || sourceReadyProject === state.project?.id,
  onViewChange: view => {
    if (view === 'tasks') { state.tab = 'tasks'; renderRecords(); }
    if (view === 'execution') selectDeliverySurface('overview');
    if (view === 'trace') renderTrace();
    if (state.project && !state.selectionPending) rememberSelection(view);
  } });
let executionContextKey = '';
let sourceContextKey = '';
let simulationContextKey = '';
function simulationContext() {
  if (state.selectionPending || customEngineRun()) return { projectId: '', runId: '', planRevision: '', current: false };
  return { projectId: state.project?.id ?? '', runId: state.run?.id ?? '', planRevision: state.run?.planRevision ?? '', current: !historicalRun() };
}
const simulatedTasks = createSimulatedTasks({ api, getContext: simulationContext,
  onUpdate: () => { if (state.tab === 'tasks') renderRecords(); }, onError: error => showError(error, 'simulation'),
  onFailure: ({ message, context }) => notices.error(message, { source: 'simulation', context }) });
simulatedTasks.mount(document.querySelector('#simulation-panel-host'));
function syncSimulatedTasks() {
  const key = JSON.stringify(simulationContext());
  if (key !== simulationContextKey) { simulationContextKey = key; void simulatedTasks.refresh(); }
}
function projectSourceVersion(project = state.project) {
  return project?.sourceVersion ?? { revision: project?.currentSourceRevision, generation: project?.sourceGeneration };
}
function historicalRun(run = state.run) {
  const { revision, generation } = customEngineRun(run) ? projectSourceVersion()
    : { revision: state.project?.currentSourceRevision, generation: state.project?.sourceGeneration };
  return !!run && (run.sourceSuperseded === true || (revision !== undefined
    && (run.sourceRevision !== revision || (run.sourceGeneration ?? 0) !== generation)));
}
function candidateMode() { return state.health?.automaticDelivery?.engine === 'candidate'; }
function candidateRun(run = state.run) { return run?.automaticDelivery?.engine === 'candidate'; }
function agenticRun(run = state.run) { return run?.automaticDelivery?.engine === 'agentic'; }
function customEngineRun(run = state.run) { return candidateRun(run) || agenticRun(run); }
function workflowRun(run = state.run) { return candidateRun(run) && run.automaticDelivery.protocol === 'workflow'; }
function candidateStatus() {
  return automaticStatus() ?? (state.automatic?.runId === state.run?.id ? state.automatic?.result : null) ?? state.run?.automaticDelivery;
}
function automaticStatus() {
  const run = state.run;
  if (state.selectionPending || !run?.automaticDelivery || historicalRun(run)) return null;
  if (state.automatic?.runId === run.id) return state.automatic.result;
  if (customEngineRun(run)) return {
    ...run.automaticDelivery, status: run.automaticDelivery.status || 'queued', stage: run.automaticDelivery.stage || 'source',
    downloadAvailable: Boolean(run.automaticDelivery.status === 'completed' && run.automaticDelivery.delivery?.sha256),
    canRequestStop: false,
  };
  return {
    status: 'queued', stage: 'source', message: '正在读取自动交付进度。',
  };
}
function reusableCandidateContext() {
  if (state.health?.automaticDelivery?.protocol !== 'workflow' || !workflowRun()) return null;
  const { reusableCandidate } = automaticStatus() ?? {};
  const { revision, generation } = projectSourceVersion();
  if (!revision || !Number.isSafeInteger(generation) || reusableCandidate?.runId !== state.run.id
    || !/^[a-f0-9]{40}$/u.test(reusableCandidate.candidateCommit ?? '')) return null;
  return { projectId: state.project.id, runId: reusableCandidate.runId, candidateCommit: reusableCandidate.candidateCommit, revision, generation };
}
function automaticOwnsRun() {
  return ['queued', 'running', 'needs_clarification', 'stop_requested'].includes(automaticStatus()?.status);
}
function planningStartBlocked(run, automatic = false) {
  return !historicalRun(run) && (automaticOwnsRun() || ACTIVE.has(run?.status)
    && (!automatic || run?.canStartAutomaticAfterChecklistFailure !== true));
}
function automaticClarifying() { return automaticStatus()?.status === 'needs_clarification'; }
const verificationRetryLabels = { generate: '重试验收清单', saved: '使用已保存清单继续', compile: '核对原清单继续', plan: '修复工程计划', replace_interrupted: '继续清单修复' };
const developmentRetryLabel = '按原计划重新开发';
function verificationRetryContext() {
  if (customEngineRun()) return null;
  const run = state.run, status = automaticStatus(), retry = status?.retryVerification;
  const mode = retry?.mode ?? (Number.isSafeInteger(retry?.maxAttempts) && retry.maxAttempts >= 0
    ? retry.maxAttempts === 0 ? 'saved' : 'generate' : null);
  const resumableStatus = mode === 'replace_interrupted' ? status?.status === 'interrupted' : ['failed', 'stopped'].includes(status?.status);
  if (!resumableStatus || !run.planRevision || typeof status.updatedAt !== 'string' || !status.updatedAt
    || !Object.hasOwn(verificationRetryLabels, mode)
    || state.health?.teamAccess?.enabled && state.actorRole !== 'owner') return null;
  return { projectId: state.project.id, runId: run.id, planRevision: run.planRevision, updatedAt: status.updatedAt, proposalId: status.proposalId, mode,
    agentRole: retry.agentRole, message: status.message };
}
function stageChecklistRetryContext() {
  if (customEngineRun()) return null;
  const run = state.run, status = automaticStatus(), retry = status?.retryStageChecklist;
  if (status?.status !== 'failed' || status.stage !== 'spec' || !retry?.roundId || !retry.specRevision
    || retry.specRevision !== run?.specRevision || !status.updatedAt
    || state.health?.teamAccess?.enabled && state.actorRole !== 'owner') return null;
  return { mode: 'stage-checklist', projectId: state.project.id, runId: run.id, specRevision: retry.specRevision,
    roundId: retry.roundId, updatedAt: status.updatedAt, message: status.message };
}
function developmentRetryContext() {
  if (customEngineRun()) return null;
  const run = state.run, status = automaticStatus(), executionId = status?.retryDevelopment?.executionId;
  if (!['failed', 'interrupted'].includes(status?.status) || !['coding', 'testing'].includes(status.stage)
    || !/^[A-Za-z0-9_-]{1,128}$/u.test(executionId ?? '') || executionId !== status.executionId
    || typeof status.updatedAt !== 'string' || !status.updatedAt || !run?.planRevision
    || state.health?.teamAccess?.enabled && state.actorRole !== 'owner') return null;
  return { mode: 'development', projectId: state.project.id, runId: run.id, planRevision: run.planRevision,
    executionId, updatedAt: status.updatedAt, unknownUsageCalls: status.retryDevelopment.unknownUsageCalls ?? 0 };
}
function workflowRecoveryContext() {
  if (customEngineRun() || !state.run || state.health?.teamAccess?.enabled && state.actorRole !== 'owner') return null;
  const status = automaticStatus(), recovery = status?.recovery;
  if (!/^[a-f0-9]{64}$/u.test(recovery?.revision ?? '')) return null;
  const mode = { stage_checklist: 'stage-checklist', verification: status.retryVerification?.mode,
    development: 'development', planning: 'planning', delivery: 'delivery' }[recovery.action];
  if (!mode) return null;
  return { mode, revision: recovery.revision, requiresModelApproval: recovery.requiresModelApproval, stage: recovery.stage,
    projectId: state.project.id, runId: state.run.id, agentRole: status.retryVerification?.agentRole,
    unknownUsageCalls: status.retryDevelopment?.unknownUsageCalls ?? 0 };
}
function executionContext() {
  if (state.selectionPending || customEngineRun()) return { projectId: '', runId: '', specRevision: '', planRevision: '', planningStatus: 'unconfirmed' };
  const run = state.run;
  const confirmed = !historicalRun(run) && run?.workflowVersion === 2 && run.approvals?.spec?.revision === run.specRevision
    && run.approvals?.plan?.revision === run.planRevision && run.approvals?.plan?.specRevision === run.specRevision
    && !!run.specRevision && !!run.planRevision && run.review?.passed === true;
  return { projectId: state.project?.id ?? '', runId: run?.id ?? '', specRevision: run?.specRevision ?? '',
    planRevision: run?.planRevision ?? '', planningStatus: confirmed ? 'confirmed' : 'unconfirmed' };
}
const executionPanel = createExecutionPanel({ api: executionApi, getContext: executionContext, onError: error => showError(error, 'execution'),
  onFailure: ({ message, context }) => notices.error(message, { source: 'execution', context }) });
void executionPanel.mount(document.querySelector('#execution-panel-host'));
let verificationPlans = null, verificationContextKey = '';
let plannedPanel = null, plannedContextKey = '';
let evolutionPanel = null, evolutionContextKey = '';
const evolutionContext = () => ({ ...executionContext(), sourceRevision: state.run?.sourceRevision ?? '', sourceGeneration: state.run?.sourceGeneration ?? 0 });
function syncExecutionPanel() {
  const candidate = candidateRun();
  $('#delivery-station-tabs').hidden = candidate;
  if (candidate && $('#delivery-pane-overview').hidden) selectDeliverySurface('overview');
  const next = JSON.stringify(executionContext());
  if (next !== executionContextKey) { executionContextKey = next; void executionPanel.refresh(); }
  // A running older server can serve fresh static files before its next restart.
  // Only request the new routes after the server advertises the capability.
  const available = !candidate && state.health?.verificationPlanning?.available === true && state.health.verificationPlanning.phase === 'definition_only';
  $('#verification-plans-section').hidden = !available;
  $('#verification-plans-unavailable').hidden = candidate || !state.health || available;
  if (!available && verificationPlans) { verificationPlans.destroy(); verificationPlans = null; verificationContextKey = ''; }
  if (available && !verificationPlans) {
    verificationPlans = createVerificationPlans({ api: verificationApi, getContext: executionContext, onError: error => showError(error, 'verification'),
      onUpdate: renderDeliveryProgress, onApproved: () => { openDeliveryStage('coding'); void plannedPanel?.refresh(); }, autoRepairOnPropose: true,
      failureRecovery: state.health.verificationPlanning.failureRecovery === true, canEdit: () => !state.health?.teamAccess?.enabled || state.actorRole === 'owner',
      automated: automaticOwnsRun, getAutomaticRetry: verificationRetryContext,
      onAutomaticRetry: retry => { if (!state.busy && !state.selectionPending) showAutomaticConsent(retry); } });
    verificationContextKey = next; void verificationPlans.mount($('#verification-plans-host'));
  } else if (verificationPlans && next !== verificationContextKey) { verificationContextKey = next; void verificationPlans.refresh(); }
  else verificationPlans?.syncStatus();
  const plannedAvailable = available && state.health?.plannedExecution?.available === true && state.health.plannedExecution.profile === 'planned-web-v1';
  $('#planned-execution-section').hidden = !plannedAvailable;
  $('#planned-execution-unavailable').hidden = candidate || !state.health || plannedAvailable;
  if (!plannedAvailable && plannedPanel) { plannedPanel.destroy(); plannedPanel = null; plannedContextKey = ''; }
  if (plannedAvailable && !plannedPanel) {
    plannedPanel = createPlannedExecutionPanel({ api: plannedApi, getContext: executionContext, onError: error => showError(error, 'planned'),
      onFailure: ({ message, context }) => notices.error(message, { source: 'planned', context }),
      onUpdate: () => { renderDeliveryProgress(); updateTaskExecutionView(); }, openVerification: () => openDeliveryStage('verification'), reviseChecklist: prepareChecklistRevision,
      automated: automaticOwnsRun,
      canReviseChecklist: () => !state.busy && !state.selectionPending && (!state.health?.teamAccess?.enabled || state.actorRole === 'owner') });
    plannedContextKey = next; void plannedPanel.mount($('#planned-execution-host'));
  } else if (plannedPanel && next !== plannedContextKey) { plannedContextKey = next; void plannedPanel.refresh(); }
  const evolutionAvailable = plannedAvailable && state.health?.localEvolution?.available === true;
  $('#project-evolution-section').hidden = !evolutionAvailable;
  $('#local-delivery-unavailable').hidden = candidate || !state.health || evolutionAvailable;
  if (!evolutionAvailable && evolutionPanel) { evolutionPanel.destroy(); evolutionPanel = null; evolutionContextKey = ''; }
  const evolutionNext = JSON.stringify(evolutionContext());
  if (evolutionAvailable && !evolutionPanel) {
    evolutionPanel = createProjectEvolution({ api: plannedApi, getContext: evolutionContext, onError: error => showError(error, 'release') });
    evolutionContextKey = evolutionNext; void evolutionPanel.mount($('#project-evolution-host'));
  } else if (evolutionPanel && evolutionNext !== evolutionContextKey) { evolutionContextKey = evolutionNext; void evolutionPanel.refresh(); }
}
const sourceChanges = createSourceChanges({ api: sourceApi, getContext: () => ({ projectId: state.selectionPending ? '' : state.project?.id ?? '' }),
  onReady: ({ projectId }) => {
    if (state.selectionPending || projectId !== state.project?.id) return;
    sourceReadyProject = projectId; workspaceLayout.restore();
  },
  onApplied: async change => { if (change.projectId !== state.project?.id || state.selectionPending) return; if (await refreshSourceProject(change.projectId, state.epoch)) toast('新需求已应用，请重新编排并确认规格和计划'); },
  onReplan: ({ projectId, revision, generation }) => {
    const source = projectSourceVersion();
    if (state.selectionPending || projectId !== state.project?.id || revision !== source.revision || generation !== source.generation) throw new Error('需求版本已变化，请刷新核对后再重新规划。');
    if ($('#start-run').disabled) throw new Error('当前不能启动规划，请先核对已有运行状态、规划模式和预算提示。');
    workspaceLayout.show('plan');
    return startRun({ revision, generation });
  },
  onError: error => showError(error, 'source') });
void sourceChanges.mount(document.querySelector('#source-changes-host'));
function syncSourceChanges() {
  $('#source-changes-section').hidden = !state.project || state.selectionPending;
  const next = state.selectionPending ? '' : state.project?.id ?? '';
  if (next !== sourceContextKey) { sourceContextKey = next; sourceReadyProject = ''; void sourceChanges.refresh(); }
}
async function refreshSourceProject(projectId, epoch, expected) {
  const { project } = await api(`/api/projects/${encodeURIComponent(projectId)}`);
  if (epoch !== state.epoch || state.selectionPending || state.project?.id !== projectId) return false;
  const { revision, generation } = projectSourceVersion(project);
  if (expected && ((generation ?? 0) < expected.generation || (generation === expected.generation && revision !== expected.revision))) throw new Error('项目输入版本尚未核对一致，请刷新后继续。');
  const runId = state.run?.id;
  const updatedEpoch = ++state.epoch; clearTimeout(state.pollTimer);
  state.project = { ...project, runs: project.runs || [] };
  state.run = preferredRun(runId);
  rememberSelection(); renderAll(); schedulePoll();
  await refreshProjects();
  return updatedEpoch === state.epoch && !state.selectionPending && state.project?.id === projectId;
}
async function sourceApi(url, options) {
  const projectId = state.project?.id, epoch = state.epoch, noticeContext = { projectId, runId: state.run?.id || '' };
  const result = await api(url, options);
  if (options?.method === 'POST' && epoch === state.epoch && projectId === state.project?.id) notices.clear({ source: 'source', context: noticeContext });
  // A different request may apply a source version while this page is open.
  // Re-read persisted project facts before displaying actions for its old runs.
  if ((!options?.method || options.method === 'GET') && projectId && !state.selectionPending && epoch === state.epoch && state.project?.id === projectId
    && url === `/api/projects/${encodeURIComponent(projectId)}/changes` && Number.isSafeInteger(result?.current?.generation)
    && result.current.generation !== (projectSourceVersion().generation ?? 0)) await refreshSourceProject(projectId, epoch, result.current);
  return result;
}
async function executionApi(url, options) {
  const context = { projectId: state.project?.id || '', runId: state.run?.id || '' };
  const result = await api(url, options);
  if (options?.method === 'POST') notices.clear({ source: 'execution', context });
  return result;
}
async function verificationApi(url, options) {
  const context = { projectId: state.project?.id || '', runId: state.run?.id || '' };
  const result = await api(url, options);
  if (options?.method === 'POST') { notices.clear({ source: 'verification', context }); void plannedPanel?.refresh(); }
  return result;
}
async function plannedApi(url, options) {
  const context = { projectId: state.project?.id || '', runId: state.run?.id || '' };
  const result = await api(url, options);
  if (options?.method === 'POST') notices.clear({ source: 'planned', context });
  return result;
}
const ACTIVE = new Set(['running', 'paused', 'awaiting_spec', 'awaiting_review']);
const STATUS = { pending: '待执行', running: '执行中', paused: '已暂停', succeeded: '已完成', failed: '执行失败', blocked: '被阻塞', awaiting_spec: '等待规格确认', awaiting_review: '等待计划确认', idle: '尚未开始' };
const STAGES = [
  { id: 'intake', title: '需求接收', dependsOn: [], x: 1.5, y: 110, description: '读取原始需求，保留本次运行的输入快照，检查文档是否可处理。', output: '需求文本与运行快照' },
  { id: 'spec', title: '规格整理', dependsOn: ['intake'], x: 20, y: 110, description: '整理项目目标、功能要求、约束与待确认事项，并为需求建立可追踪的编号。', output: 'spec.md' },
  { id: 'architecture', title: '架构设计', dependsOn: ['spec'], x: 40, y: 30, description: '规格确认后，根据确认版本形成模块职责、数据流和技术方案建议。', output: 'architecture.md' },
  { id: 'tasks', title: '任务拆解', dependsOn: ['spec'], x: 40, y: 190, description: '规格确认后，将需求转换为带有依赖、验收条件和来源编号的开发任务。', output: 'task.md' },
  { id: 'review', title: '计划校验', dependsOn: ['architecture', 'tasks'], x: 62, y: 110, description: '检查任务依赖与需求覆盖，汇总需要人工检查的内容。校验后等待你确认。', output: 'review.md' },
  { id: 'export', title: '文档导出', dependsOn: ['review'], x: 82, y: 110, description: '在你确认后生成开发交接说明，并准备包含全部产物的文档包。', output: 'handoff.md / plan.json' },
];
const ICONS = {
  document: '<svg viewBox="0 0 20 24" aria-hidden="true"><path d="M3 1h9l5 5v17H3Z"/><path d="M12 1v6h5M6 11h8M6 15h8M6 19h5"/></svg>',
  log: '<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="5" y="4" width="22" height="25" rx="3"/><path d="M10 11h12M10 17h12M10 23h7"/></svg>',
  graph: '<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="2" y="11" width="8" height="10" rx="2"/><rect x="22" y="2" width="8" height="9" rx="2"/><rect x="22" y="22" width="8" height="9" rx="2"/><path d="M10 16h6V6h6M16 16v10h6"/></svg>',
};
const SAMPLE = `# 工单协作系统需求

## 项目目标

为一个 5 至 20 人的软件开发小组提供工单协作工具。成员能够提交问题，负责人能够分派处理，测试人员能够复核结果。系统需要通过网页操作，并保留完整的状态变更记录。

## 用户角色

- 成员可以创建工单、查看自己提交或参与的工单，并追加评论。
- 项目负责人可以查看项目内全部工单、分派负责人，并调整优先级。
- 测试人员可以将待验证工单标为已解决，或退回处理中并填写原因。

## 功能需求

### F01 用户登录

用户通过邮箱和密码登录。未登录访问工单页面时，跳转到登录页面。登录失败应给出提示；退出登录后，不能继续使用原会话访问受保护页面。

### F02 工单创建

成员填写标题、问题描述、优先级和所属项目后创建工单。标题和描述必填。创建成功后展示工单详情，记录提交人和创建时间。空标题应阻止提交并指出缺失字段。

### F03 负责人分派

项目负责人可以给工单指定一名项目成员作为处理人。普通成员不能替别人分派工单。分派完成后，在工单详情中显示处理人，并在变更记录中显示操作者和时间。

### F04 状态流转

工单依次经历待处理、处理中、待验证和已解决。处理人可以将待处理改为处理中，并提交处理结果进入待验证；测试人员可以确认已解决或填写原因退回处理中。非法状态跳转应被拒绝，原状态保持不变。

### F05 评论与变更记录

项目内成员可以追加纯文本评论。工单详情按时间显示评论与状态变更记录，包括操作者、时间和内容。评论内容按文本展示，不能作为网页脚本执行。

### F06 列表筛选

用户能够按状态、处理人和优先级筛选工单，支持按标题关键字搜索。列表分页展示，每页 20 条。没有匹配项时显示空状态，并允许清除筛选条件。

## 非功能约束

- 前端支持桌面和手机浏览器，常用操作可以使用键盘完成。
- 服务端检查角色权限，不能只通过隐藏前端按钮控制访问。
- 工单、评论和变更记录需要持久化，服务重启后仍可查询。
- 错误提示应说明失败原因，日志不能记录用户明文密码。

## 验收场景

1. 成员登录，创建一个高优先级工单，并在列表中搜索到该工单。
2. 负责人分派处理人，处理人提交结果，测试人员确认已解决。
3. 成员尝试替别人分派工单时被拒绝，工单原分派保持不变。
4. 输入包含 HTML 标签的评论，页面显示文本且不执行标签。
5. 重启服务后，原工单及其完整变更记录仍可查看。

## 待确认事项

- 首版是否需要邮件通知和找回密码。
- 项目是否可以包含外部协作者。
- 目标部署环境与数据库选择。
`;

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && state.health?.teamAccess?.enabled) window.location.replace(teamUrl(addressedRun()));
  if (!response.ok) throw new Error(data.error || `服务请求失败（${response.status}）`);
  return data;
}
function basePath() { return `/api/projects/${encodeURIComponent(state.project.id)}/runs/${encodeURIComponent(state.run.id)}`; }
function showError(error, source = 'planning') { notices.error(error, { source }); }
function clearError() { notices.clear(); }
function toast(message) { notices.success(message); }
function formatTime(value, full = false) {
  if (!value || Number.isNaN(new Date(value).getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', ...(full ? { month: '2-digit', day: '2-digit' } : {}), hour: '2-digit', minute: '2-digit', ...(full ? {} : { second: '2-digit' }), hour12: false }).format(new Date(value));
}
function duration(stage) {
  if (!stage?.startedAt) return '—';
  const seconds = Math.max(0, ((stage.finishedAt ? new Date(stage.finishedAt) : new Date()) - new Date(stage.startedAt)) / 1000);
  return seconds < 1 ? `${Math.round(seconds * 1000)} ms` : `${seconds.toFixed(1)} 秒`;
}
function replacePreservingFocus(container, html) {
  const key = container.contains(document.activeElement) ? document.activeElement.dataset.focusKey : null;
  const oldScroll = { left: container.scrollLeft, top: container.scrollTop };
  container.innerHTML = html;
  container.scrollLeft = oldScroll.left; container.scrollTop = oldScroll.top;
  if (key) $$('[data-focus-key]', container).find((item) => item.dataset.focusKey === key)?.focus({ preventScroll: true });
}
function sortedRuns(project = state.project) { return [...(project?.runs || [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)); }
function preferredRun(runId, fromSession = false) {
  const runs = sortedRuns();
  const selected = runs.find(run => run.id === runId);
  if (candidateMode()) return selected ?? runs[0] ?? null;
  if (selected && (!fromSession || !candidateRun(selected))) return selected;
  return runs.find(run => !candidateRun(run)) ?? runs[0] ?? null;
}
function stageOf(id) { return state.run?.stages?.find((stage) => stage.id === id); }
function stageTitle(id) { return stageOf(id)?.title || STAGES.find((stage) => stage.id === id)?.title || '运行'; }
function specClarificationPending(run = state.run) {
  return Boolean(run?.workflowVersion === 2 && run.status === 'awaiting_spec'
    && (run.spec?.clarificationRequired || run.specQuestions?.some(item => item.blocking && !item.answer?.trim())));
}
function issueCoversSpecQuestions(run = state.run) {
  return specClarificationPending(run) && run?.planningIssue?.stageId === 'spec' && !run.planningIssue.fromInput;
}
function runStatusLabel(run = state.run) {
  if (!run) return '';
  const automatic = { queued: '自动交付准备中', running: '自动交付中', needs_clarification: '等待补充需求', stop_requested: '等待停止自动推进', stopped: '已停止自动推进', completed: '已通过验收', failed: '自动交付失败', interrupted: '自动交付已中断' }[run.automaticDelivery?.status];
  const label = automatic || (specClarificationPending(run) ? '等待补充需求' : STATUS[run.status] || run.status);
  if (agenticRun(run)) return `Agentic · ${label}`;
  return candidateRun(run) && !candidateMode() ? `试验交付 · ${label}` : label;
}
function agenticDeliverySteps(automatic, run = state.run) {
  const status = automatic?.status || 'running';
  const stage = automatic?.stage || 'spec';
  const phase = automatic?.phase || '';
  const failed = ['failed', 'interrupted', 'stopped'].includes(status);
  const completed = status === 'completed';
  const failText = status === 'interrupted' ? '已中断' : status === 'stopped' ? '已停止' : '未通过';
  const hasSpec = Boolean(run?.specRevision || run?.spec || automatic?.specRevision);
  const taskCount = Array.isArray(run?.tasks) && run.tasks.length ? run.tasks.length : (automatic?.taskCount ?? 0);
  const hasPlan = Boolean(run?.planRevision || taskCount > 0 || automatic?.planRevision);
  const attempts = Array.isArray(automatic?.attempts) ? automatic.attempts : (Array.isArray(run?.automaticDelivery?.attempts) ? run.automaticDelivery.attempts : []);
  const lastAttempt = attempts.at(-1);
  const reqCount = run?.spec?.requirements?.length ?? automatic?.spec?.requirements?.length ?? 0;
  const template = automatic?.workflowTemplate || run?.workflowTemplate || 'standard';
  const stageRank = {
    source: 0, spec: 1, 'spec-approval': 2, plan: 3, 'plan-approval': 4,
    coding: 5, verification: 6, testing: 7, delivery: 8,
  };
  const rank = completed ? 9 : (stageRank[stage] ?? 1);
  const step = (id, title, stepState, text, detail = '') => ({ id, title, state: stepState, text, detail });

  const sourceStep = step('source', '需求输入', 'done', '已导入', state.project?.source?.filename || '');

  const specStep = hasSpec || rank > 1
    ? step('spec', '设计规格', 'done', '已生成', reqCount ? `${reqCount} 条需求` : '')
    : stage === 'spec'
      ? step('spec', '设计规格', failed ? 'failed' : 'working', failed ? failText : '正在整理', automatic?.message || '')
      : step('spec', '设计规格', 'idle', '尚未开始');

  const specApprovalStep = hasSpec || rank > 2
    ? step('spec-approval', '确认规格', 'done', '已自动确认')
    : step('spec-approval', '确认规格', 'idle', '等待规格草案');

  const planStep = hasPlan || rank > 3
    ? step('plan', '开发计划', 'done', '已生成', taskCount ? `${taskCount} 个任务` : (template === 'fast' ? '快速流程' : ''))
    : stage === 'plan'
      ? step('plan', '开发计划', failed ? 'failed' : 'working', failed ? failText : 'PM 拆解中', automatic?.message || '')
      : step('plan', '开发计划', 'idle', '等待规格确认');

  const planApprovalStep = hasPlan || rank > 4
    ? step('plan-approval', '确认计划', 'done', 'DAG 已核对')
    : step('plan-approval', '确认计划', 'idle', '等待计划草案');

  const verificationStep = completed || rank > 6 || (attempts.length > 0 && rank >= 6)
    ? step('verification', '验收准备', 'done', '独立脚本就绪', 'node:test + Edge')
    : stage === 'verification' || phase === 'generate_tests'
      ? step('verification', '验收准备', failed ? 'failed' : 'working', failed ? failText : '生成独立脚本', automatic?.message || '')
      : hasPlan || rank >= 5
        ? step('verification', '验收准备', 'waiting', '待生成独立脚本')
        : step('verification', '验收准备', 'idle', '等待计划确认');

  const codingDetail = attempts.length ? `第 ${attempts.length} 轮候选` : (phase === 'coding_turn' ? `Turn ${automatic?.progress?.turn ?? 1}` : '');
  const codingStep = completed || rank > 5
    ? step('coding', '编写代码', 'done', '候选已固定', codingDetail)
    : stage === 'coding'
      ? step('coding', '编写代码', failed ? 'failed' : 'working', failed ? failText : (phase === 'self_check' ? '编码自检中' : '工具循环编码中'), codingDetail || automatic?.message || '')
      : step('coding', '编写代码', 'idle', '等待计划确认');

  const checkDetail = lastAttempt
    ? `HTTP ${lastAttempt.http?.passed ?? 0}/${(lastAttempt.http?.passed ?? 0) + (lastAttempt.http?.failed ?? 0)}，Edge ${lastAttempt.browser?.passed ?? 0}/${(lastAttempt.browser?.passed ?? 0) + (lastAttempt.browser?.failed ?? 0)}`
    : '';
  const testingStep = completed || rank > 7
    ? step('testing', '测试与审查', 'done', '验收通过', checkDetail)
    : stage === 'testing'
      ? step('testing', '测试与审查', failed ? 'failed' : 'working', failed ? failText : (phase === 'independent_review' ? '独立审查中' : '独立测试中'), checkDetail || automatic?.message || '')
      : step('testing', '测试与审查', 'idle', '等待代码候选');

  const deliveryStep = completed
    ? step('delivery', '交付', 'done', '可下载源码', automatic?.releaseVerification?.status === 'checks_passed' ? 'ZIP 复验通过' : '')
    : stage === 'delivery'
      ? step('delivery', '交付', failed ? 'failed' : 'working', failed ? failText : 'ZIP 封存复验中', automatic?.message || '')
      : step('delivery', '交付', 'idle', '等待验收通过');

  return [
    sourceStep, specStep, specApprovalStep,
    planStep, planApprovalStep,
    verificationStep, codingStep, testingStep, deliveryStep,
  ];
}

function projectAgenticExecution(run = state.run, automatic = candidateStatus()) {
  if (!agenticRun(run) || !run) return null;
  const attempts = Array.isArray(automatic?.attempts) && automatic.attempts.length
    ? automatic.attempts
    : (Array.isArray(run.automaticDelivery?.attempts) ? run.automaticDelivery.attempts : []);
  const status = automatic?.status ?? run.automaticDelivery?.status ?? 'running';
  const stage = automatic?.stage ?? 'spec';
  const active = ['queued', 'running', 'stop_requested'].includes(status);
  const last = attempts.at(-1) ?? null;
  const makeChecks = attempt => {
    if (!attempt) return null;
    const httpCases = Array.isArray(attempt.http?.cases) && attempt.http.cases.length
      ? attempt.http.cases.map(c => ({ name: c.name || 'HTTP 用例', passed: c.passed !== false }))
      : [
        ...Array.from({ length: attempt.http?.passed ?? 0 }, (_, i) => ({ name: `HTTP 验收 #${i + 1}`, passed: true })),
        ...Array.from({ length: attempt.http?.failed ?? 0 }, (_, i) => ({ name: `HTTP 失败 #${i + 1}`, passed: false })),
      ];
    const browserCases = Array.isArray(attempt.browser?.cases) && attempt.browser.cases.length
      ? attempt.browser.cases.map(c => ({ name: c.name || 'Edge 用例', passed: c.passed !== false }))
      : [
        ...Array.from({ length: attempt.browser?.passed ?? 0 }, (_, i) => ({ name: `Edge 验收 #${i + 1}`, passed: true })),
        ...Array.from({ length: attempt.browser?.failed ?? 0 }, (_, i) => ({ name: `Edge 失败 #${i + 1}`, passed: false })),
      ];
    const selfChecks = attempt.selfCheck
      ? [{ name: `单测 ${attempt.selfCheck.testsPassed ?? 0} 通过 + 双视口冒烟`, passed: Boolean(attempt.selfCheck.ok) }]
      : [];
    const reviewStatus = attempt.review
      ? (attempt.review.verdict === 'pass' && (attempt.review.openBlockingIssues ?? 0) === 0 ? 'completed' : 'changes_requested')
      : null;
    const issues = (attempt.review?.issues ?? []).map(issue => ({
      ...issue,
      status: attempt.routing === 'accepted' && issue.severity !== 'advisory' ? 'resolved' : 'open',
      checkedCommit: attempt.candidateCommit ?? null,
    }));
    return { self: selfChecks, http: httpCases, browser: browserCases, review: reviewStatus, issues };
  };

  const planTasks = Array.isArray(run.tasks) ? run.tasks : [];
  const hasAcceptedAttempt = attempts.some(att => att.routing === 'accepted' && att.status === 'passed');
  const taskStatus = (status === 'completed' || hasAcceptedAttempt) ? 'completed'
    : ['failed', 'stopped', 'interrupted'].includes(status) ? 'failed'
      : ['coding', 'testing', 'delivery'].includes(stage) ? 'running' : 'pending';
  const taskStage = hasAcceptedAttempt ? 'completed' : stage === 'testing' ? 'validating' : stage === 'coding' ? 'generating' : 'pending';

  const projectedTasks = planTasks.map(task => {
    const history = attempts.map(att => ({
      attemptId: att.attemptId,
      candidateCommit: att.candidateCommit,
      status: att.routing === 'accepted' ? 'completed' : 'failed',
      checks: makeChecks(att),
    }));
    return {
      id: task.id,
      title: task.title,
      status: taskStatus,
      stage: taskStage,
      attemptId: last?.attemptId ?? (active && taskStatus === 'running' ? 'attempt-1' : null),
      candidateCommit: last?.candidateCommit ?? null,
      checks: makeChecks(last),
      history,
    };
  });

  const reviewHistory = planTasks.flatMap(task => attempts
    .filter(att => att.candidateCommit && att.review)
    .map((att, idx) => ({
      taskId: task.id,
      attemptId: att.attemptId,
      attempt: idx + 1,
      candidateCommit: att.candidateCommit,
      status: att.review.verdict === 'pass' && (att.review.openBlockingIssues ?? 0) === 0 ? 'completed' : 'changes_requested',
      summary: att.review.summary || '',
      issues: (att.review.issues ?? []).map(issue => ({
        ...issue,
        status: att.routing === 'accepted' && issue.severity !== 'advisory' ? 'resolved' : 'open',
        checkedCommit: att.candidateCommit,
      })),
    })));

  const execEvents = attempts.map((att, idx) => ({
    sequence: idx + 1,
    at: automatic?.updatedAt || run.updatedAt,
    status: att.routing === 'accepted' ? 'completed' : 'failed',
    type: att.routing === 'accepted' ? 'attempt_accepted' : 'automatic_rework',
    attemptId: att.attemptId,
    candidateCommit: att.candidateCommit,
    message: `第 ${idx + 1} 轮候选 ${String(att.candidateCommit || '').slice(0, 8)}：HTTP ${att.http?.passed ?? 0}/${(att.http?.passed ?? 0) + (att.http?.failed ?? 0)}，Edge ${att.browser?.passed ?? 0}/${(att.browser?.passed ?? 0) + (att.browser?.failed ?? 0)}，审查 ${att.review?.verdict === 'pass' ? '通过' : `阻塞 ${att.review?.openBlockingIssues ?? 0} 项`}`,
  }));

  return {
    id: `agentic-${run.id.slice(0, 8)}`,
    projectId: run.projectId ?? state.project?.id ?? '',
    runId: run.id,
    kind: 'agentic_workflow',
    executionMode: 'task_dag',
    current: true,
    active,
    status: status === 'completed' ? 'completed' : active ? 'running' : 'failed',
    binding: { planRevision: run.planRevision, specRevision: run.specRevision },
    tasks: projectedTasks,
    reviewHistory,
    events: execEvents,
    modelCalls: [],
  };
}
function workflowSteps() {
  if (agenticRun() && !state.selectionPending) return agenticDeliverySteps(candidateStatus());
  if (candidateRun() && !state.selectionPending) return candidateDeliverySteps({
    run: state.run, automatic: candidateStatus(), historical: historicalRun(),
  });
  return deliverySteps({ project: state.project, run: state.selectionPending ? null : state.run, historical: historicalRun(),
    verification: verificationPlans?.workflowProgress(), development: plannedPanel?.workflowProgress(), automatic: automaticStatus() });
}
function renderDeliveryProgress() {
  const steps = workflowSteps();
  const candidate = candidateRun() && !state.selectionPending;
  const applicable = steps.filter(step => step.state !== 'unavailable');
  const legacy = applicable.length !== steps.length;
  const automatic = automaticStatus();
  const upcoming = (!legacy && automatic && automatic.status !== 'completed' ? applicable.find(step => step.id === automatic.stage) : null)
    ?? applicable.find(step => step.state === 'failed') ?? applicable.find(step => step.state === 'working')
    ?? applicable.find(step => step.state !== 'done');
  const current = upcoming ?? applicable.at(-1);
  $('#studio-workflow-scope').hidden = !legacy;
  $('#delivery-current-title').textContent = current.title;
  if ($('#delivery-current-state').textContent !== current.text) $('#delivery-current-state').textContent = current.text;
  $('#delivery-current-state').dataset.state = current.state;
  $('#delivery-done-count').textContent = `${applicable.filter(step => step.state === 'done').length} / ${applicable.length} 完成`;
  if (automatic && expandedAutomaticRun !== state.run.id) { expandedAutomaticRun = state.run.id; $('#delivery-workflow').open = true; }
  showRunTimeline($('#delivery-steps'), steps, upcoming?.id, state.selectionPending, Boolean(state.project), candidate && candidateMode());
  renderExecutionFlow(steps);
  renderWorkspaceContext(steps);
  if (workspaceLayout.view() === 'trace') renderTrace();
}
function renderTrace() {
  const agenticExec = agenticRun() && !state.selectionPending ? projectAgenticExecution() : null;
  renderRunTrace($('#studio-trace-host'), {
    projectId: state.selectionPending ? '' : state.project?.id || '',
    run: state.selectionPending ? null : state.run,
    historical: historicalRun(),
    executions: agenticExec ? [agenticExec] : plannedPanel?.traceExecutions(),
    executionAvailable: Boolean(agenticExec || plannedPanel),
    stageTitle, formatTime,
  });
}
function nextExecutionStep(steps) {
  const [preparation, coding, testing, delivery] = steps.slice(-4);
  return delivery.state === 'done' ? delivery : preparation.state !== 'done' ? preparation
    : ['working', 'failed', 'waiting'].includes(testing.state) ? testing : coding;
}
function selectDeliverySurface(surface, focus = false) {
  if (customEngineRun() && surface !== 'overview') return;
  const tabs = $$('[data-delivery-surface]');
  if (!tabs.some(tab => tab.dataset.deliverySurface === surface)) return;
  for (const tab of tabs) {
    const selected = tab.dataset.deliverySurface === surface;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    if (selected && focus) tab.focus();
  }
  for (const pane of $$('[data-delivery-pane]')) pane.hidden = pane.dataset.deliveryPane !== surface;
  $('#verification-plans-section').open = surface === 'checklist';
  $('#execution-tools').open = surface === 'reference';
}

function currentDeliveryOverview(steps, next, hint) {
  const run = state.selectionPending ? null : state.run;
  const historical = historicalRun(run);
  const legacy = Boolean(run && run.workflowVersion !== 2);
  const specApproved = !legacy && steps.find(step => step.id === 'spec-approval').state === 'done';
  const planApproved = !legacy && steps.find(step => step.id === 'plan-approval').state === 'done';
  const execution = !historical && !legacy && run ? plannedPanel?.workflowProgress().execution : null;
  const writingIntegration = execution?.executionMode === 'task_dag' && execution.active && execution.workflow?.stage === 'coding';
  const fixedCommit = execution && !writingIntegration ? executionRoleProgress(execution).commit : null;
  const candidate = fixedCommit && fixedCommit === execution.candidateCommit ? execution : null;
  const stageAction = { verification: '核对验收清单', coding: '打开候选工作区', testing: '查看测试和审查', delivery: '打开预览和源码' };
  const summary = rows => Array.isArray(rows) && rows.length
    ? rows.filter(row => row.passed === true).length + ' / ' + rows.length + ' 项通过'
    : '暂无结果';
  const reviewRecord = candidate?.reviewHistory?.findLast(item => item.candidateCommit === fixedCommit);
  const review = reviewRecord?.status ?? candidate?.checks?.review;
  const openBlockers = (reviewRecord?.issues ?? candidate?.checks?.issues ?? [])
    .filter(issue => issue.severity === 'blocking' && issue.status !== 'resolved').length;
  const reviewSummary = openBlockers ? `${openBlockers} 项阻塞`
    : review === 'completed' ? '完成 · 无开放阻塞'
      : review === 'changes_requested' ? '要求修改'
        : review === 'not_started' ? '未开始'
          : review ? '查看审查记录' : '暂无结果';
  let title = next.text;
  let note = hint || ({
    verification: '先核对本次接口与浏览器验收清单。',
    coding: '查看当前候选、执行任务和实际运行状态。',
    testing: '以同一候选的独立测试和审查结果核对交付条件。',
    delivery: '当前已验收的候选可在交付记录中预览和下载。',
  })[next.id];
  let action = { label: stageAction[next.id], stage: next.id };
  if (legacy) {
    title = '旧版规划记录';
    note = '这次运行以规划文档导出为终点，可回查本次规格、开发计划和审阅记录。';
    action = { label: '查看规划过程', stage: 'planning' };
  } else if (!planApproved || historical) {
    title = historical ? '历史运行' : run?.status === 'awaiting_review' ? '请先确认开发计划' : '等待规格与计划';
    note = historical ? '此运行的需求版本已归档。可回查规划与证据；交付操作以当前需求版本为准。'
      : '确认规格与开发计划后，可为同一版本准备验收清单。';
    action = { label: historical ? '查看历史规划' : '打开规格与计划', stage: 'planning' };
  }
  const plannedProgress = !historical && !legacy && run ? plannedPanel?.workflowProgress() : null;
  const evaluation = evaluateDeliveryGates({
    legacy,
    historical,
    specApproved,
    planApproved,
    specRevision: run?.specRevision || '',
    planRevision: run?.planRevision || '',
    hasDefinition: Boolean(plannedProgress?.hasDefinition),
    candidateCommit: candidate?.candidateCommit || '',
    writingIntegration,
    httpChecks: candidate?.checks?.http,
    browserChecks: candidate?.checks?.browser,
    reviewStatus: review,
    openBlockers,
    accepted: Boolean(plannedProgress?.accepted),
  });
  const manifestUrl = plannedProgress?.accepted && candidate?.id && state.project?.id && run?.id
    ? `/api/projects/${encodeURIComponent(state.project.id)}/runs/${encodeURIComponent(run.id)}/development-executions/${encodeURIComponent(candidate.id)}/delivery-manifest`
    : null;
  return {
    projectName: state.project?.name || '当前项目',
    runId: run?.id || '',
    state: historical || legacy ? 'idle' : next.state, status: legacy ? '旧版规划' : historical ? '历史版本' : next.text, title, note, action,
    busy: state.busy || state.selectionPending,
    evaluation,
    manifestUrl,
    versions: [
      { kind: '需求快照', reference: run?.sourceRevision || '', status: run?.sourceRevision ? '已关联' : '尚未固定' },
      { kind: '设计规格', reference: run?.specRevision || '', status: legacy ? steps.find(step => step.id === 'spec').text : specApproved ? '已确认' : run?.specRevision ? '待确认' : '尚未生成' },
      { kind: '开发计划', reference: run?.planRevision || '', status: legacy ? steps.find(step => step.id === 'plan').text : planApproved ? '已确认' : run?.planRevision ? '待确认' : '尚未生成' },
      { kind: '源码候选', reference: candidate?.candidateCommit || '', status: legacy ? '不适用' : candidate?.candidateCommit ? '已记录提交' : '尚未固定' },
    ],
    evidence: [
      { label: 'HTTP 接口', value: legacy ? '不适用' : summary(candidate?.checks?.http) },
      { label: 'Edge 浏览器', value: legacy ? '不适用' : summary(candidate?.checks?.browser) },
      { label: '独立代码审查', value: legacy ? '不适用' : reviewSummary },
    ],
  };
}

function renderExecutionFlow(steps) {
  if (agenticRun() && !state.selectionPending) {
    const historical = historicalRun();
    const automatic = candidateStatus() || {};
    const current = steps.find(step => step.state === 'failed') ?? steps.find(step => step.state === 'working') ?? steps.at(-1);
    const downloadUrl = automaticDownloadUrl(automatic);
    const delivery = automatic.delivery;
    const lastAttempt = Array.isArray(automatic.attempts) ? automatic.attempts.at(-1) : null;
    const rv = automatic.releaseVerification;
    const usage = automatic.usage;
    const templateId = automatic.workflowTemplate || state.run.workflowTemplate || 'standard';
    const templateLabel = templateId === 'fast' ? '轻量快速工作流' : '完整 SE 工作流（含规格与 PM 任务编排）';
    const versions = [
      ['需求快照', state.run.sourceRevision],
      ['设计规格', automatic.specRevision ?? state.run.specRevision],
      ['任务编排', automatic.planRevision ?? state.run.planRevision],
      ['候选提交', delivery?.candidateCommit ?? lastAttempt?.candidateCommit],
      ['源码 ZIP', delivery?.sha256],
    ].filter(([, reference]) => reference).map(([kind, reference]) => ({ kind, reference, status: '已记录' }));
    const fmtCount = group => group && Number.isSafeInteger(group.passed) ? `${group.passed} / ${group.passed + (group.failed || 0)} 项通过` : '';
    const byRole = usage?.byRole ? Object.entries(usage.byRole).map(([role, info]) => `${role}:${info.calls ?? 0}`).join(' / ') : '';
    const evidence = [
      ['流程模板', templateLabel],
      ['PM 拆解任务', Array.isArray(state.run.tasks) && state.run.tasks.length ? `${state.run.tasks.length} 项任务（可在「任务图」查看编排 DAG）` : ''],
      ['HTTP 独立测试', fmtCount(rv?.http ?? lastAttempt?.http)],
      ['Edge 双视口测试', fmtCount(rv?.browserSuite ?? lastAttempt?.browser)],
      ['独立代码审查', lastAttempt?.review ? (lastAttempt.review.verdict === 'pass' ? `审查通过（建议 ${lastAttempt.review.advisoryCount ?? 0}）` : `阻塞 ${lastAttempt.review.openBlockingIssues ?? 0} 项`) : ''],
      ['干净目录 ZIP 复验', rv ? (rv.status === 'checks_passed' ? `通过（npm start HTTP ${rv.coldStart?.httpStatus ?? 'ok'}）` : rv.status) : ''],
      ['模型调用统计', usage?.calls ? `共 ${usage.calls} 次${byRole ? `（${byRole}）` : ''}，未知用量 ${usage.unknownUsageCalls ?? 0} 次` : ''],
    ].filter(([, value]) => value).map(([label, value]) => ({ label, value }));
    const canRetryArchive = !historical && automatic.canRetryArchiveVerification === true
      && (!state.health?.teamAccess?.enabled || state.actorRole === 'owner');
    showDeliveryOverview($('#delivery-overview-host'), {
      candidate: true,
      downloadUrl,
      title: current.title,
      state: current.state,
      status: historical ? '历史版本' : current.text,
      note: automatic.error || automatic.message || current.text,
      action: canRetryArchive ? { label: '重新复验 ZIP（不调模型）', stage: 'agentic-verify-archive' } : null,
      versions,
      evidence,
      busy: state.busy || state.selectionPending,
    });
    const deliveryTabs = $('#delivery-station-tabs');
    if (deliveryTabs) deliveryTabs.hidden = true;
    $('#execution-workspace-steps').hidden = false;
    $('.execution-workspace-flow').setAttribute('aria-label', '从验收准备到交付');
    showExecutionTimeline($('#execution-workspace-steps'), steps.slice(-4), current.id, state.selectionPending);
    $('#execution-next-hint').hidden = true;
    return;
  }
  const deliveryTabsRestore = $('#delivery-station-tabs');
  if (deliveryTabsRestore) deliveryTabsRestore.hidden = false;
  if (candidateRun() && !state.selectionPending) {
    const historical = historicalRun();
    const automatic = candidateStatus();
    const next = currentCandidateStep(steps, automatic);
    const downloadUrl = automaticDownloadUrl(automatic);
    const workflow = (automatic.protocol ?? state.run.automaticDelivery.protocol) === 'workflow';
    const observations = workflow ? candidateWorkflowEvidence(automatic) : null;
    const note = historical ? '此运行属于历史需求版本，可回查已保存的执行状态。'
      : automatic.status === 'completed' && !downloadUrl ? '源码暂不可下载。' : candidateDiagnostic(automatic) || automatic.message || next.detail || next.text;
    const sourceRevision = state.run.sourceRevision;
    const delivery = automatic.delivery;
    const versions = [
      ['需求快照', sourceRevision], ['设计与任务', workflow ? automatic.design?.revision : null],
      ['源码候选', delivery?.candidateCommit ?? observations?.latestCandidate], ['验收计划', delivery?.planHash], ['源码 ZIP', delivery?.sha256],
    ].filter(([, reference]) => reference).map(([kind, reference]) => ({ kind, reference, status: '已记录' }));
    const checks = automatic.checks;
    const checkCount = counts => Number.isSafeInteger(counts?.total) && counts.total > 0
      ? `${counts.passed} / ${counts.total} 项通过` : '';
    const evidence = [
      ['HTTP 接口', checkCount(checks?.http)], ['Edge 浏览器', checkCount(checks?.browser)],
      ['项目检查', checkCount(checks?.artifact)], ['独立代码审查', ({ passed: '审查通过', failed: '发现阻塞意见' })[checks?.review]],
      ['设计模型用量', workflow ? candidateUsage(automatic.usageByStage?.design) : ''],
      ['开发模型用量', candidateUsage(automatic.usageByStage?.development)],
      [workflow ? '测试模型用量' : '验收模型用量', candidateUsage(automatic.usageByStage?.verification)],
      ['审查模型用量', workflow ? candidateUsage(automatic.usageByStage?.review) : ''],
      ...(observations?.evidence ?? []),
    ].filter(([, value]) => value).map(([label, value]) => ({ label, value }));
    showDeliveryOverview($('#delivery-overview-host'), { candidate: true, downloadUrl, title: next.title,
      state: next.state, status: historical ? '历史版本' : next.text, note, action: null, versions, evidence,
      busy: state.busy || state.selectionPending });
    $('#execution-workspace-steps').hidden = false;
    $('.execution-workspace-flow').setAttribute('aria-label', '候选开发与交付');
    showExecutionTimeline($('#execution-workspace-steps'), steps, next.id, state.selectionPending);
    $('#execution-next-hint').hidden = true;
    return;
  }
  const next = nextExecutionStep(steps);
  $('.execution-workspace-flow').setAttribute('aria-label', '从验收清单到交付');
  const executionSteps = $('#execution-workspace-steps');
  const legacy = next.state === 'unavailable';
  executionSteps.hidden = legacy;
  showExecutionTimeline(executionSteps, steps.slice(-4), legacy ? '' : next.id, state.selectionPending);
  const failure = next.state === 'failed' && next.id !== 'verification' && plannedPanel?.workflowProgress().failureHelp;
  const hint = legacy ? '' : historicalRun() ? '所选规划属于历史需求版本。切换到当前规划可继续开发。'
    : next.id === 'delivery' ? '当前候选已通过独立验收。打开交付可查看预览与源码。'
      : next.state === 'failed' ? failure?.nextStep || next.detail || '打开当前步骤查看原因和可用操作。'
        : next.detail || '';
  showDeliveryOverview($('#delivery-overview-host'), currentDeliveryOverview(steps, next, hint));
  const hintLine = $('#execution-next-hint');
  if (hintLine.textContent !== hint) hintLine.textContent = hint;
  hintLine.hidden = !hint;
}
function automaticDownloadUrl(automatic) {
  if (state.selectionPending || historicalRun() || automatic?.status !== 'completed' || automatic.downloadAvailable !== true) return null;
  if (customEngineRun()) return `${basePath()}/automatic-delivery/download`;
  return automatic.executionId ? `${basePath()}/development-executions/${encodeURIComponent(automatic.executionId)}/download` : null;
}
function renderWorkspaceContext(steps = workflowSteps()) {
  const run = state.run, historical = historicalRun(), context = $('#workspace-context');
  const automatic = automaticStatus(), download = $('#automatic-download');
  const stop = $('#stop-automatic');
  const mayStop = !state.health?.teamAccess?.enabled || state.actorRole === 'owner';
  const stopping = automatic?.status === 'stop_requested';
  stop.hidden = !mayStop || (automatic?.canRequestStop !== true && !stopping);
  stop.disabled = state.busy || stopping || automatic?.canRequestStop !== true;
  stop.textContent = stopping ? '等待停止自动推进' : '停止自动推进';
  const downloadUrl = automaticDownloadUrl(automatic);
  const downloadReady = Boolean(downloadUrl);
  download.hidden = !downloadReady;
  if (downloadReady) download.href = downloadUrl;
  else download.removeAttribute('href');
  let title = '开始整理项目需求', note = '先选择规划模式，再开始编排。模型模式会按显示的预算产生用量。', action = '查看规划控制', kind = 'start';
  if (!$('#start-automatic').hidden && !$('#start-automatic').disabled) {
    title = '从这份需求开始开发'; note = '确认一次模型用量后，系统自动推进开发和独立验收。'; action = '查看启动选项';
  }
  if (historical) { title = '正在查看历史需求版本'; note = '历史内容只读。修改需求和再次规划会创建新的版本，原记录保留。'; action = '查看当前需求'; kind = 'source'; }
  else if (run?.planningIssue?.kind === 'specification_meeting') {
    title = '规格评审等待业务裁决'; note = run.planningIssue.message; action = '查看问题'; kind = 'review';
  }
  else if (['awaiting_spec', 'awaiting_review'].includes(run?.status) && run.planningIssue) {
    title = '规划还有信息需要确认'; note = '逐题填写，提交后模型会自动核对是否还需要补充。'; action = '查看问题'; kind = 'review';
  } else if (run?.status === 'awaiting_spec') {
    if (specClarificationPending(run)) {
      title = '下一步：补充需求信息';
      note = '回答当前问题并保存，再根据回答整理规格。已保存的回答会保留。';
    } else if (run.specReview?.required && !specificationMeetingBundle(run)) {
      title = '下一步：完成多 Agent 规格评审';
      note = '先完成专业提案、交叉质疑及阶段清单审阅，再联合确认本版规格。';
    } else {
      title = '下一步：核对并确认规格';
      note = specificationMeetingBundle(run) ? '核对同版设计规格、评审纪要和阶段清单后联合确认。'
        : '核对功能规则与验收，保存修订后再确认。';
    }
    action = '处理规格'; kind = 'review';
  } else if (run?.status === 'awaiting_review') {
    title = '下一步：核对开发计划'; note = '在「任务编排」核对模块和依赖。确认当前计划后即可导出规划文档。'; action = '核对计划'; kind = 'review';
  } else if (run?.status === 'failed') {
    const failed = run.stages?.find(stage => stage.status === 'failed');
    const failure = failed?.id === 'spec' ? run.specificationFailure : ['tasks', 'architecture'].includes(failed?.id) ? run.engineeringFailure : null;
    title = `${failed?.title || '本次规划'}未完成`;
    note = String(failure?.message || failed?.error || '查看失败原因，已有输入与历史会保留。').slice(0, 180);
    action = run.planningIssue ? '查看问题' : '查看失败与处理'; kind = 'failure';
  } else if (run?.status === 'succeeded') {
    title = '规划文档已生成'; note = run.workflowVersion === 2
      ? '可以查看任务与文档。真实代码执行和验收在独立工作区，规划完成不代表业务软件已验收。'
      : '旧版运行保留本次规格、任务和导出的规划文档。';
    action = '查看文档'; kind = 'artifacts';
    if (run.engineeringPlan && plannedPanel && executionContext().planningStatus === 'confirmed') {
      const next = nextExecutionStep(steps);
      kind = `delivery:${next.id}`;
      ({ title, note, action } = ({
        verification: { title: '准备验收清单', note: '确认这次开发要通过哪些接口和浏览器检查，再开始编写代码。', action: '打开验收清单' },
        coding: { title: '编写代码', note: next.detail || next.text, action: '查看开发' },
        testing: { title: '测试与审查', note: next.detail || next.text, action: '查看检查结果' },
        delivery: { title: '当前版本已通过验收', note: '可以查看软件预览和源码交付。', action: '查看交付' },
      })[next.id]);
      const failure = plannedPanel.workflowProgress();
      if (next.state === 'failed' && failure.failureHelp) {
        title = failure.failureHelp.title;
        note = `${failure.failureHelp.detail} ${failure.failureHelp.nextStep}`;
        if (failure.canReviseChecklist) { kind = 'reviseChecklist'; action = '准备清单修订'; }
      }
      $('#run-status').textContent = '规划已确认';
      $('#run-progress').textContent = `${steps.filter(step => step.state === 'done').length} / ${steps.length} 个步骤已完成`;
    }
  } else if (run?.status === 'running') {
    const active = run.stages?.filter(stage => stage.status === 'running').map(stage => stage.title).join('、');
    title = active ? `正在${active}` : '规划正在推进'; note = '可以切换工作区查看内容。进度与失败原因由后端实际结果更新。'; action = '查看规划过程'; kind = 'process';
  } else if (run?.status === 'paused') {
    title = '规划已暂停'; note = '查看已完成阶段和暂停状态，确认后可继续推进。'; action = '查看暂停状态'; kind = 'process';
  }
  let visualStatus = run?.status || 'idle';
  if (automatic) {
    const current = steps.find(step => step.id === automatic.stage) || steps[0];
    const presentation = {
      queued: [state.automatic?.runId === run.id ? '自动交付已启动' : '正在核对自动交付进度', '自动交付', 'running', '查看执行进度'],
      running: [current.text, '自动推进中', 'running', '查看执行进度'],
      needs_clarification: ['等待补充需求', '需要回答', 'awaiting_spec', '查看问题'],
      failed: ['自动交付未通过', '未通过', 'failed', '查看失败阶段'],
      interrupted: ['自动交付已中断', '已中断', 'failed', '查看中断阶段'],
      reconciliation_required: ['自动交付状态待核对', '待核对', 'paused', '查看当前阶段'],
      stop_requested: ['正在等待安全停止', '停止已请求', 'paused', '查看当前阶段'],
      stopped: ['已停止自动推进', '已停止', 'paused', '查看已保存结果'],
      completed: [downloadReady ? '已通过验收，可下载源码' : '自动验收已通过', '已验收', 'succeeded', '查看交付'],
    }[automatic.status];
    if (presentation) {
      const [caption, label, status, nextAction] = presentation;
      title = caption; action = nextAction; visualStatus = status;
      const preparation = current.id === 'verification' && ['failed', 'interrupted'].includes(automatic.status) ? verificationPlans?.workflowProgress() : null;
      const usePanelDetail = preparation?.state === 'failed' && (preparation.hasDiagnostic || !automatic.message || automatic.message === '验收清单未通过校验。');
      note = automatic.status === 'completed' && !downloadReady ? (candidateRun() ? '源码暂不可下载。' : '源码暂不可下载。打开交付核对当前版本和预览状态。')
        : usePanelDetail ? preparation.detail : candidateDiagnostic(automatic) || automatic.message || current.detail || current.text;
      kind = automatic.status === 'needs_clarification' ? 'clarify' : `delivery:${current.id}`;
      const retry = verificationRetryContext();
      if (retry) { action = verificationRetryLabels[retry.mode]; kind = 'retry-verification'; }
      if (stageChecklistRetryContext()) { action = '复验阶段清单'; kind = 'retry-stage-checklist'; }
      if (developmentRetryContext()) { action = developmentRetryLabel; kind = 'retry-development'; }
      if (workflowRecoveryContext()) { action = '从失败点重跑'; kind = 'retry-workflow'; }
      if (automatic.archiveStatus === 'failed') {
        title = '源码封包未通过';
        note = automatic.message;
      }
      $('#run-status').textContent = label;
      $('#run-status').className = `status-tag status-${status}`;
      $('#run-progress').textContent = `${steps.filter(step => step.state === 'done').length} / ${steps.length} 个步骤已完成`;
    }
  }
  context.dataset.status = visualStatus;
  if ($('#workspace-context-title').textContent !== title) $('#workspace-context-title').textContent = title;
  if ($('#workspace-context-note').textContent !== note) $('#workspace-context-note').textContent = note;
  const button = $('[data-workspace-next]'); button.textContent = action; button.dataset.nextKind = kind;
  button.className = `button ${downloadReady ? 'button-outline' : 'button-primary'}`;
  button.disabled = !state.project || state.busy || state.selectionPending;
}
function focusWorkspaceTarget(target, block = 'nearest') {
  if (!target || !target.getClientRects().length) return;
  if (!target.matches('button, summary, input, select, textarea, a[href]')) target.setAttribute('tabindex', '-1');
  target.scrollIntoView({ block });
  target.focus({ preventScroll: true });
}
function focusPlanningReview(focusSpecification = false, focusCanvas = false) {
  const meeting = $('#specification-meeting-module');
  if (focusSpecification && !specClarificationPending() && !meeting.hidden) {
    meeting.open = true;
    const heading = focusCanvas ? specificationMeeting.canvasHeading() : null;
    focusWorkspaceTarget(heading || $('.sm-header h3', meeting), heading ? 'center' : 'nearest');
    return;
  }
  focusWorkspaceTarget($('#review-heading') || $('#stage-inspector'));
}
function focusSpecificationConfirmation() {
  const button = $('#approve-button');
  focusWorkspaceTarget(button && !button.disabled ? button : $('#review-draft-status') || $('#review-heading'));
}
function openDeliveryStage(stage) {
  if (state.selectionPending) return;
  if (!state.project) {
    if (stage === 'source') openProjectDialog();
    return;
  }
  const run = state.run;
  if (stage === 'source') {
    if (historicalRun()) $('#source-button').click();
    else workspaceLayout.show('source', { focus: true });
    return;
  }
  if (agenticRun()) {
    if (stage === 'spec' || stage === 'spec-approval') {
      if (run?.artifacts?.some(item => item.name === 'spec.md')) { showArtifact('spec.md'); focusWorkspaceTarget($('#records-body')); }
      else { workspaceLayout.show('plan'); }
      return;
    }
    if (stage === 'plan' || stage === 'plan-approval' || stage === 'planning') {
      if (run?.tasks?.length) { workspaceLayout.show('tasks'); focusWorkspaceTarget($('#records-body')); }
      else { workspaceLayout.show('plan'); }
      return;
    }
    workspaceLayout.show('execution');
    focusWorkspaceTarget($('#delivery-now-title'));
    return;
  }
  if (customEngineRun()) {
    workspaceLayout.show('execution');
    focusWorkspaceTarget($('#delivery-now-title'));
    return;
  }
  if (stage === 'spec') {
    if (stageOf('spec')?.status === 'succeeded' && !specClarificationPending(run) && !$('#specification-meeting-module').hidden) {
      workspaceLayout.show('plan');
      focusPlanningReview(true, true);
    } else locateWorkspaceProblem({ source: 'planning', stageId: 'spec', target: '#stage-inspector' });
    return;
  }
  if (stage === 'plan' && run?.tasks?.length) { simulatedTasks.showPlan(); workspaceLayout.show('tasks'); focusWorkspaceTarget($('#records-body')); return; }
  if (stage === 'plan') { locateWorkspaceProblem({ source: 'planning', stageId: run?.stages?.find(item => ['architecture', 'tasks', 'review'].includes(item.id) && item.status === 'failed')?.id || 'tasks', target: '#stage-inspector' }); return; }
  if (stage === 'plan-approval' && run && run.workflowVersion !== 2 && run.status !== 'awaiting_review') {
    const exported = run.stages?.find(item => item.id === 'export');
    if (exported?.status === 'succeeded' && run.artifacts?.some(item => item.name === 'handoff.md')) {
      showArtifact('handoff.md');
      focusWorkspaceTarget($('#records-body'));
      return;
    }
    const stageId = (exported && exported.status !== 'pending') || run.approvedAt ? 'export' : 'review';
    locateWorkspaceProblem({ source: 'planning', stageId, target: '#stage-inspector' });
    return;
  }
  if (stage === 'spec-approval' || stage === 'plan-approval') {
    workspaceLayout.show('plan');
    if (stage === 'spec-approval' && specClarificationPending() && planningIssue.open()) { renderControls(); return; }
    if (stage === 'spec-approval' && run?.automaticDelivery && automaticOwnsRun() && !$('#specification-meeting-module').hidden) { focusPlanningReview(true); return; }
    if (stage === 'spec-approval' && !historicalRun(run) && specificationMeetingBundle(run)) { focusSpecificationConfirmation(); return; }
    if (stage === 'spec-approval' && ($('#specification-meeting-module').hidden || !run?.specReview?.currentRoundId) && run?.approvals?.spec?.revision && run.status !== 'awaiting_spec') { showArtifact('spec.md'); focusWorkspaceTarget($('#records-body')); return; }
    if (stage === 'plan-approval') planningReview.selectMode('plan');
    focusPlanningReview(stage === 'spec-approval');
    return;
  }
  workspaceLayout.show('execution');
  selectDeliverySurface(stage === 'verification' ? 'checklist' : 'candidates');
  const verification = $('#verification-plans-section');
  if (stage === 'verification') {
    const automatic = automaticStatus();
    const summary = !verification.hidden ? $('summary', verification) : $('#verification-plans-unavailable');
    focusWorkspaceTarget(summary);
    if (automatic?.stage === 'verification' && ['failed', 'interrupted'].includes(automatic.status) && automatic.proposalId) {
      void verificationPlans?.selectProposal(automatic.proposalId).then(selected => {
        if (selected && run?.id === state.run?.id && document.activeElement === summary) verificationPlans?.focusFailure();
      });
    }
  }
  else focusWorkspaceTarget(plannedPanel?.focusStage(stage) || $('#planned-execution-unavailable'));
}
function locateWorkspaceProblem({ source = 'planning', stageId, target } = {}) {
  const views = { source: 'source', execution: 'execution', planned: 'execution', release: 'execution', verification: 'execution', simulation: 'tasks', tasks: 'tasks' };
  workspaceLayout.show(views[source] || 'plan');
  if (stageId) { state.stageId = stageId; renderWorkflow(); renderInspector(); }
  if (source === 'planning') $('#workflow-details').open = true;
  if (['planning', 'review'].includes(source) && (!stageId || stageId === state.run?.planningIssue?.stageId) && planningIssue.open()) {
    $('#spec-repair-host').hidden = true;
    if (issueCoversSpecQuestions()) $('#review-banner').hidden = true;
    return;
  }
  if (source === 'simulation') $('#simulation-tools').open = true;
  if (source === 'verification') selectDeliverySurface('checklist');
  if (source === 'execution') selectDeliverySurface('reference');
  if (source === 'planned') selectDeliverySurface('candidates');
  if (source === 'release') selectDeliverySurface('releases');
  let element = typeof target === 'string' ? $(target) : target;
  if (!element?.isConnected) {
    const local = source === 'source' ? $('#source-changes-host') : source === 'execution' ? $('#execution-panel-host') : source === 'planned' ? $('#planned-execution-host') : source === 'release' ? $('#project-evolution-host') : source === 'verification' ? $('#verification-plans-host') : source === 'simulation' ? $('#simulation-panel-host') : stageId === 'spec' && !$('#spec-repair-host').hidden ? $('#spec-repair-host') : $('#stage-inspector');
    element = [...local.querySelectorAll('[role="alert"]')].find(item => item.getClientRects().length) || local;
  }
  element.setAttribute('tabindex', '-1'); element.scrollIntoView({ block: 'nearest' }); element.focus({ preventScroll: true });
}
function handleWorkspaceNext() {
  const kind = $('[data-workspace-next]').dataset.nextKind;
  if (kind === 'retry-workflow') {
    const retry = workflowRecoveryContext();
    if (retry?.requiresModelApproval) showAutomaticConsent(retry);
    else if (retry) void retryAutomaticStage(retry);
    return;
  }
  if (['retry-verification', 'retry-stage-checklist', 'retry-development'].includes(kind)) {
    const retry = kind === 'retry-stage-checklist' ? stageChecklistRetryContext()
      : kind === 'retry-development' ? developmentRetryContext() : verificationRetryContext();
    if (retry) showAutomaticConsent(retry);
    return;
  }
  if (kind === 'clarify') {
    locateWorkspaceProblem({ source: 'planning', stageId: state.run?.planningIssue?.stageId ?? 'spec',
      target: $('#spec-repair-host').hidden ? '#review-heading' : '#spec-repair-host' });
    return;
  }
  if (kind === 'reviseChecklist') { void plannedPanel?.reviseCurrentChecklist(); return; }
  if (kind?.startsWith('delivery:')) { openDeliveryStage(kind.slice('delivery:'.length)); return; }
  if (kind === 'source') { workspaceLayout.show('source'); return; }
  if (kind === 'artifacts') { showArtifact('task.md'); return; }
  if (kind === 'failure') { locateWorkspaceProblem({ source: 'planning', stageId: state.run?.stages?.find(stage => stage.status === 'failed')?.id }); return; }
  if (kind === 'start') {
    focusWorkspaceTarget($('#start-automatic').hidden || $('#start-automatic').disabled ? $('#start-run') : $('#start-automatic'));
    return;
  }
  workspaceLayout.show('plan');
  if (kind === 'review' && state.run?.planningIssue) { locateWorkspaceProblem({ source: 'planning', stageId: state.run.planningIssue.stageId }); return; }
  if (kind === 'process') { $('#workflow-details').open = true; $('#stage-inspector').setAttribute('tabindex', '-1'); $('#stage-inspector').focus({ preventScroll: true }); }
  else if (kind === 'review') focusPlanningReview(state.run?.status === 'awaiting_spec');
}
async function prepareChecklistRevision(executionId) {
  if (!state.run || historicalRun() || state.busy || state.selectionPending || !/^[A-Za-z0-9_-]{1,128}$/u.test(executionId)) return;
  const { projectId, runId, specRevision, planRevision } = executionContext();
  const url = `${basePath()}/development-executions/${encodeURIComponent(executionId)}/revise-checklist`;
  setBusy(true); clearError(); clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  try {
    const { run } = await plannedApi(url, { method: 'POST', body: '{}' });
    if (epoch !== state.epoch || state.project?.id !== projectId || state.run?.id !== runId) return;
    if (run?.id !== runId || run.specRevision !== specRevision || !run.planRevision || run.planRevision === planRevision) {
      throw new Error('修订结果还没有确认，刷新后可查看当前方案。');
    }
    updateRun(run); renderHeader(); workspaceLayout.show('plan'); focusWorkspaceTarget($('#review-heading'));
    toast('已保存方案修订。确认方案后，在「验收准备」核对清单。');
  } catch (error) { if (epoch === state.epoch) showError(error, 'planned'); }
  finally { if (epoch === state.epoch) { setBusy(false); schedulePoll(); } }
}
const planningReview = createPlanningReview({
  container: $('#review-banner'), getState: () => ({ ...state, run: historicalRun() ? { ...state.run, sourceSuperseded: true } : state.run,
    busy: state.busy || state.selectionPending || automaticOwnsRun() && !automaticClarifying(),
    taskEditorOpen: $('#task-edit-dialog').open }), submit: reviewAction,
  refresh: async () => {
    const id = state.run?.id; const epoch = state.epoch;
    const { run } = await api(basePath());
    if (id === state.run?.id && epoch === state.epoch) { updateRun(run); schedulePoll(); }
  },
  showArtifact,
  addFeature: openFeatureEditor,
  inspectIssue: () => locateWorkspaceProblem({ source: 'review' }),
  onPlanDraft: () => { if (state.tab === 'tasks') renderRecords(); },
  onPlanRevised: () => { workspaceLayout.closeEditor({ restoreFocus: false }); workspaceLayout.show('plan'); },
  toast,
});
function openSourceEditor() {
  const section = $('#source-changes-section');
  if (!section || section.hidden) { toast('当前项目没有可提交的原始需求修改入口。'); return; }
  workspaceLayout.show('source');
  sourceChanges.closeFeature({ focus: false });
  $('.source-changes textarea.sc-source')?.scrollIntoView({ block: 'center' });
}
async function openFeatureEditor() {
  if (!state.project || state.selectionPending) return;
  workspaceLayout.show('source');
  await sourceChanges.openFeature();
  $('.source-changes .sc-feature')?.scrollIntoView({ block: 'start' });
}
const specRepair = createSpecRepair({
  container: $('#spec-repair-host'), getState: () => ({ run: historicalRun() ? { ...state.run, sourceSuperseded: true } : state.run,
    busy: state.busy || state.selectionPending || automaticOwnsRun() && !automaticClarifying() }),
  submit: reviewAction, refresh: async () => {
    const id = state.run?.id, epoch = state.epoch;
    const { run } = await api(basePath());
    if (id === state.run?.id && epoch === state.epoch) { updateRun(run); schedulePoll(); }
  }, toast, openSourceEditor,
});
const planningIssue = createPlanningIssue({
  container: $('#planning-issue-host'),
  getState: () => ({ run: historicalRun() ? null : state.run, busy: state.busy || state.selectionPending,
    canEdit: (!state.health?.teamAccess?.enabled || state.actorRole === 'owner') && (!automaticOwnsRun() || automaticClarifying()),
    allowModelExplanation: !state.run?.automaticDelivery }),
  submit: reviewAction,
});

const specificationMeeting = createSpecificationMeeting({ container: $('#specification-meeting-host'),
  getState: () => ({ run: historicalRun() ? { ...state.run, sourceSuperseded: true } : state.run,
    busy: state.busy || state.selectionPending, canEdit: !state.health?.teamAccess?.enabled || state.actorRole === 'owner',
    clarifying: specClarificationPending(), modelReview: state.health?.specificationMeeting?.modelReview }),
  submit: reviewAction, inspectIssue: () => { workspaceLayout.show('plan'); planningIssue.open(); },
  reviseClause: id => {
    workspaceLayout.show('plan');
    if (!planningReview.openRequirement(id)) focusWorkspaceTarget($('#review-heading'));
  }, openConfirmation: focusSpecificationConfirmation, openPlan: () => {
    if (state.run?.status === 'awaiting_review') openDeliveryStage('plan-approval');
    else { showArtifact('task.md'); focusWorkspaceTarget($('#records-body')); }
  }, showArtifact });

let meetingDisclosureContext = '';
function syncSpecificationMeetingModule(run, historical) {
  const module = $('#specification-meeting-module');
  module.hidden = $('#specification-meeting-host').hidden;
  const live = !historical && run?.status === 'awaiting_spec' && !specClarificationPending(run);
  const context = `${run?.id ?? ''}/${module.hidden}`;
  if (context !== meetingDisclosureContext) {
    meetingDisclosureContext = context;
    module.open = !module.hidden && Boolean(live || run?.specReview?.currentRoundId);
  }
  const summary = $('[data-meeting-summary]', module);
  const label = specificationMeetingStatus(run, historical) || (live ? '待启用' : '无评审记录');
  if (summary.textContent !== label) summary.textContent = label;
}

function renderProjects() {
  $('#project-count').textContent = state.projects.length;
  showProjects($('#project-list'), state.projects.map(project => {
    const status = project.lastRunStatus || '';
    return { id: project.id, name: project.name, status, label: STATUS[status] || status || '尚未编排', runCount: project.runCount || 0 };
  }), state.project?.id);
}
function renderHeader() {
  $('#project-title').textContent = state.project?.name || '工作流总览';
  $('#breadcrumb-project').textContent = state.project?.name || '新项目';
  const source = selectedSource();
  $('#project-description').textContent = source
    ? (source.filename || '需求文档') + '　' + (source.content?.length?.toLocaleString('zh-CN') || 0) + ' 字'
    : '尚未选择项目';
  $('#source-button').disabled = !state.project;
  const factoryLink = $('#factory-workbench-link');
  const mcpLink = $('#workspace-mcp-settings');
  mcpLink.hidden = state.health?.factoryWorkbench?.available !== true;
  factoryLink.hidden = !state.project || mcpLink.hidden || (candidateMode() && candidateRun());
  const query = new URLSearchParams();
  if (state.project) {
    query.set('project', state.project.id);
    if (state.run) query.set('run', state.run.id);
  }
  const contextQuery = query.size ? `?${query}` : '';
  $('#workspace-agent-settings').href = '/agent-settings.html' + contextQuery;
  $('#workspace-api-settings').href = '/api-settings.html' + contextQuery;
  if (state.project) {
    if (!candidateMode() && candidateRun()) {
      const planningRun = sortedRuns().find(run => !candidateRun(run));
      if (planningRun) query.set('run', planningRun.id);
      else query.delete('run');
    }
    factoryLink.href = '/factory.html?' + query;
  }
  query.set('view', 'mcp');
  mcpLink.href = '/factory.html?' + query;
  $('#onboarding').hidden = !!state.project;
  const runs = sortedRuns();
  const select = $('#run-select');
  select.innerHTML = runs.length ? runs.map((run, i) => `<option value="${escape(run.id)}" ${run.id === state.run?.id ? 'selected' : ''}>运行 ${String(runs.length - i).padStart(2, '0')}　${escape(formatTime(run.createdAt, true))}　${escape(runStatusLabel(run))}${run.workflowVersion === 2 || customEngineRun(run) ? '' : '（旧版记录）'}</option>`).join('') : '<option>尚无运行记录</option>';
  select.disabled = !runs.length || state.busy || state.selectionPending;
  $('#run-history').hidden = !runs.length;
  showRunHistory($('#run-history-list'), runs.map((run, index) => ({
    id: run.id, status: runStatusLabel(run) + (historicalRun(run) ? ' / 历史需求' : ''),
    time: formatTime(run.createdAt, true), dateTime: run.createdAt, order: runs.length - index,
    revision: run.planRevision ? '计划 ' + run.planRevision.slice(0, 8) : '',
  })), state.run?.id);
}
function renderControls() {
  const run = state.run;
  const modelNotice = $('#planning-model-notice'), modelBudget = state.health?.modelPlanning;
  modelNotice.hidden = run?.mode !== 'model' && $('#mode-select').value !== 'model';
  const unlimitedEngineering = modelBudget?.engineeringCallLimit === false && modelBudget.engineeringMaxCalls === null;
  const unlimitedSpecification = modelBudget?.specificationCallLimit === false && modelBudget.specificationMaxCalls === null;
  const knownBudget = (unlimitedEngineering || modelBudget?.engineeringCallLimit === true && Number.isSafeInteger(modelBudget.engineeringMaxCalls) && modelBudget.engineeringMaxCalls > 0 && modelBudget.engineeringMaxCalls <= 20)
    && Number.isSafeInteger(modelBudget?.engineeringTimeoutMs) && modelBudget.engineeringTimeoutMs > 0
    && Number.isSafeInteger(modelBudget?.engineeringTotalTimeoutMs) && modelBudget.engineeringTotalTimeoutMs > 0;
  const knownSpecBudget = (unlimitedSpecification || Number.isSafeInteger(modelBudget?.specificationMaxCalls) && modelBudget.specificationMaxCalls > 0 && modelBudget.specificationMaxCalls <= 20)
    && Number.isSafeInteger(modelBudget?.specificationTimeoutMs) && modelBudget.specificationTimeoutMs > 0;
  const specLimitText = !knownSpecBudget ? '规格调用次数未知' : unlimitedSpecification ? '规格调用次数不限' : `规格最多调用 ${modelBudget.specificationMaxCalls} 次`;
  const engineeringLimitText = !knownBudget ? '工程调用次数未知' : unlimitedEngineering ? '工程调用次数不限' : `工程最多调用 ${modelBudget.engineeringMaxCalls} 次`;
  modelNotice.textContent = `整理规格以及确认规格后的工程设计会产生模型用量。${specLimitText}。${engineeringLimitText}。`;
  if (knownSpecBudget) modelNotice.textContent += `单次整理规格最多 ${modelBudget.specificationTimeoutMs / 1000} 秒。`;
  if (knownBudget) modelNotice.textContent += `单次工程设计最多 ${modelBudget.engineeringTimeoutMs / 1000} 秒，${unlimitedEngineering ? '每轮自动修正' : '总时长'}最多 ${Math.round(modelBudget.engineeringTotalTimeoutMs / 60000)} 分钟。`;
  const specification = run?.specificationHistory?.at(-1);
  const frozenSpecification = run?.specificationBudget;
  if (run?.mode === 'model' && knownSpecBudget && !unlimitedSpecification && Number.isSafeInteger(frozenSpecification?.maxCalls) && frozenSpecification.maxCalls > 0
    && Number.isSafeInteger(frozenSpecification.timeoutMs) && frozenSpecification.timeoutMs > 0) modelNotice.textContent += ` 当前运行规格整理上限：${Math.min(modelBudget.specificationMaxCalls, frozenSpecification.maxCalls)} 次、每次 ${Math.min(modelBudget.specificationTimeoutMs, frozenSpecification.timeoutMs) / 1000} 秒；已尝试 ${Number.isSafeInteger(run.specificationCalls) ? run.specificationCalls : '未知'} 次。`;
  if (specification) modelNotice.textContent += ` 最近规格模型调用：${({ running: '处理中', succeeded: '规格已整理', failed: '失败', interrupted: '已中断' })[specification.status] || '状态未知'}；输入 ${Number.isSafeInteger(specification.usage?.inputTokens) ? specification.usage.inputTokens : '未知'}、输出 ${Number.isSafeInteger(specification.usage?.outputTokens) ? specification.usage.outputTokens : '未知'} token。`;
  else if (run?.mode === 'model' && run.stages?.some(stage => stage.id === 'spec' && stage.attempt > 0)) modelNotice.textContent += ' 这次规格整理没有可核对的用量记录，用量为未知。';
  if (run?.specificationRevalidations?.at(-1)?.attemptId === specification?.id) modelNotice.textContent += ' 此响应已免费重新校验并恢复为待确认规格；原失败用量记录保留，恢复未新增模型调用。';
  const design = run?.engineeringHistory?.at(-1);
  const frozenEngineering = run?.engineeringBudget;
  if (run?.mode === 'model' && knownBudget && !unlimitedEngineering && Number.isSafeInteger(frozenEngineering?.maxCalls)) modelNotice.textContent += ` 当前运行工程上限：${Math.min(modelBudget.engineeringMaxCalls, frozenEngineering.maxCalls)} 次；已预留 ${Number.isSafeInteger(run.engineeringCalls) ? run.engineeringCalls : '未知'} 次，修订和重启不重置。`;
  const explanation = run?.planningIssueHistory?.at(-1);
  if (explanation) modelNotice.textContent += ` 最近问题说明：输入 ${explanation.usage?.inputTokens ?? '未知'}、输出 ${explanation.usage?.outputTokens ?? '未知'} token。`;
  const planningPending = [...(state.project?.runs ?? []), ...(run ? [run] : [])].some(item => [...(item.specificationHistory ?? []), ...(item.engineeringHistory ?? []), ...(item.planningIssueHistory ?? [])].some(attempt => attempt.coordinationRequired && !attempt.coordination?.resolved));
  if (planningPending) modelNotice.textContent += ' 前次规划请求或私有回执仍待核对，不能重复发起模型、发布新输入或删除项目；本地结束不表示远端已停。';
  if (design) modelNotice.textContent += ` 最近设计：${({ running: '处理中', succeeded: '草案已生成', failed: '失败', interrupted: '已中断' })[design.status] || '状态未知'}；输入 ${Number.isSafeInteger(design.usage?.inputTokens) ? design.usage.inputTokens : '未知'}、输出 ${Number.isSafeInteger(design.usage?.outputTokens) ? design.usage.outputTokens : '未知'} token。`;
  $('.workspace-budget').hidden = modelNotice.hidden;
  const charge = $('#planning-charge-notice');
  charge.hidden = false;
  charge.textContent = $('#mode-select').value === 'model'
    ? `模型模式会产生用量。${specLimitText}。${engineeringLimitText}。多 Agent 模型评审另行授权。`
    : '本地规则整理规格草案，随后进入多 Agent 规格评审。模型评审需另行授权。';
  const automatic = automaticStatus(), automaticActive = automaticOwnsRun();
  const candidate = candidateRun(run);
  if (candidate) {
    const usage = automatic?.usageByStage ?? run.automaticDelivery.usageByStage;
    const stageUsage = workflowRun(run) ? [['设计', usage?.design], ['开发', usage?.development],
      ['测试', usage?.verification], ['审查', usage?.review]] : [['开发', usage?.development], ['验收', usage?.verification]];
    const summary = stageUsage
      .filter(([, stage]) => stage).map(([label, stage]) => `${label}：${candidateUsage(stage)}`).join('。');
    modelNotice.textContent = summary;
    modelNotice.hidden = !summary;
    $('.workspace-budget').hidden = !summary;
    charge.hidden = automaticActive;
  }
  const historical = historicalRun(run), active = planningStartBlocked(run);
  const changing = state.busy || state.selectionPending;
  const autoConfig = state.health?.automaticDelivery, autoStart = $('#start-automatic');
  const mayOwn = !state.health?.teamAccess?.enabled || state.actorRole === 'owner';
  const candidateDefault = candidateMode();
  const budgetFields = candidateDefault ? ['maxCalls', 'timeoutMs'] : [
    'specificationMaxCalls', 'specificationReviewMaxCalls', 'specificationRepairMaxAttempts', 'engineeringMaxCalls',
  ];
  const knownAutoBudget = budgetFields.every(key => Number.isSafeInteger(autoConfig?.[key]) && autoConfig[key] > 0);
  const legacyAutoReady = autoConfig?.ready === true && (candidateDefault ? autoConfig.available !== false : autoConfig.available === true) && knownAutoBudget;
  const agenticReady = state.health?.agenticDelivery?.ready === true;
  autoStart.hidden = (!autoConfig && !agenticReady) || !mayOwn;
  const autoReady = legacyAutoReady || agenticReady;
  autoStart.disabled = !state.project || changing || planningStartBlocked(run, true) || planningPending || !autoReady;
  const autoUnavailable = $('#automatic-unavailable');
  autoUnavailable.hidden = autoStart.hidden || autoReady;
  autoUnavailable.textContent = autoConfig?.reason || (autoConfig?.ready === true && !knownAutoBudget
    ? '当前服务未提供自动交付的用量上限。请更新本地服务后启动。'
    : '自动交付暂不可用。请核对 Agent 角色的模型服务配置。');
  $$('[data-delete-project]').forEach(button => { button.disabled = changing || planningPending && button.dataset.deleteProject === state.project?.id; });
  $('#start-run').disabled = !state.project || changing || active || planningPending || ($('#mode-select').value === 'model' && (!knownSpecBudget || !knownBudget));
  $('#start-run span').textContent = run ? '再次编排' : '开始编排';
  $('#mode-select').disabled = changing || active;
  $('#failure-select').disabled = changing || active;
  $('#pause-button').hidden = historical || automaticActive || !['running', 'paused'].includes(run?.status);
  $('#pause-button').textContent = run?.status === 'paused' ? '恢复执行' : '暂停';
  $('#pause-button').disabled = changing;
  $('#refresh-button').disabled = state.busy;
  $('#run-select').disabled = !state.project?.runs?.length || state.busy || state.selectionPending;
  $('#download-bundle').hidden = candidate || run?.status !== 'succeeded';
  if (!$('#download-bundle').hidden) $('#download-bundle').href = `${basePath()}/download`;
  else $('#download-bundle').removeAttribute('href');
  const status = run?.status || 'idle';
  $('#run-status').textContent = `${runStatusLabel(run)}${historical ? ' / 历史输入，只读' : run && !candidate && run.workflowVersion !== 2 ? ' / 旧版记录' : ''}`;
  $('#run-status').className = `status-tag status-${status}`;
  const clarificationPending = specClarificationPending(run);
  const meetingPending = !historical && run?.status === 'awaiting_spec' && run.specReview?.required && !specificationMeetingBundle(run);
  const count = run?.stages?.filter((stage) => stage.status === 'succeeded' && !((clarificationPending || meetingPending) && stage.id === 'spec')).length || 0;
  $('#run-progress').textContent = candidate ? '' : run ? `${count} / ${run.stages?.length ?? 0} 个规划阶段已完成${clarificationPending ? '，整理设计规格等待补充' : run.status === 'paused' ? '，当前任务完成后暂停' : ''}` : '导入需求后开始';
  $('#workflow-subtitle').textContent = run ? `${run.automaticDelivery ? '自动交付' : run.mode === 'model' ? '模型规划' : '本地规则规划'}　运行 ${run.id.slice(-8)}${run.automaticDelivery ? '' : run.workflowVersion === 2 ? '　两次人工确认' : '　旧版流程'}` : '六个阶段，保留每版依据';
  $('#workflow-confirmation-legend').textContent = candidate ? '' : run?.automaticDelivery ? '自动校验规格与计划' : run && run.workflowVersion !== 2 ? '旧版流程：导出前确认'
    : run?.specReview?.required ? '多 Agent 评审后联合确认规格，再确认计划' : '先确认规格，再确认计划';
  $('#source-history-notice').hidden = !historical;
  planningReview.render(); specRepair.render(); specificationMeeting.render();
  syncSpecificationMeetingModule(run, historical);
  if (automaticActive && automatic?.status !== 'needs_clarification') $('#review-banner').hidden = true;
  const issueOpen = planningIssue.render();
  if (issueOpen) $('#spec-repair-host').hidden = true;
  if (issueCoversSpecQuestions(run) && (issueOpen || run.planningIssue.qa?.length === 0 || run.planningIssue.qa?.some(item => item.previousAnswer))) $('#review-banner').hidden = true;
  syncSourceChanges();
  $('#event-count').textContent = run?.events?.length || 0;
  $('#task-count').textContent = run?.tasks?.length || 0;
  $('#artifact-count').textContent = run?.artifacts?.length || 0;
}
function workflowEvidence() {
  const run = state.run;
  const specReviewStatus = run?.status === 'awaiting_spec' && run.specReview?.required && !historicalRun(run) && !specificationMeetingBundle(run)
    ? specificationMeetingStatus(run) || '待启动规格评审' : '';
  return { run, stages: STAGES, labels: STATUS, stageId: state.stageId, specWaiting: specClarificationPending(), specReviewStatus };
}
function renderWorkflow() { renderWorkflowEvidence($('#workflow-graph'), workflowEvidence()); }
function renderInspector() {
  renderStageEvidence($('#stage-inspector'), { ...workflowEvidence(), stageTitle, duration,
    busy: state.busy, readOnly: historicalRun() || automaticOwnsRun() });
}
function emptyContent(icon, title, description) { return `<div class="empty-records">${ICONS[icon] || ICONS.log}<strong>${escape(title)}</strong><p>${escape(description)}</p></div>`; }
function currentTaskExecution() {
  if (state.selectionPending || !state.run || historicalRun()) return null;
  if (agenticRun()) return projectAgenticExecution();
  const execution = plannedPanel?.workflowProgress().execution;
  return execution?.executionMode === 'task_dag' && execution.projectId === state.project?.id
    && execution.runId === state.run.id && execution.binding?.planRevision === state.run.planRevision
    && execution.binding?.specRevision === state.run.specRevision ? execution : null;
}
function updateTaskExecutionView() {
  const execution = currentTaskExecution();
  const signature = execution ? JSON.stringify([
    execution.id, execution.status, execution.active, execution.budget,
    execution.tasks.map(task => [task.id, task.status, task.stage, task.attemptId, task.candidateCommit, task.checks, task.history]),
    execution.reviewHistory, execution.modelCalls?.map(call => [call.role, call.taskId, call.attemptId,
      call.attempt, call.candidateCommit, call.dispatched, call.finishedAt, call.requestState]),
  ]) : '';
  if (signature === taskExecutionSignature) return;
  taskExecutionSignature = signature;
  if (['tasks', 'schedule'].includes(state.tab) && !$('#workspace-tasks').hidden) renderRecords();
}
function canEditTaskGraph(simulation = simulatedTasks.selection()) {
  return (!state.health?.teamAccess?.enabled || state.actorRole === 'owner') && !simulation && !historicalRun()
    && !state.busy && !state.selectionPending && !automaticOwnsRun() && !plannedPanel?.workflowProgress().execution?.active
    && canEditPlanTasks(state.run);
}
function assertEditableTaskGraph() {
  if (!canEditTaskGraph() || state.tab !== 'tasks' || $('#workspace-tasks').hidden) throw new Error('当前任务图不可修改。');
}
function renderTasks() {
  const simulation = simulatedTasks.selection(), preview = simulation ? null : planningReview.taskDraft();
  const owner = !state.health?.teamAccess?.enabled || state.actorRole === 'owner';
  const editable = owner && !simulation && !historicalRun() && !automaticOwnsRun() && canEditPlanTasks(state.run);
  const note = preview ? '蓝色标记改动的任务，橙色标记受影响的下游。'
    : simulation ? '正在查看模拟调度。' : historicalRun() ? '正在查看历史需求版本。'
      : !owner ? '当前账户只能查看任务。' : '';
  const tools = `<div class="task-plan-tools">
    ${simulation ? '<button type="button" class="button button-outline" data-return-task-plan>返回任务计划</button>' : ''}
    <button type="button" class="button button-outline" data-edit-selected-task ${!editable || state.busy || state.selectionPending ? 'disabled' : ''}>修改此任务</button>
    <button type="button" class="button button-outline" data-add-feature ${!owner || !state.project || state.busy || state.selectionPending ? 'disabled' : ''}>新增功能</button>
  </div>`;
  return `<section class="task-orchestration-root" aria-label="开发任务编排">${note ? `<p class="task-plan-mode-note">${note}</p>` : ''}${renderTaskWorkspace(simulation, preview, owner, tools)}</section>`;
}
function renderTaskWorkspace(simulation, preview, owner, tools) {
  const tasks = simulation ? simulation.tasks.map(task => task.definition) : preview?.tasks || state.run?.tasks || [];
  if (!tasks.length) return tools + emptyContent('graph', '等待开发计划', '任务拆解完成后，可查看模块依赖和每项任务的 Review 流程。');
  if (!tasks.some((task) => task.id === state.taskId)) state.taskId = tasks[0].id;
  const selected = tasks.find((task) => task.id === state.taskId);
  const run = state.run;
  const version = simulation?.planRevision ?? run.planRevision;
  const key = JSON.stringify([run.id, version, simulation?.id]);
  const graph = taskOrchestration.render({ key, tasks, selected, simulation, preview, statusNames: SIM_STATUS,
    execution: simulation || preview ? null : currentTaskExecution(), editable: canEditTaskGraph(simulation),
    dependencyExecution: run.dependencyExecution === true, engineeringReady: Boolean(run.engineeringPlan) });
  const planConfirmed = Boolean(run.planRevision && run.approvals?.plan?.revision === run.planRevision
    && run.approvals.plan.specRevision === run.specRevision);
  const taskView = state.tab === 'schedule'
    ? renderTaskSchedule({ key, tasks, selected, simulation, preview, statusNames: SIM_STATUS, planConfirmed, escape })
    : graph.html;
  const detailGroup = (label, contents) => '<section class="task-detail-section"><h4>' + label + '</h4>' + contents + '</section>';
  const taskNames = new Map(tasks.map(task => [task.id, task.workflowModule?.name || task.title]));
  const taskLinks = (ids, empty) => ids.length ? ids.map(id => `<button type="button" class="pill" data-task="${escape(id)}" title="${escape(taskNames.get(id) || id)}">${escape(id)}</button>`).join('') : `<span class="pill">${empty}</span>`;
  const sources = (selected.requirementIds || []).map((id) => (simulation ? simulation.spec : run.spec)?.requirements?.find((requirement) => requirement.id === id)).filter(Boolean);
  const boundary = [['计划修改范围', selected.writePaths], ['输入资料', selected.inputs?.length ? selected.inputs : ['当前计划未明确输入资料，请结合前置任务与规格来源核对。']], ['预期产出', selected.outputs?.length ? selected.outputs : ['当前计划未明确输出，请结合目标与验收条件核对。']]]
    .filter(([, values]) => Array.isArray(values) && values.length).map(([label, values]) => detailGroup(label, `<ul>${values.map(value => `<li>${escape(value)}</li>`).join('')}</ul>`)).join('');
  const files = (selected.suggestedFiles || []).map(file => `<span class="pill">${escape(file)}</span>`).join('');
  const sourceDetails = sources.map(source => `<div class="task-source-quote"><strong>${escape(source.id)} ${escape(source.title)}</strong><br>${escape(source.sourceQuote || source.description)}</div>`).join('');
  const module = graph.inspected;
  const currentChecks = graph.reviewChecks;
  const operations = module.operations.map(operation => {
    const checks = ['checking', 'passed', 'failed'].includes(operation.gateState) ? currentChecks?.[operation.step] : null;
    const results = Array.isArray(checks) && checks.length
      ? `<ul>${checks.map(check => `<li>${check.passed === true ? '通过' : check.passed === false ? '未通过' : '待核对'} · ${escape(check.name || check.id || check.testId || '用例')}</li>`).join('')}</ul>` : '';
    return `<li><span>${escape(operation.title)}</span><small>${escape(operation.gateLabel)}</small>${results}</li>`;
  }).join('');
  const release = module.join ? `等 ${module.join.count} 个直接前置模块通过后开始。` : '';
  const detailKey = JSON.stringify([key, selected.id]);
  const currentDetail = document.querySelector('.task-detail');
  const keepStepsOpen = currentDetail?.dataset.graphContext === detailKey && currentDetail.querySelector('.module-operation-details')?.open;
  const steps = `<details class="module-operation-details" ${keepStepsOpen ? 'open' : ''}><summary data-focus-key="module-operations">执行步骤与证据</summary><ol>${operations}</ol></details>`;
  return `${renderTaskHandoff(run, simulation, preview, owner, tools)}
    <div class="task-workspace" ${state.tab === 'tasks' ? 'data-graph-workspace' : ''}>
      ${taskView}
      <aside class="task-detail" ${state.tab === 'tasks' && !graph.expanded ? 'hidden' : ''} aria-label="所选任务详情" data-graph-context="${escape(detailKey)}" data-inspected-step="agent" data-inspected-module="${escape(selected.id)}">
        <div class="task-detail-summary">
          <p class="task-detail-id">${escape(module.group)} · ${escape(selected.id)}</p>
          <h3>${escape(module.title)}</h3>
          ${selected.title !== module.title ? `<p class="module-task-action">${escape(selected.title)}</p>` : ''}
          <p>${escape(selected.description)}</p>
          ${simulatedTasks.detail(selected.id)}
          ${state.tab === 'tasks' ? '<button type="button" class="text-button module-back" data-module-back>返回任务图</button>' : ''}
        </div>
        ${graph.reviewHtml}
        ${detailGroup('验收检查点', `<p>${escape(release)}${escape(module.gateLabel)}。</p>`)}
        ${steps}
        ${detailGroup('前置任务', '<div>' + taskLinks(selected.dependsOn || [], '无前置任务') + '</div>')}
        ${detailGroup('后续任务', '<div>' + taskLinks(graph.nextIds, '无后续任务') + '</div>')}
        ${detailGroup('验收条件', '<ul>' + (selected.acceptance || []).map(item => '<li>' + escape(item) + '</li>').join('') + '</ul>')}
        ${boundary}${files && !selected.writePaths?.length ? detailGroup('建议文件', '<div>' + files + '</div>') : ''}
        ${detailGroup('需求来源', sourceDetails || '<p>基础工程或集成验证任务</p>')}
      </aside>
    </div>`;
}
function renderTaskHandoff(run, simulation, preview, owner, tools) {
  const specRevision = simulation ? simulation.specRevision : run.specRevision;
  const planRevision = simulation ? simulation.planRevision : run.planRevision;
  const confirmedSpec = specRevision && (simulation || run.approvals?.spec?.revision === specRevision);
  const confirmedPlan = confirmedSpec && planRevision && (simulation || run.approvals?.plan?.revision === planRevision
    && run.approvals.plan.specRevision === specRevision);
  const revision = (version, hash) => [version ? `第 ${version} 版` : '', hash?.slice(0, 8)].filter(Boolean).join(' / ') || '旧版记录';
  const specVersion = !simulation || specRevision === run.specRevision ? run.specVersion : null;
  const planVersion = simulation ? simulation.planVersion : run.planVersion;
  const specLabel = confirmedSpec ? '规格已确认' : '设计规格';
  const planLabel = preview ? '计划修订预览' : confirmedPlan ? '计划已确认' : run.workflowVersion === 2 ? '计划待确认' : '开发计划';
  const canOpenSpec = (!simulation || specRevision === run.specRevision) && run.artifacts?.some(item => item.name === 'spec.md');
  const actionable = !simulation && !historicalRun() && !automaticOwnsRun() && !state.busy && !state.selectionPending;
  const review = actionable && (owner || state.actorRole === 'reviewer') && run.status === 'awaiting_review';
  const verification = actionable && owner && !preview && run.status === 'succeeded' && executionContext().planningStatus === 'confirmed';
  return `<div class="task-orchestration-group">
    <div class="task-orchestration-lifecycle">
      <div><strong>${specLabel}</strong><small>${escape(revision(specVersion, specRevision))}</small></div>
      <span aria-hidden="true">→</span>
      <div><strong>${planLabel}</strong><small>${escape(revision(planVersion, planRevision))}</small></div>
    </div>
    <div class="task-orchestration-actions">
      ${tools}
      ${canOpenSpec ? '<button type="button" class="button button-outline" data-artifact="spec.md" data-focus-key="task-open-spec">查看设计规格</button>' : ''}
      ${review ? '<button type="button" class="button button-primary" data-task-handoff="plan-approval" data-focus-key="task-approve-plan">去确认计划</button>' : ''}
      ${verification ? '<button type="button" class="button button-primary" data-task-handoff="verification" data-focus-key="task-go-verification">准备验收与开发</button>' : ''}
    </div>
  </div>`;
}
function inlineMarkdown(text) {
  return escape(text).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}
function renderMarkdown(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let html = ''; let index = 0;
  const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }
    if (/^\s*```/.test(line)) {
      const code = []; index++;
      while (index < lines.length && !/^\s*```/.test(lines[index])) code.push(lines[index++]);
      index++; html += `<pre><code>${escape(code.join('\n'))}</code></pre>`; continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) { html += `<h${heading[1].length}>${inlineMarkdown(heading[2])}</h${heading[1].length}>`; index++; continue; }
    if (line.includes('|') && index + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*\|/.test(lines[index + 1])) {
      const headers = cells(line); index += 2; const rows = [];
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) rows.push(cells(lines[index++]));
      html += `<div class="md-table-scroll"><table><thead><tr>${headers.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${headers.map((_, i) => `<td>${inlineMarkdown(row[i] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`; continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) {
        const value = lines[index++].replace(/^\s*[-*+]\s+/, ''); const checkbox = value.match(/^\[([ xX])\]\s*(.*)$/);
        items.push(`<li>${checkbox ? `<span class="md-checkbox ${checkbox[1] !== ' ' ? 'checked' : ''}" aria-label="${checkbox[1] !== ' ' ? '已完成' : '待完成'}">${checkbox[1] !== ' ' ? '✓' : ''}</span>${inlineMarkdown(checkbox[2])}` : inlineMarkdown(value)}</li>`);
      }
      html += `<ul>${items.join('')}</ul>`; continue;
    }
    if (/^\s*\d+[.)、]\s+/.test(line)) {
      const items = []; while (index < lines.length && /^\s*\d+[.)、]\s+/.test(lines[index])) items.push(`<li>${inlineMarkdown(lines[index++].replace(/^\s*\d+[.)、]\s+/, ''))}</li>`);
      html += `<ol>${items.join('')}</ol>`; continue;
    }
    if (/^>\s?/.test(line)) { html += `<blockquote>${inlineMarkdown(line.replace(/^>\s?/, ''))}</blockquote>`; index++; continue; }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { index++; continue; }
    const paragraph = [line]; index++;
    while (index < lines.length && lines[index].trim() && !/^(#{1,6}\s|\s*```|\s*[-*+]\s|\s*\d+[.)、]\s|>)/.test(lines[index]) && !(lines[index].includes('|') && lines[index + 1]?.includes('---'))) paragraph.push(lines[index++]);
    html += `<p>${paragraph.map(inlineMarkdown).join('<br>')}</p>`;
  }
  return html;
}
function renderArtifacts() {
  const artifacts = state.run?.artifacts || [];
  if (!artifacts.length) return emptyContent('document', '生成的文档会保存在这里', '规格、架构、task.md 与校验结果可以预览并单独下载。');
  if (!artifacts.some((artifact) => artifact.name === state.artifactName)) state.artifactName = artifacts[0].name;
  const selected = artifacts.find((artifact) => artifact.name === state.artifactName);
  const isJson = selected.name.endsWith('.json');
  return `<div class="artifact-workspace"><nav class="artifact-list" aria-label="生成文档">${artifacts.map((artifact) => `<button class="artifact-item ${artifact.name === state.artifactName ? 'active' : ''}" data-artifact="${escape(artifact.name)}" data-focus-key="artifact-${escape(artifact.name)}" aria-pressed="${artifact.name === state.artifactName}">${ICONS.document}<div><strong>${escape(artifact.name)}</strong><span>${escape(artifact.title || stageTitle(artifact.stageId))}</span></div></button>`).join('')}</nav><div class="artifact-main"><div class="artifact-toolbar"><span>${escape(selected.title || selected.name)}</span><div class="artifact-actions">${!isJson ? `<button class="text-button" id="toggle-raw" data-focus-key="toggle-raw">${state.raw ? '阅读预览' : 'Markdown 原文'}</button>` : ''}<a href="${basePath()}/artifacts/${encodeURIComponent(selected.name)}?download=1" download="${escape(selected.name)}">下载文件</a></div></div><div class="artifact-content">${state.raw || isJson ? `<pre class="artifact-raw">${escape(selected.content)}</pre>` : `<article class="markdown">${renderMarkdown(selected.content)}</article>`}</div></div></div>`;
}
function renderRecords() {
  for (const button of $$('[data-tab]')) button.setAttribute('aria-selected', String(button.dataset.tab === state.tab));
  $('#records-body').setAttribute('aria-labelledby', state.tab === 'tasks' ? 'records-tab-tasks' : `tab-${state.tab}`);
  $('#records-hint').textContent = ({ events: '执行状态与操作记录', tasks: '任务依赖与详情', schedule: '任务、前置依赖与规格来源', artifacts: '可阅读、可交接的项目产物' })[state.tab];
  const records = $('#records-body');
  if (state.tab === 'events') {
    renderEventEvidence(records, { events: state.run?.events, stageTitle, formatTime });
    taskOrchestration.sync();
    return;
  }
  clearEventEvidence(records);
  const savedScroll = {};
  for (const name of ['task-graph-scroll', 'task-schedule-scroll', 'task-detail', 'artifact-content', 'artifact-list']) {
    const element = $('.' + name);
    if (element) savedScroll[name] = { x: element.scrollLeft, y: element.scrollTop, context: element.dataset.graphContext };
  }
  replacePreservingFocus(records, state.tab === 'artifacts' ? renderArtifacts() : renderTasks());
  taskOrchestration.sync();
  for (const [name, pos] of Object.entries(savedScroll)) {
    const element = $('.' + name);
    if (element && element.dataset.graphContext === pos.context) {
      element.scrollLeft = pos.x;
      element.scrollTop = pos.y;
    }
  }
}
function renderRun() {
  renderControls(); renderWorkflow(); renderInspector(); renderRecords(); syncExecutionPanel();
  syncSimulatedTasks(); workspaceLayout.sync(); renderDeliveryProgress(); notices.syncContext();
  if (!customEngineRun()) notices.failure(state.run);
}
function renderAll() { renderProjects(); renderHeader(); renderRun(); }

function setBusy(value) { state.busy = value; renderControls(); workspaceLayout.sync(); renderWorkspaceContext(); $('#create-project-button').disabled = value; $('#create-project-button').textContent = value ? '正在创建…' : '创建项目'; $$('[data-close-dialog]', $('#project-dialog')).forEach((button) => { button.disabled = value; }); }
function rememberSelection(view = workspaceLayout.view()) {
  const address = new URL(window.location.href);
  if (state.project?.id) {
    address.searchParams.set('project', state.project.id);
    if (state.run) address.searchParams.set('run', state.run.id);
    else address.searchParams.delete('run');
    address.searchParams.set('view', view);
    if (address.href !== window.location.href) history.replaceState(null, '', address);
    $('#team-link').href = teamUrl({ projectId: state.project.id, runId: state.run?.id, view });
  }
  try { sessionStorage.setItem('taskflow-selection', JSON.stringify({ projectId: state.project?.id, runId: state.run?.id, taskId: state.taskId })); } catch { /* The current view remains usable without session storage. */ }
}
function selectedSource() { return state.run?.sourceSnapshot ?? state.project?.source; }
function updateRun(run) {
  const previousStatus = state.run?.status;
  const previousAutomaticStatus = state.run?.automaticDelivery?.status;
  state.run = run;
  if (state.project) { const i = state.project.runs.findIndex((item) => item.id === run.id); if (i === -1) state.project.runs.push(run); else state.project.runs[i] = run; }
  rememberSelection();
  if (run.status === 'failed' && previousStatus !== 'failed') state.stageId = run.stages?.find((stage) => stage.status === 'failed')?.id || state.stageId;
  if (previousStatus !== run.status || previousAutomaticStatus !== run.automaticDelivery?.status) renderHeader();
  renderRun();
  if (previousStatus !== run.status || previousAutomaticStatus !== run.automaticDelivery?.status) refreshProjects().catch(() => {});
}
function schedulePoll() {
  clearTimeout(state.pollTimer);
  if (customEngineRun() && (!historicalRun() || workflowRun())) {
    if (state.automatic?.runId !== state.run.id || automaticOwnsRun()) state.pollTimer = setTimeout(pollRun, 650);
    return;
  }
  if (state.run && (automaticOwnsRun() || state.run.status === 'running' || state.run.stages?.some((stage) => stage.status === 'running'))) {
    state.pollTimer = setTimeout(pollRun, automaticClarifying() ? 1600 : 650);
  } else {
    const automatic = automaticStatus();
    if (automatic?.status === 'completed' || ['failed', 'interrupted'].includes(automatic?.status) && automatic.stage === 'verification') state.pollTimer = setTimeout(pollRun, 3000);
  }
}
async function pollRun() {
  const epoch = state.epoch; const id = state.run?.id;
  if (!id || !state.project) return;
  const base = basePath();
  try {
    const readAutomatic = state.run.automaticDelivery && (!historicalRun() || workflowRun());
    const [{ run }, automatic] = await Promise.all([api(base), readAutomatic ? api(`${base}/automatic-delivery`, { cache: 'no-store' }) : null]);
    if (epoch !== state.epoch || id !== state.run?.id) return;
    if (automatic?.enabled === true) state.automatic = { runId: id, result: automatic };
    updateRun(run); schedulePoll();
  } catch (error) { if (epoch !== state.epoch) return; showError(error); state.pollTimer = setTimeout(pollRun, 2500); }
}
async function refreshProjects() { const { projects } = await api('/api/projects'); state.projects = projects; renderProjects(); }
async function deleteProject(id) {
  if (state.busy || state.selectionPending) return;
  const project=state.projects.find(p=>p.id===id); if(!project) return;
  if(!window.confirm(`确认删除项目“${project.name}”？项目将从工作区移除，运行记录不再可访问。本机保留恢复记录；正在运行或预览的项目不能删除。`)) return;
  setBusy(true);clearError();clearTimeout(state.pollTimer);const epoch=++state.epoch;
  try {
    const result=await api(`/api/projects/${encodeURIComponent(id)}`,{method:'DELETE',body:JSON.stringify({confirmationName:project.name})});
    if(epoch!==state.epoch)return;
    try {
      for(const runId of result.runIds || []) {
        for(let i=sessionStorage.length-1;i>=0;i--){const key=sessionStorage.key(i);if(key?.startsWith(`taskflow-review:${runId}:`))sessionStorage.removeItem(key);}
      }
    } catch { /* Server deletion succeeds even if browser storage is unavailable. */ }
    state.projects=state.projects.filter(p=>p.id!==id);
    if (state.project?.id === id) {
      state.project = null;
      state.run = null;
      state.taskId = null;
      const address = new URL(location.href);
      for (const key of ['project', 'run', 'view']) address.searchParams.delete(key);
      history.replaceState(null, '', address);
      $('#team-link').href = '/team.html';
      try { sessionStorage.removeItem('taskflow-selection'); } catch { /* Storage may be unavailable. */ }
      renderAll();
      if (state.projects.length) await selectProject(state.projects[0].id);
    } else renderProjects();
    $('#project-title').setAttribute('tabindex','-1');$('#project-title').focus();
    toast('项目已删除，本机恢复记录已保留');
  } catch(error) {showError(error);}
  finally {setBusy(false);schedulePoll();}
}

async function selectProject(id, { runId, selection, fromSession = false } = {}) {
  const previous = selection ?? { projectId: state.project?.id, runId: state.run?.id, taskId: state.taskId };
  clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  state.selectionPending = true; renderControls(); syncExecutionPanel();
  if (workspaceLayout.view() === 'trace') renderTrace();
  try {
    const { project } = await api(`/api/projects/${encodeURIComponent(id)}`);
    if (epoch !== state.epoch) return;
    state.selectionPending = false; state.automatic = null;
    state.project = { ...project, runs: project.runs || [] }; state.run = preferredRun(runId, fromSession);
    const sameRun = previous.projectId === id && previous.runId === state.run?.id;
    state.taskId = sameRun && state.run?.tasks?.some(task => task.id === previous.taskId) ? previous.taskId : null;
    rememberSelection();
    state.stageId = state.run?.status === 'failed' ? state.run.stages?.find((stage) => stage.status === 'failed')?.id || 'spec' : 'spec';
    state.artifactName = 'task.md'; clearError(); renderAll(); schedulePoll();
  } catch (error) { if (epoch === state.epoch) showError(error); }
  finally { if (epoch === state.epoch) { state.selectionPending = false; renderHeader(); renderControls(); syncExecutionPanel(); renderDeliveryProgress(); schedulePoll(); } }
}
async function selectRun(id) {
  const fromTrace = workspaceLayout.view() === 'trace';
  clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  state.selectionPending = true; renderControls(); syncExecutionPanel();
  if (fromTrace) renderTrace();
  try {
    const { run } = await api(`/api/projects/${encodeURIComponent(state.project.id)}/runs/${encodeURIComponent(id)}`);
    if (epoch !== state.epoch) return;
    state.selectionPending = false; state.automatic = null; state.artifactName = 'task.md'; state.taskId = null;
    updateRun(run);
    if (fromTrace) workspaceLayout.show('trace');
    renderHeader(); schedulePoll();
  }
  catch (error) { if (epoch === state.epoch) showError(error); }
  finally { if (epoch === state.epoch) { state.selectionPending = false; renderHeader(); renderControls(); syncExecutionPanel(); renderDeliveryProgress(); schedulePoll(); } }
}
async function startRun(expectedSource, { automatic = false, reuseCandidateRunId, engine, workflowTemplate } = {}) {
  if (!state.project || state.busy || state.selectionPending || planningStartBlocked(state.run, automatic)) return;
  if ($(automatic ? '#start-automatic' : '#start-run').disabled) return;
  if (!automatic) workspaceLayout.show('plan');
  clearError(); setBusy(true); clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  state.selectionPending = true; syncExecutionPanel();
  try {
    const source = expectedSource ?? projectSourceVersion();
    const options = { mode: automatic ? 'model' : $('#mode-select').value, expectedSourceRevision: source.revision,
      expectedSourceGeneration: source.generation, specificationReview: 'required' };
    if (automatic) options.automaticDelivery = { modelUsageConfirmed: true, ...(engine ? { engine } : {}), ...(workflowTemplate ? { workflowTemplate } : {}), ...(reuseCandidateRunId ? { reuseCandidateRunId } : {}) };
    else if ($('#failure-select').value) options.failOnceStage = $('#failure-select').value;
    const { run } = await api(`/api/projects/${encodeURIComponent(state.project.id)}/runs`, { method: 'POST', body: JSON.stringify(options) });
    if (epoch !== state.epoch) return;
    state.selectionPending = false;
    state.stageId = 'intake'; state.taskId = null; state.artifactName = 'task.md'; state.tab = 'events';
    updateRun(run);
    if (automatic) $('#delivery-workflow > summary').scrollIntoView({ block: 'nearest' });
    else workspaceLayout.show('plan');
    renderHeader(); schedulePoll(); toast(automatic ? '已启动自动交付，正在处理需求。' : '编排已启动，可以点击节点查看过程');
  } catch (error) { if (epoch === state.epoch) showError(error); }
  finally { if (epoch === state.epoch) { state.selectionPending = false; syncExecutionPanel(); schedulePoll(); } setBusy(false); }
}
const retryErrorSource = mode => ['stage-checklist', 'plan', 'planning'].includes(mode) ? 'planning'
  : ['development', 'delivery'].includes(mode) ? 'planned' : 'verification';
async function retryAutomaticStage({ mode, revision, requiresModelApproval, planRevision, specRevision, roundId, executionId, updatedAt }) {
  const checklist = mode === 'stage-checklist';
  const repairPlan = mode === 'plan';
  const development = mode === 'development';
  if (state.busy || state.selectionPending) return;
  setBusy(true); clearError(); clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  try {
    const base = basePath();
    if (revision) {
      await api(`${base}/automatic-delivery/retry-from-failure`, { method: 'POST',
        body: JSON.stringify({ revision, modelUsageConfirmed: requiresModelApproval === true }) });
      if (epoch === state.epoch) toast(mode === 'delivery' ? '同版源码已重新封包，可下载。' : '已从当前检查点继续。');
      return;
    }
    if (development) {
      const [{ run }, latest] = await Promise.all([api(base, { cache: 'no-store' }), api(`${base}/automatic-delivery`, { cache: 'no-store' })]);
      if (epoch !== state.epoch) return;
      if (run.planRevision !== planRevision || latest.updatedAt !== updatedAt
        || latest.executionId !== executionId || latest.retryDevelopment?.executionId !== executionId) {
        throw new Error('当前开发记录或计划版本已变化，请重新核对后再继续。');
      }
    }
    const endpoint = checklist ? 'retry-stage-checklist' : development ? 'retry-development' : 'retry-verification';
    const binding = checklist ? { specRevision, roundId } : development ? { planRevision, executionId }
      : { planRevision, ...(['plan', 'compile', 'replace_interrupted'].includes(mode) ? { mode } : {}) };
    await api(`${base}/automatic-delivery/${endpoint}`, { method: 'POST', body: JSON.stringify({ modelUsageConfirmed: true, ...binding, updatedAt }) });
    if (epoch === state.epoch) toast(checklist ? '已请求在同一轮次复验阶段清单。'
      : repairPlan ? '已请求在当前规格下修复工程计划。' : development ? '已请求按原计划重新开发并验收。' : '已请求在当前计划上继续验收准备。');
  } catch (error) {
    if (epoch === state.epoch) showError(error, retryErrorSource(mode));
  } finally {
    if (epoch === state.epoch) state.automatic = null;
    setBusy(false);
    if (epoch === state.epoch) {
      renderRun();
      void pollRun();
    }
  }
}
async function runAction(action, stageId) {
  if (!state.run || historicalRun() || state.busy || state.selectionPending || automaticOwnsRun()) return;
  setBusy(true); clearError(); clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  try {
    const { run } = await api(`${basePath()}/action`, { method: 'POST', body: JSON.stringify({ action, ...(stageId ? { stageId } : {}), ...(action === 'approve' ? { feedback: state.feedback } : {}) }) });
    if (epoch !== state.epoch) return;
    updateRun(run); schedulePoll();
    toast(({ pause: '已请求暂停，当前阶段完成后暂停推进', resume: '已恢复执行', retry: '已重试失败阶段，成功分支将保留', approve: '已确认计划，正在生成交接文档' })[action]);
  } catch (error) { if (epoch === state.epoch) { showError(error); schedulePoll(); } }
  finally { setBusy(false); renderInspector(); }
}

async function reviewAction(action, payload) {
  if (historicalRun()) throw new Error('这次运行属于历史需求输入，不能再修订或确认。请基于当前输入重新编排。');
  if (!state.run || state.busy || state.selectionPending) throw new Error('上一项操作或运行切换尚未结束，请稍后重试。');
  if (automaticOwnsRun() && (!automaticClarifying() || !['answer_planning_issue', 'clarify_spec', 'revise_spec', 'supplement_spec'].includes(action))) {
    throw new Error('当前运行由自动交付推进。需要补充需求时，请在「查看问题」提交回答。');
  }
  setBusy(true); clearError(); clearTimeout(state.pollTimer); const epoch = ++state.epoch;
  try {
    const { run } = await api(`${basePath()}/action`, { method: 'POST', body: JSON.stringify({ action, ...payload }) });
    if (epoch !== state.epoch) throw new Error('当前运行已切换。草稿已保留，请重新核对所选记录。');
    updateRun(run); renderHeader(); schedulePoll();
    return run;
  } finally { if (epoch === state.epoch) schedulePoll(); setBusy(false); }
}

function openProjectDialog({ sample = false, revise = false } = {}) {
  if (state.busy) return;
  $('#project-form').reset(); state.importFile = null; state.filename = 'requirements.md';
  $('#selected-file').hidden = true; $('#source-input').hidden = false; $('#docx-note').hidden = true; $('#import-error').hidden = true;
  if (revise && state.project) { $('#project-name-input').value = `${state.project.name} 新版本`; $('#source-input').value = selectedSource().content; }
  if (sample) loadSample();
  $('#project-dialog').showModal(); if (!sample && !revise) $('#source-input').focus();
}
function loadSample() {
  state.importFile = null; state.filename = 'issue-tracker.md';
  $('#project-name-input').value = '工单协作系统'; $('#source-input').value = SAMPLE;
  $('#source-input').hidden = false; $('#docx-note').hidden = true; $('#selected-file').hidden = true; $('#file-input').value = ''; $('#import-error').hidden = true;
}
function resetFile() { state.importFile = null; state.filename = 'requirements.md'; $('#file-input').value = ''; $('#selected-file').hidden = true; $('#source-input').hidden = false; $('#docx-note').hidden = true; }
async function importFile(file) {
  if (!file) return;
  $('#import-error').hidden = true;
  if (!/\.(md|txt|docx)$/i.test(file.name)) { $('#import-error').textContent = '请选择 Markdown、TXT 或 DOCX 文件。'; $('#import-error').hidden = false; return; }
  if (file.size > 3 * 1024 * 1024) { $('#import-error').textContent = '文件超过 3 MB，请缩小文件后重新上传。'; $('#import-error').hidden = false; return; }
  try {
    state.filename = file.name; state.importFile = /\.docx$/i.test(file.name) ? file : null;
    if (!$('#project-name-input').value.trim()) $('#project-name-input').value = file.name.replace(/\.[^.]+$/, '');
    const isDocx = !!state.importFile; $('#source-input').hidden = isDocx; $('#docx-note').hidden = !isDocx;
    if (!isDocx) { const text = await file.text(); if (text.length > 100000) throw new Error('正文超过 100000 字符，请拆分需求文档。'); $('#source-input').value = text; }
    $('#selected-file-name').textContent = `${file.name}　${Math.max(1, Math.round(file.size / 1024))} KB`; $('#selected-file').hidden = false;
  } catch (error) { resetFile(); $('#import-error').textContent = error.message; $('#import-error').hidden = false; }
}
async function fileBase64(file) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('无法读取文件，请重新选择。')); reader.readAsDataURL(file); }); }
async function createProject(event) {
  event.preventDefault(); if (state.busy) return;
  const content = $('#source-input').value;
  if (!state.importFile && !content.trim()) { $('#import-error').textContent = '请上传需求文档，或粘贴需求正文。'; $('#import-error').hidden = false; $('#source-input').focus(); return; }
  setBusy(true); $('#import-error').hidden = true;
  try {
    const payload = { name: $('#project-name-input').value.trim() || undefined, filename: state.filename };
    if (state.importFile) payload.fileBase64 = await fileBase64(state.importFile); else payload.content = content;
    const { project } = await api('/api/projects', { method: 'POST', body: JSON.stringify(payload) });
    $('#project-dialog').close(); await refreshProjects(); await selectProject(project.id);
    toast('需求已保存，可以开始编排。');
  } catch (error) { $('#import-error').textContent = error.message; $('#import-error').hidden = false; }
  finally { setBusy(false); }
}
function showArtifact(name) { workspaceLayout.show('tasks'); state.artifactName = name; state.tab = 'artifacts'; renderRecords(); }

$('#new-project').addEventListener('click', () => openProjectDialog());
$('#onboarding-import').addEventListener('click', () => openProjectDialog());
$('#onboarding-sample').addEventListener('click', () => openProjectDialog({ sample: true }));
$('#load-sample').addEventListener('click', loadSample);
$('#project-form').addEventListener('submit', createProject);
$('#file-input').addEventListener('change', (event) => importFile(event.target.files[0]));
$('#clear-file').addEventListener('click', resetFile);
$('#start-run').addEventListener('click', () => { void startRun(); });
function showAutomaticConsent(retry = null) {
  const { revision, generation } = projectSourceVersion();
  if (!retry && (!state.project || state.selectionPending || !/^[0-9a-f]{64}$/u.test(revision ?? '')
    || !Number.isSafeInteger(generation) || generation < 0)) {
    showError(new Error('无法核对当前需求版本，请刷新项目后重新确认。'));
    return;
  }
  const { engine, protocol, maxCalls, timeoutMs, specificationMaxCalls, specificationReviewMaxCalls, specificationRepairMaxAttempts,
    engineeringMaxCalls, developmentTimeoutMs } = state.health.automaticDelivery;
  const candidate = engine === 'candidate' && !retry;
  const agenticAvailable = !retry && !candidate && state.health?.agenticDelivery?.ready === true;
  const agenticDefault = state.health?.agenticDelivery?.default === true;
  const legacyReady = state.health?.automaticDelivery?.ready === true && state.health?.automaticDelivery?.available === true;
  const agenticOption = $('#automatic-agentic-option');
  const agenticCheckbox = $('#automatic-agentic-engine');
  if (agenticOption && agenticCheckbox) {
    agenticOption.hidden = !agenticAvailable;
    agenticCheckbox.checked = agenticAvailable && (agenticDefault || !legacyReady);
  }
  const budget = $('#automatic-budget');
  automaticSourceConsent = retry ? null : { projectId: state.project.id, revision, generation };
  automaticRetryConsent = retry;
  automaticReuseConsent = candidate ? reusableCandidateContext() : null;
  $('#automatic-reuse-option').hidden = !automaticReuseConsent;
  $('#automatic-reuse-candidate').checked = Boolean(automaticReuseConsent);
  const commitLabel = $('#automatic-reuse-commit');
  commitLabel.textContent = automaticReuseConsent?.candidateCommit.slice(0, 12) ?? '';
  commitLabel.title = automaticReuseConsent?.candidateCommit ?? '';
  const checklist = retry?.mode === 'stage-checklist';
  const repairPlan = retry?.mode === 'plan';
  const repairFrozen = retry?.mode === 'repair_frozen_checklist';
  const replacing = retry?.mode === 'replace_interrupted';
  const compiling = retry?.mode === 'compile';
  const development = retry?.mode === 'development';
  const planning = retry?.mode === 'planning';
  $('#automatic-delivery-title').textContent = checklist ? '复验阶段清单' : replacing ? '继续清单修复'
    : compiling || repairFrozen ? '核对原清单继续' : development ? developmentRetryLabel : planning ? '从规划检查点继续' : retry ? '从验收清单继续' : '启动自动交付';
  $('#automatic-delivery-form .dialog-body > p').textContent = checklist ? '从当前规格评审轮次继续，保留原规格和已通过节点。阶段清单复验通过后继续自动开发。' : repairPlan
    ? '沿用已确认的规格，修复工程计划后按新计划重新准备验收。原计划、提案和用量记录可查阅。' : replacing
    ? '清单修复 Agent 会依据已核验的问题继续返工，沿用当前规格和计划。修复后自动复验。' : compiling
    ? '平台会核对原模型回执，编译各任务可执行的验收步骤，并在校验通过后继续开发。' : repairFrozen
    ? '平台会依据原失败证据自动修订验收版本，再继续开发和复验。原规格、任务图、清单及执行记录可查阅。' : development
    ? '开发 Agent 将沿用本次规格、计划和验收清单，参考已核验的失败记录重新开发并验收。' : retry
    ? planning ? '保留当前需求和已经通过的规划阶段。已保存的合格响应会直接重新校验，后续阶段按本次授权继续。'
      : '沿用本次已确认的规格和开发计划，保留原提案和用量记录。清单校验通过后，系统自动启动一次开发。'
    : candidate ? protocol === 'workflow'
      ? '系统先整理设计和任务，再编写代码。固定候选通过独立测试后进入代码审查。可修复的问题会返回开发，复验通过后可下载源码。'
      : '系统根据本次需求编写代码，再对固定候选执行独立验收。可修复的问题会返回开发。通过后可下载本版源码。'
      : '系统会整理需求，评审并修订设计规格，再准备计划与验收清单，完成编码、测试、审查和返工。需要业务裁决时，工作台会列出问题。验收通过后可下载本版源码。';
  budget.textContent = checklist ? '复验及后续阶段按原冻结预算推进，模型用量记入本次运行。' : repairPlan
    ? '工程修复使用本次运行剩余的调用次数与时间，后续验收和开发用量仍记入本次运行。' : replacing
    ? '确认后将发起一次新的清单模型请求，按实际用量单独计量。原请求可能已产生用量，仍待核对。' : compiling
    ? '原清单编译使用本地规则。后续开发和审查的模型用量计入本次运行。' : repairFrozen
    ? '清单修订使用本地规则。后续开发、返工和独立审查按实际模型用量计入本次运行。' : development
    ? '本次使用原计划已确认的执行预算。新增编码、返工和独立审查按实际模型用量计入本次运行。' : retry
    ? planning ? '沿用原规划预算，新增请求按实际用量计入本次运行。'
      : retry.mode === 'generate' ? '验收清单会沿用当前计划继续生成或修复，产生的模型用量记入本次运行。' : '将使用已保存的合格清单继续，本轮只产生开发和审查的模型用量。'
    : candidate ? `本次最多 ${maxCalls} 次模型请求，运行时限 ${timeoutMs % 60000 === 0 ? `${timeoutMs / 60000} 分钟` : `${timeoutMs / 1000} 秒`}。包含开发、独立验收和返工。`
      : `规格整理最多 ${specificationMaxCalls} 次。规格评审和返工合计最多 ${specificationReviewMaxCalls} 次模型请求，其中自动修订最多 ${specificationRepairMaxAttempts} 次。工程设计最多 ${engineeringMaxCalls} 次。验收清单生成和修复的模型用量按实际记录。`;
  if (retry?.agentRole === 'verification_repair') budget.textContent += '清单修复 Agent 会按上一轮的校验问题继续处理。';
  if (development && Number.isSafeInteger(retry.unknownUsageCalls) && retry.unknownUsageCalls > 0) {
    budget.textContent += `原开发进程已退出，有 ${retry.unknownUsageCalls} 次模型请求的用量仍未知。本次重新开发将单独记录用量。`;
  }
  if (!development && !candidate) budget.textContent += '整体验收的编码及审查合计最多 6 次，按任务开发时合计最多 48 次。';
  if (!development && !candidate && Number.isSafeInteger(developmentTimeoutMs) && developmentTimeoutMs > 0) {
    const duration = developmentTimeoutMs % 60000 === 0 ? `${developmentTimeoutMs / 60000} 分钟` : `${developmentTimeoutMs / 1000} 秒`;
    budget.textContent += `开发阶段最多 ${duration}，包含测试、审查和返工。`;
  }
  const defaultBodyCopy = $('#automatic-delivery-form .dialog-body > p').textContent;
  const defaultBudgetCopy = budget.textContent;
  const templateField = $('#automatic-workflow-template-field');
  const templateSelect = $('#automatic-workflow-template');
  const syncAgenticCopy = () => {
    if (!agenticCheckbox) return;
    if (templateField) templateField.hidden = !agenticAvailable || !agenticCheckbox.checked;
    if (agenticCheckbox.checked) {
      const ab = state.health?.agenticDelivery?.budget;
      const tpl = templateSelect?.value === 'fast' ? 'fast' : 'standard';
      $('#automatic-delivery-form .dialog-body > p').textContent = tpl === 'fast'
        ? '轻量快速流程：生成精简规格后直接进入受控工具循环编码、独立 node:test/Edge 验收与干净目录 ZIP 复验，并保留观测追溯记录。'
        : '完整 SE 工作流：需求 → 设计规格（作业1） → PM Agent 拆解任务与编排图 DAG（作业2） → 工具循环编码自检 → 独立 node:test/Edge 验收与审查 → 全流程观测复盘与 ZIP 复验（作业3）。';
      budget.textContent = `Agentic 引擎总计最多 ${ab?.maxTotalCalls ?? 45} 次模型调用（每轮编码最多 ${ab?.maxCoderTurnsPerAttempt ?? 18} 步，最多 ${ab?.maxCodeAttempts ?? 3} 轮编码），未知用量不补零。`;
    } else {
      $('#automatic-delivery-form .dialog-body > p').textContent = defaultBodyCopy;
      budget.textContent = defaultBudgetCopy;
    }
  };
  if (agenticCheckbox) {
    agenticCheckbox.onchange = syncAgenticCopy;
    if (templateSelect) templateSelect.onchange = syncAgenticCopy;
    syncAgenticCopy();
  } else if (templateField) {
    templateField.hidden = true;
  }
  $('#automatic-consent').checked = false;
  $('#confirm-automatic').textContent = retry?.revision ? '从失败点重跑' : checklist ? '复验阶段清单' : development ? developmentRetryLabel
    : retry ? verificationRetryLabels[retry.mode] : '启动自动交付';
  $('#confirm-automatic').disabled = true;
  $('#automatic-delivery-dialog').showModal();
  $('#automatic-consent').focus();
}
$('#start-automatic').addEventListener('click', () => showAutomaticConsent());
$('#stop-automatic').addEventListener('click', async () => {
  if (state.busy || state.selectionPending || automaticStatus()?.canRequestStop !== true) return;
  if (!window.confirm('停止自动交付的后续步骤？正在处理的请求和对应费用仍按实际回执保留。')) return;
  const epoch = state.epoch;
  const runId = state.run.id;
  clearTimeout(state.pollTimer);
  setBusy(true);
  try {
    const status = await api(basePath() + '/automatic-delivery/stop', { method: 'POST', body: '{}' });
    if (epoch === state.epoch && state.run?.id === runId && status?.enabled === true) {
      state.automatic = { runId, result: status };
    }
  } catch (error) {
    if (epoch === state.epoch) showError(error);
  } finally {
    if (epoch === state.epoch) {
      setBusy(false);
      void pollRun();
    }
  }
});
$('#automatic-consent').addEventListener('change', event => { $('#confirm-automatic').disabled = !event.target.checked; });
$('#automatic-delivery-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!$('#automatic-consent').checked) return;
  const retry = automaticRetryConsent;
  if (!retry && $('#start-automatic').disabled) return;
  $('#automatic-delivery-dialog').close();
  if (retry) {
    const current = retry.revision ? workflowRecoveryContext() : retry.mode === 'stage-checklist' ? stageChecklistRetryContext()
      : retry.mode === 'development' ? developmentRetryContext() : verificationRetryContext();
    if (!current || Object.entries(retry).some(([key, value]) => current[key] !== value)) {
      showError(new Error('当前轮次或版本已变化，请重新核对后再继续。'), retryErrorSource(retry.mode));
      return;
    }
    void retryAutomaticStage(retry);
    return;
  }
  const reuse = automaticReuseConsent;
  const source = automaticSourceConsent;
  const { revision, generation } = projectSourceVersion();
  if (!source || state.project?.id !== source.projectId || revision !== source.revision || generation !== source.generation) {
    showError(new Error('需求版本已变化，请刷新核对后再重新规划。'));
    return;
  }
  const agenticEl = $('#automatic-agentic-engine');
  const agenticVisible = agenticEl && !$('#automatic-agentic-option')?.hidden;
  const selectedEngine = agenticVisible
    ? (agenticEl.checked ? 'agentic' : (state.health?.agenticDelivery?.default === true ? 'legacy' : undefined))
    : undefined;
  const templateSelect = $('#automatic-workflow-template');
  const selectedTemplate = selectedEngine === 'agentic' && templateSelect && !$('#automatic-workflow-template-field')?.hidden
    ? templateSelect.value
    : undefined;
  if (!reuse || !$('#automatic-reuse-candidate').checked) {
    void startRun(source, {
      automatic: true,
      ...(selectedEngine ? { engine: selectedEngine } : {}),
      ...(selectedTemplate ? { workflowTemplate: selectedTemplate } : {}),
    });
    return;
  }
  const latest = reusableCandidateContext();
  if (!latest || Object.entries(reuse).some(([key, value]) => latest[key] !== value)) {
    showError(new Error('候选或需求版本已变化，请重新核对后再继续。'));
    return;
  }
  void startRun(source, { automatic: true, reuseCandidateRunId: reuse.runId });
});
$('[data-workspace-next]').addEventListener('click', handleWorkspaceNext);
$('#studio-trace-host').addEventListener('click', event => {
  if (state.selectionPending || !state.run || state.busy) return;
  const stage = event.target.closest('[data-trace-stage]')?.dataset.traceStage;
  if (stage && state.run.stages?.some(item => item.id === stage)) {
    workspaceLayout.show('plan');
    $('#workflow-details').open = true;
    state.stageId = stage;
    renderWorkflow(); renderInspector(); focusWorkspaceTarget($('#stage-inspector'));
    return;
  }
  const target = event.target.closest('[data-trace-candidates]');
  if (target) openExecutionEvidence(target.dataset.traceCandidates, target.dataset);
});
function openExecutionEvidence(executionId, { traceCommit: commit, traceTask: taskId, traceAttempt: attemptId }) {
  if (!plannedPanel?.traceExecutions()?.some(item => item.id === executionId)) return;
  workspaceLayout.show('execution');
  selectDeliverySurface('candidates');
  focusWorkspaceTarget(plannedPanel.focusTraceExecution(executionId, commit ? { commit, taskId, attemptId } : undefined));
}
$('#delivery-station-tabs').addEventListener('click', event => {
  const button = event.target.closest('[data-delivery-surface]');
  if (button) selectDeliverySurface(button.dataset.deliverySurface);
});
$('#delivery-station-tabs').addEventListener('keydown', event => {
  const tabs = $$('[data-delivery-surface]');
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  const target = { ArrowLeft: (index + tabs.length - 1) % tabs.length,
    ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
  if (!Number.isInteger(target)) return;
  event.preventDefault();
  selectDeliverySurface(tabs[target].dataset.deliverySurface, true);
});
async function retryAgenticArchiveVerification() {
  if (state.busy || state.selectionPending || !state.project || !state.run) return;
  const epoch = state.epoch;
  const runId = state.run.id;
  clearTimeout(state.pollTimer);
  clearError();
  setBusy(true);
  try {
    toast('正在干净目录重新复验 ZIP（不调用模型）…');
    const result = await api(`${basePath()}/automatic-delivery/verify-archive`, { method: 'POST', body: '{}' });
    if (epoch !== state.epoch || state.run?.id !== runId) return;
    if (result?.status === 'checks_passed') {
      toast('ZIP 复验已通过，现在可直接下载正式源码包。');
    } else {
      showError(new Error('干净目录 ZIP 复验仍未通过，请查看下方详细原因。'));
    }
  } catch (error) {
    if (epoch === state.epoch) showError(error);
  } finally {
    if (epoch === state.epoch) {
      setBusy(false);
      void pollRun();
    }
  }
}

$('#delivery-overview-host').addEventListener('click', event => {
  const stage = event.target.closest('[data-delivery-jump]')?.dataset.deliveryJump;
  if (stage === 'agentic-verify-archive') {
    void retryAgenticArchiveVerification();
    return;
  }
  if (stage === 'planning') {
    workspaceLayout.show('plan');
    const review = $('#review-heading');
    focusWorkspaceTarget(review?.getClientRects().length ? review : $('#workflow-heading'));
  } else if (stage) openDeliveryStage(stage);
});
$('#delivery-steps').addEventListener('click', event => {
  const step = event.target.closest('[data-delivery-step]');
  if (step) openDeliveryStage(step.dataset.deliveryStep);
});
$('#execution-workspace-steps').addEventListener('click', event => {
  const step = event.target.closest('[data-execution-step]');
  if (step) openDeliveryStage(step.dataset.executionStep);
});
$('#task-edit-dialog').addEventListener('close', () => { if (!$('#task-edit-dialog').open) planningReview.render(); });
$('#pause-button').addEventListener('click', () => runAction(state.run?.status === 'paused' ? 'resume' : 'pause'));
$('#run-select').addEventListener('change', (event) => selectRun(event.target.value));
$('#run-history-list').addEventListener('click', event => {
  const button = event.target.closest('[data-run-history-id]');
  if (!button || !state.project || state.busy || state.selectionPending) return;
  const id = button.dataset.runHistoryId;
  if (id !== state.run?.id && state.project.runs.some(run => run.id === id)) void selectRun(id);
});
$('#help-button').addEventListener('click', () => $('#help-dialog').showModal());
$('#source-button').addEventListener('click', () => { if (!state.project) return; $('#source-title').textContent = selectedSource().filename; $('#source-content').textContent = selectedSource().content; $('#source-dialog').showModal(); });
$('#revise-source').addEventListener('click', () => { $('#source-dialog').close(); openSourceEditor(); });
$('#project-dialog').addEventListener('cancel', (event) => { if (state.busy) event.preventDefault(); });
document.addEventListener('click', event => {
  const action = event.target.closest('[data-simulation-action]');
  if (action && !action.disabled) notices.clear({ source: 'simulation' });
}, true);
document.addEventListener('click', (event) => {
  if (event.target.closest('[data-return-task-plan]')) { simulatedTasks.showPlan(); focusWorkspaceTarget($('[data-edit-selected-task]')); return; }
  const editTask = event.target.closest('[data-edit-selected-task]'); if (editTask && !editTask.disabled) { workspaceLayout.openEditor(); if (!planningReview.openTask(state.taskId)) workspaceLayout.closeEditor(); return; }
  const addFeature = event.target.closest('[data-add-feature]'); if (addFeature && !addFeature.disabled) { void openFeatureEditor().catch(showError); return; }
  const close = event.target.closest('[data-close-dialog]'); if (close) close.closest('dialog')?.close();
  const project = event.target.closest('[data-project]'); if (project && !state.busy) selectProject(project.dataset.project);
  const stage = event.target.closest('[data-stage]'); if (stage) { state.stageId = stage.dataset.stage; renderWorkflow(); renderInspector(); }
  const handoff = event.target.closest('[data-task-handoff]');
  if (handoff) { openDeliveryStage(handoff.dataset.taskHandoff); return; }
  const evidence = event.target.closest('[data-task-review-evidence]');
  if (evidence) {
    if (!state.selectionPending && !state.busy && currentTaskExecution()?.id === evidence.dataset.taskReviewEvidence) {
      openExecutionEvidence(evidence.dataset.taskReviewEvidence, evidence.dataset);
    }
    return;
  }
  const reviewGate = event.target.closest('[data-task-review]');
  if (reviewGate) {
    if (state.selectionPending || !state.run) return;
    state.taskId = reviewGate.dataset.taskReview;
    renderRecords();
    rememberSelection();
    focusWorkspaceTarget($('#task-review-flow'));
    return;
  }
  const task = event.target.closest('[data-task],[data-flow-node]');
  if (event.target.closest('[data-module-back]')) {
    taskOrchestration.revealSelected();
    document.querySelector('.task-graph-scroll')?.scrollIntoView({ block: 'center' });
    return;
  }
  if (task) {
    state.taskId = task.dataset.ownerTask ?? task.dataset.task;
    if (state.tab === 'tasks') taskOrchestration.showModule(state.taskId, task.hasAttribute('data-flow-node'));
    renderRecords(); rememberSelection();
    if (task.hasAttribute('data-flow-node')) taskOrchestration.revealFlow();
    if (!task.hasAttribute('data-flow-node') && !task.hasAttribute('data-task-schedule')) taskOrchestration.revealSelected();
  }
  const artifact = event.target.closest('[data-artifact]'); if (artifact) showArtifact(artifact.dataset.artifact);
  const tab = event.target.closest('[data-tab]'); if (tab) { state.tab = tab.dataset.tab; renderRecords(); }
  const remove = event.target.closest('[data-delete-project]'); if(remove){ if(!remove.disabled) deleteProject(remove.dataset.deleteProject); return; }
  const recover = event.target.closest('[data-revalidate-spec]'); if (recover && !recover.disabled) { reviewAction('revalidate_spec', { attemptId: recover.dataset.revalidateSpec }).then(() => toast('已免费重新校验，请核对并确认规格')).catch(error => showError(error.message)); return; }
  const recoverEngineering = event.target.closest('[data-revalidate-engineering]'); if (recoverEngineering && !recoverEngineering.disabled) { reviewAction('revalidate_engineering', {}).then(() => toast('已重新校验保存的工程草案，正在继续架构与任务阶段')).catch(error => showError(error.message)); return; }
  const localEngineering = event.target.closest('[data-use-local-engineering]'); if (localEngineering && !localEngineering.disabled) { reviewAction('use_local_engineering', {}).then(() => toast('已改用本地规则生成架构与任务，未调用模型；请继续核对计划')).catch(error => showError(error.message)); return; }
  const retry = event.target.closest('[data-retry]'); if (retry && !retry.disabled) runAction('retry', retry.dataset.retry);
  if (event.target.closest('#toggle-raw')) { state.raw = !state.raw; renderRecords(); }
});
$('.tabs').addEventListener('keydown', (event) => {
  const tabs = $$('[data-tab]'); let index = tabs.indexOf(document.activeElement); if (index < 0) return;
  if (event.key === 'ArrowRight') index = (index + 1) % tabs.length; else if (event.key === 'ArrowLeft') index = (index + tabs.length - 1) % tabs.length; else if (event.key === 'Home') index = 0; else if (event.key === 'End') index = tabs.length - 1; else return;
  event.preventDefault(); state.tab = tabs[index].dataset.tab; renderRecords(); tabs[index].focus();
});
for (const type of ['dragenter', 'dragover']) $('#drop-zone').addEventListener(type, (event) => { event.preventDefault(); $('#drop-zone').classList.add('drag-over'); });
$('#drop-zone').addEventListener('dragleave', () => $('#drop-zone').classList.remove('drag-over'));
$('#drop-zone').addEventListener('drop', (event) => { event.preventDefault(); $('#drop-zone').classList.remove('drag-over'); importFile(event.dataTransfer.files[0]); });
for (const type of ['dragover', 'drop']) window.addEventListener(type, (event) => { if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault(); });

function addressedRun() {
  const params = new URLSearchParams(window.location.search);
  const safeId = value => /^[\w-]{1,128}$/u.test(value || '') ? value : null;
  const view = params.get('view');
  return { projectId: safeId(params.get('project')), runId: safeId(params.get('run')),
    view: view === 'overview' ? 'source' : view === 'details' ? 'plan' : WORKSPACE_VIEWS.includes(view) ? view : null };
}

function teamUrl({ projectId, runId, view }) {
  if (!projectId) return '/team.html';
  const query = new URLSearchParams({ project: projectId });
  if (runId) query.set('run', runId);
  if (view) query.set('view', view);
  return '/team.html?' + query;
}

async function initialize() {
  if (state.busy) return;
  const destination = addressedRun();
  clearError();
  renderAll();
  try {
    const { model, ...health } = await api('/api/health'); state.health = { ...health, model };
    if (health.teamAccess?.enabled) {
      const session = await api('/api/team/session');
      if (!session.user) {
        window.location.replace(teamUrl(destination));
        return;
      }
      state.actorRole = session.user.role;
      $('#team-link').hidden = false; $('#team-link').textContent = `${session.user.name}（${({ owner: '负责人', reviewer: '评审者', observer: '观察者' })[session.user.role] || '账号'}）`;
      $('#team-link').title = $('#team-link').textContent;
    } else $('#team-link').hidden = true;
    const { projects } = await api('/api/projects'); state.projects = projects;
    syncExecutionPanel();
    $('#connection-status').className = 'connection-status connected'; $('#connection-status').innerHTML = '<span></span>服务已连接';
    const modelOption = $('#mode-select option[value=model]'); modelOption.disabled = !model?.configured; modelOption.textContent = model?.configured ? `模型模式（${model.model || '已配置'}）` : '模型模式（未配置）';
    renderProjects();
    if (projects.length && !state.project) {
      let selection;
      try { selection = JSON.parse(sessionStorage.getItem('taskflow-selection')); } catch { /* Start with the most recently updated project. */ }
      const addressed = projects.find(item => item.id === destination.projectId);
      const project = addressed || projects.find(item => item.id === selection?.projectId) || projects[0];
      await selectProject(project.id, { runId: addressed ? destination.runId : selection?.runId, selection, fromSession: !addressed });
      if (destination.view && (!destination.projectId || addressed) && state.project?.id === project.id) {
        workspaceLayout.show(destination.view);
        if (destination.view === 'plan' && location.hash === '#specification-meeting-module' &&
          (!destination.runId || state.run?.id === destination.runId) && !$('#specification-meeting-module').hidden) {
          focusPlanningReview(true, true);
        }
      }
      if (destination.projectId && (!addressed || destination.runId && state.run?.id !== destination.runId)) {
        showError(new Error('链接指定的项目或运行当前不可用，已显示可访问的记录。'));
      }
    }
    else if (state.project) {
      const selectedRun = state.run?.id;
      await selectProject(state.project.id, { runId: selectedRun });
    }
  } catch (error) { $('#connection-status').className = 'connection-status disconnected'; $('#connection-status').innerHTML = '<span></span>服务未连接'; showError(new Error(`无法连接本地服务。请确认项目已启动，然后点击右上角刷新。${error.message ? `（${error.message}）` : ''}`)); }
}
$('#mode-select').addEventListener('change', renderControls);
$('#refresh-button').addEventListener('click', initialize);
initialize();
