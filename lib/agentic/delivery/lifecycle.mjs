import { randomUUID } from 'node:crypto';
import {
  AGENTIC_WORKFLOW_TEMPLATES,
  createStandardStages,
  normalizeWorkflowTemplate,
  updateStageStatus,
} from '../planning.mjs';
import { createInitialNodeTraces } from '../context.mjs';
import { MAX_PRD_REVISIONS, STAGE_MAP, appendEvent, hash } from './service-state.mjs';
import { executeDeliveryTask } from './lifecycle-runner.mjs';

function buildInitialRunRecord(params, project, runId, now) {
  const {
    projectId, requirements, workflowTemplate, workflowGraph = null,
    workflowVersionId = null, workflowVersionTag = null, requirePrdApproval = false,
    expectedSourceRevision, expectedSourceGeneration, iterationFeedback = null, parentRunId = null,
  } = params;
  const templateMeta = AGENTIC_WORKFLOW_TEMPLATES[workflowTemplate];
  const prdGate = Boolean(requirePrdApproval);
  const stages = createStandardStages(now);
  updateStageStatus(stages, 'spec', 'running', now);
  const initialApproval = prdGate
    ? {
      required: true, status: 'pending', round: 1, revisionCount: 0,
      maxRevisions: MAX_PRD_REVISIONS, prdHash: null, approvedAt: null, approvedBy: null, note: null, history: [],
    }
    : null;
  const startPhase = prdGate || workflowTemplate === 'standard' ? 'meeting' : 'spec';
  return {
    id: runId,
    projectId,
    mode: 'model',
    workflowVersion: 2,
    workflowTemplate,
    ...(workflowVersionId ? { workflowVersionId } : {}),
    ...(workflowVersionTag ? { workflowVersionTag } : {}),
    ...(workflowGraph ? { workflowGraph } : {}),
    requirePrdApproval: prdGate,
    dependencyExecution: true,
    status: 'running',
    sourceRevision: expectedSourceRevision ?? project.currentSourceRevision ?? hash(requirements),
    sourceGeneration: Number.isSafeInteger(expectedSourceGeneration)
      ? expectedSourceGeneration
      : (project.sourceGeneration ?? 0),
    ...(parentRunId ? { parentRunId } : {}),
    ...(iterationFeedback ? { iterationFeedback } : {}),
    createdAt: now,
    updatedAt: now,
    stages,
    nodeTraces: createInitialNodeTraces(now),
    artifacts: [],
    tasks: [],
    decisions: [],
    events: [{
      sequence: 1,
      time: now,
      level: 'info',
      stageId: 'intake',
      message: iterationFeedback
        ? `已启动「${templateMeta.label}」增量修改迭代（基于运行 ${String(parentRunId || '').slice(0, 8)}）：${iterationFeedback.slice(0, 120)}`
        : `已启动「${templateMeta.label}」${prdGate ? '（已开启 PRD 人工确认门禁）' : ''}，绑定当前需求快照。`,
    }],
    approvals: { prd: null, spec: null, plan: null },
    ...(initialApproval ? { prdApproval: initialApproval } : {}),
    automaticDelivery: {
      engine: 'agentic',
      workflowTemplate,
      requirePrdApproval: prdGate,
      ...(initialApproval ? { prdApproval: initialApproval } : {}),
      ...(parentRunId ? { parentRunId } : {}),
      ...(iterationFeedback ? { iterationFeedback } : {}),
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
    },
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

  executeDeliveryTask(state, {
    projectId: params.projectId,
    runId,
    requirements: params.requirements,
    workflowTemplate: params.workflowTemplate,
    workflowGraph: params.workflowGraph ?? null,
    requirePrdApproval: Boolean(params.requirePrdApproval),
    initialFiles: params.initialFiles ?? [],
    iterationFeedback: params.iterationFeedback ?? null,
    parentRunId: params.parentRunId ?? null,
  });
  return state.store.getRun(params.projectId, runId).run;
}

function buildPhaseLabel(ad, workflowTemplate) {
  return {
    meeting: '多角色需求评审会议进行中（产品 / 架构 / 测试三席并发讨论 + 主持人收敛 PRD）…',
    awaiting_prd_approval: '多角色需求会议已收敛 PRD 基线，暂停等待人工确认或提出修订意见。',
    spec: '正在基于 PRD 基线生成结构化设计规格…',
    planning: workflowTemplate === 'standard' ? 'PM Agent 正在拆解开发任务并生成编排 DAG（作业2）…' : '正在整理基础任务视图…',
    design_review: '正在执行前置设计评审、测试计划左移（Test Matrix）与 RMMM 风险评估…',
    coding: '正在按 PM 任务编排执行工具循环编码与自检…',
    coding_turn: `正在编码与自检（第 ${ad.progress?.attempt ?? 1} 轮 · Turn ${ad.progress?.turn ?? 1}）…`,
    self_check: '正在执行沙盒测试与无头 Edge 双视口冒烟自检…',
    acceptance: '正在启动独立验收…',
    generate_tests: '正在生成独立 HTTP 与 Edge 测试脚本…',
    execute_tests: '正在执行独立 HTTP、SQLite 重启与桌面/窄屏 Edge 验收…',
    independent_review: '正在执行独立代码审查与三分类路由…',
    sealing: '正在封存含规格/任务/证据的交付 ZIP…',
    verifying_archive: '正在干净目录解包复验 ZIP（npm start + 独立脚本）…',
    completed: '已完成规格、任务编排、独立验收与干净目录 ZIP 复验，可下载正式源码。',
    interrupted: ad.error || '上次运行因服务重启中断。',
  };
}

/**
 * Create run lifecycle methods (init, readiness, start, status, stop, shutdown).
 * @param {Object} state
 */
export function createLifecycleHandlers(state) {
  const status = async (_project, run, { mayStop = true } = {}) => {
    const ad = run.automaticDelivery ?? {};
    const currentStatus = ad.status ?? 'unknown';
    const phase = ad.phase ?? null;
    const workflowTemplate = normalizeWorkflowTemplate(ad.workflowTemplate ?? run.workflowTemplate);
    const canRequestStop = Boolean(mayStop && (state.activeRuns.has(run.id) || currentStatus === 'awaiting_prd_approval'));
    const downloadAvailable = Boolean(
      currentStatus === 'completed'
      && ad.delivery?.sha256
      && (!ad.releaseVerification || ad.releaseVerification.status === 'checks_passed'),
    );
    const canRetryArchiveVerification = Boolean(
      mayStop && !state.activeRuns.has(run.id) && currentStatus === 'failed'
      && phase === 'verifying_archive' && ad.delivery?.sha256,
    );
    const phaseLabel = buildPhaseLabel(ad, workflowTemplate);
    const message = currentStatus === 'failed'
      ? (ad.error || 'Agentic 自动交付失败。')
      : currentStatus === 'stopped'
        ? '已停止 Agentic 自动交付。'
        : (phaseLabel[phase] || phaseLabel[currentStatus] || '正在推进 SE 自动交付工作流…');
    return {
      enabled: true, engine: 'agentic', workflowTemplate,
      requirePrdApproval: Boolean(ad.requirePrdApproval ?? run.requirePrdApproval),
      prdApproval: ad.prdApproval ?? run.prdApproval ?? null,
      meeting: ad.meeting ?? null,
      runId: run.id, status: currentStatus,
      stage: STAGE_MAP[phase] ?? (currentStatus === 'completed' ? 'delivery' : 'source'),
      phase, message,
      progress: ad.progress ?? null, spec: ad.spec ?? run.spec ?? null,
      schedule: run.schedule ?? null, rtm: run.rtm ?? null,
      integrationReport: run.integrationReport ?? null, psp: run.psp ?? null,
      taskStatuses: run.taskStatuses ?? null, layerCommits: run.layerCommits ?? [],
      taskCount: Array.isArray(run.tasks) ? run.tasks.length : 0,
      specRevision: run.specRevision ?? null, planRevision: run.planRevision ?? null,
      nodeTraces: run.nodeTraces ?? null, attempts: ad.attempts ?? [],
      usage: ad.usage ?? null, delivery: ad.delivery ?? null,
      releaseVerification: ad.releaseVerification ?? null,
      durationMs: ad.durationMs ?? null, error: ad.error ?? null,
      mayStop: canRequestStop, canRequestStop, canRetryArchiveVerification,
      downloadReady: downloadAvailable, downloadAvailable, previewAvailable: downloadAvailable,
      preview: state.previews.serialize(run.id), manifestAvailable: downloadAvailable,
      canIterate: Boolean(mayStop && downloadAvailable && !state.activeRuns.has(run.id)),
      parentRunId: ad.parentRunId ?? run.parentRunId ?? null,
      iterationFeedback: ad.iterationFeedback ?? run.iterationFeedback ?? null,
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
          run.status = 'failed';
          run.updatedAt = now;
          run.automaticDelivery.status = 'interrupted';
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
      const automatic = input?.automaticDelivery;
      if (!automatic || typeof automatic !== 'object' || automatic.modelUsageConfirmed !== true) {
        throw Object.assign(new Error('启动自动交付需要明确确认模型调用授权（modelUsageConfirmed: true）。'), { status: 400 });
      }
      const workflowTemplate = normalizeWorkflowTemplate(automatic.workflowTemplate);
      const project = state.store.get(projectId);
      const rawSource = project.source?.content ?? project.source?.text;
      const requirements = typeof rawSource === 'string' && rawSource.trim() ? rawSource : '';
      if (!requirements) {
        throw Object.assign(new Error('项目缺少需求正文，无法启动自动交付。'), { status: 400 });
      }
      return launchAgenticRun(state, {
        projectId, requirements, workflowTemplate,
        workflowGraph: input.workflowGraph ?? null,
        workflowVersionId: input.workflowVersionId ?? null,
        workflowVersionTag: input.workflowVersionTag ?? null,
        requirePrdApproval: Boolean(automatic.requirePrdApproval ?? input.requirePrdApproval),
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
