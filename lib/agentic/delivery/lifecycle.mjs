import { canDownloadDelivery } from './release-policy.mjs';
import { storedEvidenceAvailable } from '../workflow/evidence-policy.mjs';
import { NODE_EVIDENCE_VERSION } from '../workflow/node-evidence.mjs';
import { randomUUID } from 'node:crypto';
import {
  AGENTIC_WORKFLOW_TEMPLATES,
  createStandardStages,
  normalizeWorkflowTemplate,
  updateStageStatus,
} from '../planning.mjs';
import { createInitialNodeTraces } from '../context.mjs';
import { validateWorkflowGraph } from '../workflow-validator.mjs';
import { computeWorkflowGraphHash } from './approval-guard.mjs';
import { MAX_PRD_REVISIONS, STAGE_MAP, appendEvent, hash } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';
import { normalizeAppProfile, resolveProjectProfile } from '../../stacks/registry.mjs';
import { normalizeStagePolicy } from '../../core/stage-policy.mjs';
import { approvedStageSeed, stageRequirements } from './stage-control.mjs';
import { normalizePreparationMode } from '../workflow/strategy.mjs';

function createInitialPrdApproval(prdGate) {
  if (!prdGate) return null;
  return {
    required: true, status: 'pending', round: 1, revisionCount: 0,
    maxRevisions: MAX_PRD_REVISIONS, prdHash: null, approvedAt: null, approvedBy: null, note: null, history: [],
  };
}

function buildOptionalRunFields(params, initialApproval) {
  const extra = {};
  if (params.modelSelection) extra.modelSelection = params.modelSelection;
  if (params.assistantLink) extra.assistantLink = params.assistantLink;
  if (params.preparationMode) extra.preparationMode = params.preparationMode;
  if (params.stagePolicy) extra.stagePolicy = params.stagePolicy;
  if (params.workflowVersionId) extra.workflowVersionId = params.workflowVersionId;
  if (params.workflowVersionTag) extra.workflowVersionTag = params.workflowVersionTag;
  if (params.workflowGraph) {
    extra.workflowGraph = params.workflowGraph;
    extra.workflowGraphHash = computeWorkflowGraphHash(params.workflowGraph);
  }
  if (params.parentRunId) extra.parentRunId = params.parentRunId;
  if (params.previousDeliveryCommit) extra.previousDeliveryCommit = params.previousDeliveryCommit;
  if (params.iterationFeedback) extra.iterationFeedback = params.iterationFeedback;
  if (params.maxParallelDevs !== undefined && params.maxParallelDevs !== null) extra.maxParallelDevs = params.maxParallelDevs;
  if (initialApproval) extra.prdApproval = initialApproval;
  return extra;
}

function createInitialGraphTraces(workflowGraph, now) {
  const traces = createInitialNodeTraces(now);
  for (const node of workflowGraph?.nodes ?? []) {
    if (!node?.id || traces[node.id]) continue;
    traces[node.id] = {
      nodeId: node.id,
      title: node.title || node.id,
      agentRole: node.kind === 'human_gate' ? '人工审批门禁' : 'Agent',
      mode: node.kind === 'human_gate' ? 'human_gate' : 'single_agent',
      status: 'pending',
      attempt: 0,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      summary: '',
      inputContext: null,
      promptsSent: [],
      handoffToNext: null,
      logs: [],
      artifacts: [],
      testSuite: null,
      reviewSeats: null,
      meetingAudit: null,
    };
  }
  return traces;
}

function resolveSourceMetadata(params, project) {
  return {
    sourceRevision: params.expectedSourceRevision ?? project.currentSourceRevision ?? hash(params.requirements),
    sourceGeneration: Number.isSafeInteger(params.expectedSourceGeneration)
      ? params.expectedSourceGeneration
      : (project.sourceGeneration ?? 0),
  };
}

function buildInitialIntakeMessage(templateMeta, prdGate, iterationFeedback, parentRunId) {
  if (iterationFeedback) {
    return `已启动「${templateMeta.label}」增量修改迭代（基于运行 ${String(parentRunId || '').slice(0, 8)}）：${iterationFeedback.slice(0, 120)}`;
  }
  return `已启动「${templateMeta.label}」${prdGate ? '（已开启 PRD 人工确认门禁）' : ''}，绑定当前需求快照。`;
}

function buildAutomaticDeliveryState({
  workflowTemplate, prdGate, initialApproval, parentRunId, previousDeliveryCommit, iterationFeedback, now,
}) {
  const startPhase = prdGate || workflowTemplate === 'standard' ? 'meeting' : 'spec';
  const optional = {};
  if (initialApproval) optional.prdApproval = initialApproval;
  if (parentRunId) optional.parentRunId = parentRunId;
  if (previousDeliveryCommit) optional.previousDeliveryCommit = previousDeliveryCommit;
  if (iterationFeedback) optional.iterationFeedback = iterationFeedback;
  return {
    engine: 'agentic',
    workflowTemplate,
    requirePrdApproval: prdGate,
    ...optional,
    status: 'running',
    phase: startPhase,
    progress: {
      phase: startPhase,
      workflowTemplate,
      message: iterationFeedback ? '正在结合用户修改意见更新需求与设计规格…' : '正在启动需求评审与设计规格阶段…',
    },
    attempts: [],
    usage: { calls: 0, inputTokens: 0, outputTokens: 0, unknownUsageCalls: 0, totalDurationMs: 0, byRole: {} },
    delivery: null,
    releaseVerification: null,
    error: null,
    startedAt: now,
    updatedAt: now,
  };
}

function buildInitialRunRecord(params, project, runId, now) {
  const { projectId, workflowTemplate } = params;
  const templateMeta = AGENTIC_WORKFLOW_TEMPLATES[workflowTemplate];
  const prdGate = Boolean(params.requirePrdApproval);
  const stages = createStandardStages(now);
  updateStageStatus(stages, 'spec', 'running', now);
  const initialApproval = createInitialPrdApproval(prdGate);
  const { sourceRevision, sourceGeneration } = resolveSourceMetadata(params, project);
  const appProfile = normalizeAppProfile(params.appProfile ?? project.appProfile ?? null);
  return {
    id: runId,
    nodeEvidenceVersion: NODE_EVIDENCE_VERSION,
    projectId,
    appProfile,
    mode: 'model',
    workflowVersion: 2,
    workflowTemplate,
    requirePrdApproval: prdGate,
    dependencyExecution: true,
    status: 'running',
    sourceRevision,
    sourceGeneration,
    createdAt: now,
    updatedAt: now,
    stages,
    nodeTraces: createInitialGraphTraces(params.workflowGraph, now),
    artifacts: [],
    tasks: [],
    decisions: [],
    events: [{
      sequence: 1,
      time: now,
      level: 'info',
      stageId: 'intake',
      message: buildInitialIntakeMessage(templateMeta, prdGate, params.iterationFeedback, params.parentRunId),
    }],
    approvals: { prd: null, spec: null, plan: null },
    gateApprovals: [],
    ...buildOptionalRunFields(params, initialApproval),
    automaticDelivery: buildAutomaticDeliveryState({
      workflowTemplate,
      prdGate,
      initialApproval,
      parentRunId: params.parentRunId,
      previousDeliveryCommit: params.previousDeliveryCommit,
      iterationFeedback: params.iterationFeedback,
      now,
    }),
  };
}

export async function launchAgenticRun(state, params) {
  const project = state.store.get(params.projectId);
  const runId = randomUUID();
  const now = new Date().toISOString();
  const initialRun = buildInitialRunRecord(params, project, runId, now);
  project.runs.push(initialRun);
  project.updatedAt = now;
  await state.store.save(project);

  const workflowGraphHash = computeWorkflowGraphHash(params.workflowGraph);
  const appProfile = normalizeAppProfile(params.appProfile ?? project.appProfile ?? null);
  executeDeliveryTask(state, {
    projectId: params.projectId,
    runId,
    appProfile,
    requirements: params.requirements,
    workflowTemplate: params.workflowTemplate,
    workflowGraph: params.workflowGraph ?? null,
    workflowGraphHash,
    workflowVersionId: params.workflowVersionId ?? null,
    workflowVersionTag: params.workflowVersionTag ?? null,
    gateApprovals: [],
    requirePrdApproval: Boolean(params.requirePrdApproval),
    ...(params.adaptive !== undefined ? { adaptive: params.adaptive } : {}),
    ...(params.preparationMode ? { preparationMode: params.preparationMode } : {}),
    maxParallelDevs: params.maxParallelDevs ?? null,
    initialFiles: params.initialFiles ?? [],
    stageSeed: params.stageSeed ?? null,
    iterationFeedback: params.iterationFeedback ?? null,
    parentRunId: params.parentRunId ?? null,
    previousDeliveryCommit: params.previousDeliveryCommit ?? null,
  });
  return state.store.getRun(params.projectId, runId).run;
}

function buildPhaseLabel(ad, workflowTemplate) {
  return {
    meeting: '多角色需求评审会议进行中（产品 / 架构 / 测试三席并发讨论 + 主持人收敛 PRD）…',
    awaiting_prd_approval: '多角色需求会议已收敛 PRD 基线，暂停等待人工确认或提出修订意见。',
    awaiting_human: '已到达人工审批门禁，暂停等待人工确认或提出修订意见。',
    paused: '已在安全检查点暂停并保存断点，可随时恢复执行。',
    spec: '正在基于 PRD 基线生成结构化设计规格…',
    planning: workflowTemplate === 'standard' ? '正在拆解开发任务、梳理依赖和预计工期…' : '正在整理基础任务视图…',
    design_review: '正在检查任务覆盖、测试计划和交付风险…',
    coding: '正在按 PM 任务编排执行工具循环编码与自检…',
    coding_turn: `正在编码与自检（第 ${ad.progress?.attempt ?? 1} 轮 · Turn ${ad.progress?.turn ?? 1}）…`,
    self_check: '正在执行沙盒测试与无头 Edge 桌面冒烟自检…',
    acceptance: '正在启动独立验收…',
    generate_tests: '正在编写独立接口用例…',
    execute_tests: '正在验证接口、数据状态与重启持久性…',
    playwright_agents: 'Playwright 正在探索页面、编写并试跑浏览器场景…',
    execute_browser: '正在用 Edge 执行完整的端到端场景…',
    independent_review: '正在执行独立代码审查与三分类路由…',
    sealing: '正在封存含规格/任务/证据的交付 ZIP…',
    verifying_archive: '正在干净目录解包复验 ZIP（npm start + 独立脚本）…',
    completed: '已完成规格、任务编排、独立验收与干净目录 ZIP 复验，可下载正式源码。',
    interrupted: ad.error || '上次运行因服务重启中断。',
  };
}

async function computeStatusFlags(state, run, ad, currentStatus, phase, mayStop) {
  const isActive = state.activeRuns.has(run.id);
  const canRequestStop = Boolean(mayStop && (isActive || currentStatus === 'awaiting_prd_approval'));
  const downloadAvailable = canDownloadDelivery(run) && await storedEvidenceAvailable(run, state.store);
  const canRetryArchiveVerification = Boolean(
    mayStop && !isActive && currentStatus === 'failed'
    && phase === 'verifying_archive' && ad.delivery?.sha256,
  );
  const canIterate = Boolean(mayStop && downloadAvailable && !isActive);
  return { canRequestStop, downloadAvailable, canRetryArchiveVerification, canIterate };
}

function resolveStatusMessage(currentStatus, phase, ad, workflowTemplate) {
  if (currentStatus === 'failed') return ad.error || 'Agentic 自动交付失败。';
  if (currentStatus === 'stopped') return '已停止 Agentic 自动交付。';
  const phaseLabel = buildPhaseLabel(ad, workflowTemplate);
  return phaseLabel[phase] || phaseLabel[currentStatus] || '正在推进 SE 自动交付工作流…';
}

function buildStatusReportFields(run, ad) {
  return {
    rtm: run.rtm ?? null,
    integrationReport: run.integrationReport ?? null,
    psp: run.psp ?? null,
    deliverySummary: run.deliverySummary ?? null,
    contextTelemetry: run.contextTelemetry ?? ad.contextTelemetry ?? null,
  };
}

function buildStatusRunFields(run, ad) {
  return {
    progress: ad.progress ?? null,
    spec: ad.spec ?? run.spec ?? null,
    schedule: run.schedule ?? null,
    ...buildStatusReportFields(run, ad),
    taskStatuses: run.taskStatuses ?? null,
    layerCommits: run.layerCommits ?? [],
    taskCount: Array.isArray(run.tasks) ? run.tasks.length : 0,
    specRevision: run.specRevision ?? null,
    planRevision: run.planRevision ?? null,
    nodeEvidenceVersion: run.nodeEvidenceVersion ?? null,
    nodeTraces: run.nodeTraces ?? null,
  };
}

function buildStatusLineageFields(ad, run) {
  return {
    parentRunId: ad.parentRunId ?? run.parentRunId ?? null,
    previousDeliveryCommit: ad.previousDeliveryCommit ?? run.previousDeliveryCommit ?? null,
    iterationFeedback: ad.iterationFeedback ?? run.iterationFeedback ?? null,
  };
}

function buildStatusDeliveryFields(ad, run) {
  return {
    requirePrdApproval: Boolean(ad.requirePrdApproval ?? run.requirePrdApproval),
    prdApproval: ad.prdApproval ?? run.prdApproval ?? null,
    meeting: ad.meeting ?? null,
    attempts: ad.attempts ?? [],
    usage: ad.usage ?? null,
    delivery: ad.delivery ?? null,
    releaseVerification: ad.releaseVerification ?? null,
    durationMs: ad.durationMs ?? null,
    error: ad.error ?? null,
    ...buildStatusLineageFields(ad, run),
  };
}

function validateStartRequest(input) {
  const automatic = input?.automaticDelivery;
  if (!automatic || typeof automatic !== 'object' || automatic.modelUsageConfirmed !== true) {
    throw Object.assign(new Error('启动自动交付需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
  }
  return automatic;
}

function resolveProjectRequirements(project) {
  const rawSource = project.source?.content ?? project.source?.text;
  const requirements = typeof rawSource === 'string' && rawSource.trim() ? rawSource : '';
  if (!requirements) {
    throw Object.assign(new Error('项目缺少需求正文，无法启动自动交付。'), { status: 400 });
  }
  return requirements;
}

/**
 * Create run lifecycle methods (init, readiness, start, status, stop, shutdown).
 * @param {Object} state
 */
function optionalAdaptive(automatic, input) {
  const out = {};
  if (automatic.adaptive !== undefined || input.adaptive !== undefined) {
    out.adaptive = Boolean(automatic.adaptive ?? input.adaptive);
  }
  const prep = normalizePreparationMode(automatic.preparationMode ?? input.preparationMode);
  if (prep) out.preparationMode = prep;
  return out;
}

function validateOptionalGraph(workflowGraph) {
  if (!workflowGraph) return;
  const validation = validateWorkflowGraph(workflowGraph);
  if (!validation.valid) {
    const detail = validation.issues.filter(i => i.level === 'error').map(i => i.message).join('；');
    throw Object.assign(
      new Error(`工作流图静态校验未通过，拒绝启动：${detail || '存在无效配置。'}`),
      { status: 422, validation },
    );
  }
}

function approvedStagePolicy(automatic, workflowTemplate, input, project) {
  const stagePolicy = normalizeStagePolicy(automatic.stagePolicy);
  if (stagePolicy?.origin && !automatic.requirePrdApproval)
    throw Object.assign(new Error('变更范围后需要重新确认需求文档。'), { status: 422 });
  if (stagePolicy && (workflowTemplate !== 'standard' || input.workflowGraph || !resolveProjectProfile(project.appProfile).isLegacyNodeWeb)) {
    throw Object.assign(new Error('分阶段研发仅支持新建标准 Node Web 项目，不能与自定义图或其他技术栈混用。'), { status: 422 });
  }
  return stagePolicy;
}

import {historicalUsageView} from '../usage-history.mjs';

export function createLifecycleHandlers(state) {
  const status = async (_project, run, { mayStop = true } = {}) => {
    const active = state.activeRuns.get(run.id);
    if (active?.settling) await active.promise;
    run=await historicalUsageView(run,state.store);
    const ad = run.automaticDelivery ?? {};
    const currentStatus = ad.status ?? 'unknown';
    const phase = ad.phase ?? null;
    const workflowTemplate = normalizeWorkflowTemplate(ad.workflowTemplate ?? run.workflowTemplate);
    const flags = await computeStatusFlags(state, run, ad, currentStatus, phase, mayStop);
    const message = currentStatus === 'completed' && run.nodeEvidenceVersion && !flags.downloadAvailable
      ? '执行已结束，当前验收依据或交付复验不完整，暂不可下载。'
      : resolveStatusMessage(currentStatus, phase, ad, workflowTemplate);
    return {
      enabled: true, engine: 'agentic', workflowTemplate,
      runId: run.id, status: currentStatus,
      stage: STAGE_MAP[phase] ?? (currentStatus === 'completed' ? 'delivery' : 'source'),
      phase, message,
      ...buildStatusRunFields(run, ad),
      ...buildStatusDeliveryFields(ad, run),
      mayStop: flags.canRequestStop,
      canRequestStop: flags.canRequestStop,
      canRetryArchiveVerification: flags.canRetryArchiveVerification,
      downloadReady: flags.downloadAvailable,
      downloadAvailable: flags.downloadAvailable,
      previewAvailable: flags.downloadAvailable,
      preview: state.previews.serialize(run.id),
      manifestAvailable: flags.downloadAvailable,
      canIterate: flags.canIterate,
    };
  };

  return {
    async init() {
      for (const project of state.store.projects.values()) {
        let changed = false;
        for (const run of project.runs) {
          if (run.automaticDelivery?.engine !== 'agentic') continue;
          if (!['running', 'stopping'].includes(run.automaticDelivery.status)) continue;
          const now = new Date().toISOString();
          const recoverable = run.coordination?.status === 'running' && run.automaticDelivery.status !== 'stopping';
          run.status = recoverable ? 'interrupted_recoverable' : 'failed';
          run.updatedAt = now;
          run.automaticDelivery.status = recoverable ? 'interrupted_recoverable' : 'interrupted';
          run.automaticDelivery.phase = 'interrupted';
          run.automaticDelivery.error = '上次运行因服务重启中断。';
          run.automaticDelivery.updatedAt = now;
          appendEvent(run, { level: 'warn', stageId: 'export', message: '服务重启，当前自动交付已标记为中断。', time: now });
          project.updatedAt = now;
          changed = true;
        }
        if (changed) await state.store.save(project);
      }
    },

    readiness() {
      let configured = false;
      try { state.resolveLlm('coding'); configured = true; } catch { configured = false; }
      return {
        engine: 'agentic',
        ready: configured && (!state.useSandbox || Boolean(state.executable)),
        modelConfigured: configured,
        sandboxConfigured: Boolean(state.executable),
        budget: state.budget,
        workflowTemplates: Object.values(AGENTIC_WORKFLOW_TEMPLATES),
      };
    },

    async start(projectId, input = {}, _subject = null) {
      const automatic = validateStartRequest(input);
      const workflowTemplate = normalizeWorkflowTemplate(automatic.workflowTemplate);
      const project = state.store.get(projectId);
      const requirements = resolveProjectRequirements(project);
      const stagePolicy = approvedStagePolicy(automatic, workflowTemplate, input, project);
      validateOptionalGraph(input.workflowGraph);
      const stageSeed = stagePolicy?.origin ? await approvedStageSeed(state, projectId, stagePolicy.origin) : null;
      const updatedGoal = stageRequirements(requirements, stageSeed);
      return launchAgenticRun(state, {
        projectId, requirements: updatedGoal, workflowTemplate, stagePolicy, stageSeed, modelSelection: input.modelSelection,
        assistantLink: input.assistantLink,
        workflowGraph: input.workflowGraph ?? null,
        workflowVersionId: input.workflowVersionId ?? null,
        workflowVersionTag: input.workflowVersionTag ?? null,
        requirePrdApproval: Boolean(automatic.requirePrdApproval ?? input.requirePrdApproval),
        ...optionalAdaptive(automatic, input),
        maxParallelDevs: automatic.maxParallelDevs ?? input.maxParallelDevs ?? null,
        expectedSourceRevision: input.expectedSourceRevision,
        expectedSourceGeneration: input.expectedSourceGeneration,
      });
    },

    status,

    async stop(projectId, runId) {
      const active = state.activeRuns.get(runId);
      if (active) {
        active.controller.abort(new Error('stopped_by_user'));
        await state.persistRunState(projectId, runId, { status: 'stopping', phase: 'stopping' });
      } else {
        const { run } = state.store.getRun(projectId, runId);
        if (run.automaticDelivery?.status === 'awaiting_prd_approval') {
          await state.persistRunState(projectId, runId, { status: 'stopped', phase: 'stopped', error: null }, (targetRun, ts) => {
            appendEvent(targetRun, { level: 'warn', stageId: 'spec', message: '用户在 PRD 待确认阶段停止了本次运行。', time: ts });
          });
        }
      }
      const { run } = state.store.getRun(projectId, runId);
      return status(null, run, { mayStop: false });
    },

    async shutdown() {
      for (const active of state.activeRuns.values()) {
        active.controller.abort(new Error('server_shutdown'));
      }
      await Promise.allSettled([
        ...[...state.activeRuns.values()].map(active => active.promise),
        ...state.inFlightTasks,
        state.previews.stopAll(),
      ]);
      await Promise.allSettled([...state.persistQueues.values()]);
    },
  };
}
