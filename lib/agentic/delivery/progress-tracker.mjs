import { updateStageStatus } from '../planning.mjs';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { appendEvent } from './service-state.mjs';

function resolveDisplayPhase(phase, workflowTemplate) {
  if (phase === 'meeting_ready') return 'spec';
  if (phase === 'spec_ready') return 'planning';
  if (phase === 'plan_ready') return workflowTemplate === 'standard' ? 'design_review' : 'coding';
  if (phase === 'design_review_ready') return 'coding';
  if (phase === 'attempt_settled') return 'acceptance';
  return phase;
}

function applySpecReadyMutation(run, progress, ts) {
  updateStageStatus(run.stages, 'spec', 'succeeded', ts);
  run.spec = progress.spec;
  run.specRevision = progress.specHash;
  run.specVersion = 1;
  if (run.workflowGraph?.nodes?.some(node => node.id === 'spec' && node.enabled !== false && node.requireHumanApproval)) {
    appendEvent(run, { level: 'info', stageId: 'spec', message: '设计规格已生成，等待人工核对。', time: ts });
    return;
  }
  run.approvals = {
    ...(run.approvals ?? {}),
    spec: { revision: progress.specHash, at: ts, feedback: '自动交付按单次授权自动确认设计规格' },
  };
  if (!Array.isArray(run.decisions)) run.decisions = [];
  run.decisions.push({ action: 'approve_spec', revision: progress.specHash, at: ts });
  if (Array.isArray(progress.artifacts)) run.artifacts = progress.artifacts;
  appendEvent(run, {
    level: 'success',
    stageId: 'spec',
    message: `设计规格已生成并自动确认：共 ${progress.spec?.requirements?.length ?? 0} 条需求条款。`,
    time: ts,
  });
}

function assignPlanArtifacts(run, progress) {
  run.tasks = progress.taskPlan?.tasks ?? [];
  if (progress.taskPlan?.strategy) run.automaticDelivery.strategy = progress.taskPlan.strategy;
  run.schedule = progress.schedule ?? progress.taskPlan?.schedule ?? null;
  run.planRevision = progress.taskPlan?.planRevision ?? null;
  run.planVersion = 1;
  run.engineeringPlan = progress.taskPlan?.architecture ?? null;
  run.review = progress.planReview ?? null;
  if (Array.isArray(progress.artifacts)) run.artifacts = progress.artifacts;
}

function planSource(plan) {
  if (plan?.source === 'adaptive') return '主 Agent 分工与依赖校验';
  return plan?.source === 'model' ? 'PM Agent 模型' : '基础规则';
}

function recordPlanApprovalEvents(run, progress, ts) {
  if (run.workflowGraph?.nodes?.some(node => node.id === 'planning' && node.enabled !== false && node.requireHumanApproval)) {
    appendEvent(run, { level: 'info', stageId: 'tasks', message: '任务计划已生成，等待人工核对。', time: ts });
    return;
  }
  run.approvals = {
    ...(run.approvals ?? {}),
    plan: {
      revision: run.planRevision,
      specRevision: run.specRevision,
      at: ts,
      feedback: '自动交付核对 DAG 无环且覆盖全部需求后自动确认计划',
    },
  };
  if (!Array.isArray(run.decisions)) run.decisions = [];
  run.decisions.push({ action: 'approve_plan', revision: run.planRevision, at: ts });
  appendEvent(run, {
    level: 'success',
    stageId: 'tasks',
    message: `PM 任务拆解与编排完成：共 ${run.tasks.length} 项任务（来源：${planSource(progress.taskPlan)}），覆盖全部需求。`,
    time: ts,
  });
  appendEvent(run, {
    level: progress.planReview?.passed ? 'success' : 'warn',
    stageId: 'review',
    message: progress.planReview?.summary || '计划核对完成。',
    time: ts,
  });
}

function applyPlanReadyMutation(run, progress, ts) {
  updateStageStatus(run.stages, 'architecture', 'succeeded', ts);
  updateStageStatus(run.stages, 'tasks', 'succeeded', ts);
  updateStageStatus(run.stages, 'review', progress.planReview?.passed ? 'succeeded' : 'failed', ts);
  assignPlanArtifacts(run, progress);
  recordPlanApprovalEvents(run, progress, ts);
}

function applyDesignReviewReadyMutation(run, progress, ts) {
  if (progress.taskPlan?.tasks) {
    run.tasks = progress.taskPlan.tasks;
    run.schedule = progress.schedule ?? progress.taskPlan.schedule ?? run.schedule;
    run.planRevision = progress.taskPlan.planRevision;
  }
  appendEvent(run, { level: 'success', stageId: 'review', message: progress.message || '前置设计评审完成，准予进入编码阶段。', time: ts });
}

function applyCodingStartMutation(run, progress, ts, { iterationFeedback }) {
  updateStageStatus(run.stages, 'export', 'running', ts);
  const attempt = progress.attempt ?? 1;
  const maxAttempts = progress.maxAttempts ?? 3;
  const suffix = iterationFeedback && attempt === 1 ? '（基于上一版交付源码增量修改）' : '';
  appendEvent(run, { level: 'info', stageId: 'export', message: `第 ${attempt}/${maxAttempts} 轮受控工具循环编码启动${suffix}。`, time: ts });
}

function applySelfCheckMutation(run, progress, ts) {
  const statusText = progress.ok ? '通过' : '未通过';
  const passed = progress.testsPassed ?? 0;
  const failed = progress.testsFailed ?? 0;
  appendEvent(run, {
    level: progress.ok ? 'success' : 'warn',
    stageId: 'export',
    message: `编码自检${statusText}：单测 ${passed} 通过 / ${failed} 失败，前端冒烟 HTTP ${progress.smokeStatus ?? '—'}。`,
    time: ts,
  });
}

function applyAttemptSettledMutation(run, progress, ts) {
  const rec = progress.attemptRecord;
  if (!rec) return;
  const httpPassed = rec.http?.passed ?? 0;
  const httpTotal = httpPassed + (rec.http?.failed ?? 0);
  const browserPassed = rec.browser?.passed ?? 0;
  const browserTotal = browserPassed + (rec.browser?.failed ?? 0);
  const blocking = rec.review?.openBlockingIssues ?? 0;
  appendEvent(run, {
    level: rec.routing === 'accepted' ? 'success' : 'warn',
    stageId: 'export',
    message: `第 ${progress.attempt ?? 1} 轮独立验收结算（${rec.routing}）：HTTP ${httpPassed}/${httpTotal}，Edge ${browserPassed}/${browserTotal}，代码审查阻塞 ${blocking} 项。`,
    time: ts,
  });
}

const PHASE_MUTATION_HANDLERS = {
  meeting: (run, progress, ts) => {
    appendEvent(run, { level: 'info', stageId: 'meeting', message: progress.message || '多角色需求讨论会议启动（产品 / 架构 / 测试三席并发提案 + 主持人收敛 PRD）。', time: ts });
  },
  meeting_ready: (run, progress, ts) => {
    appendEvent(run, { level: 'success', stageId: 'meeting', message: progress.message || '多角色需求讨论会议收敛完成，已生成会议纪要与 PRD 基线。', time: ts });
  },
  spec: (run, _progress, ts, { iterationFeedback }) => {
    updateStageStatus(run.stages, 'spec', 'running', ts);
    appendEvent(run, { level: 'info', stageId: 'spec', message: iterationFeedback ? '需求分析 Agent 正在合并用户增量意见并更新设计规格。' : '需求分析 Agent 开始生成设计规格（作业1）。', time: ts });
  },
  spec_ready: applySpecReadyMutation,
  planning: (run, _progress, ts, { workflowTemplate }) => {
    updateStageStatus(run.stages, 'architecture', 'running', ts);
    updateStageStatus(run.stages, 'tasks', 'running', ts);
    appendEvent(run, { level: 'info', stageId: 'tasks', message: workflowTemplate === 'standard' ? 'PM / 架构设计 Agent 开始拆解开发任务并编排 DAG（作业2）。' : '快速工作流：按设计规格生成基础任务编排视图。', time: ts });
  },
  plan_ready: applyPlanReadyMutation,
  design_review: (run, progress, ts) => {
    appendEvent(run, { level: 'info', stageId: 'review', message: progress.message || '前置设计评审启动（Checklist + 测试计划左移 + RMMM 风险登记册）。', time: ts });
  },
  design_review_ready: applyDesignReviewReadyMutation,
  coding: applyCodingStartMutation,
  self_check: applySelfCheckMutation,
  acceptance: (run, progress, ts) => {
    appendEvent(run, { level: 'info', stageId: 'export', message: `候选提交 ${String(progress.candidateCommit || '').slice(0, 8)} 已固定，启动独立脚本验收与代码审查。`, time: ts });
  },
  attempt_settled: applyAttemptSettledMutation,
  verifying_archive: (run, _progress, ts) => {
    appendEvent(run, { level: 'info', stageId: 'export', message: '正在干净目录解包复验交付 ZIP（npm start + 独立 HTTP/Edge 脚本）。', time: ts });
  },
};

function applyProgressPhaseMutation(run, progress, ts, taskCtx) {
  if (progress.nodeTraces) run.nodeTraces = progress.nodeTraces;
  if (Array.isArray(progress.artifacts) && progress.artifacts.length) run.artifacts = progress.artifacts;
  const handler = PHASE_MUTATION_HANDLERS[progress.phase];
  if (handler) handler(run, progress, ts, taskCtx);
}

function handleTransientProgressEvent(state, taskCtx, progress) {
  const { projectId, runId } = taskCtx;
  if (progress.phase === 'awaiting_prd_approval') {
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, 'meeting', { status: 'awaiting_prd_approval', message: 'PRD 待人工确认' });
    return true;
  }
  if (progress.phase === 'awaiting_human') {
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, progress.pendingHumanNodeId || null, {
      status: 'awaiting_human',
      pendingNodeId: progress.pendingHumanNodeId || null,
      message: progress.message || '等待人工审批确认',
    });
    return true;
  }
  if (progress.phase === 'paused') {
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.RUN_STATUS, progress.currentNodeId || null, {
      status: 'paused',
      message: progress.message || '已在安全检查点暂停',
    });
    return true;
  }
  return false;
}

/**
 * Translate delivery pipeline progress callbacks into SSE events and persisted run updates.
 * @param {Object} state
 * @param {Object} taskCtx
 * @param {Object} progress
 */
export function handleProgressEvent(state, taskCtx, progress) {
  const { projectId, runId, workflowTemplate } = taskCtx;
  if (handleTransientProgressEvent(state, taskCtx, progress)) return;
  if (progress.phase === 'model_reconnect') {
    // A transient transport event is not a new stage. Keep the active node.
    const message = '模型连接中断，正在原步骤重新连接。';
    state.applyRunMutation(projectId, runId, (run, ts) => {
      appendEvent(run, { level: 'warn', stageId: run.currentNodeId || 'export', message, time: ts });
    }).then(() => {
      state.emitSse(projectId, runId, SSE_EVENT_TYPES.NODE_LOG, null, { kind: 'model_reconnect', message });
    }).catch(() => {});
    return;
  }
  if (progress.phase === 'trace_update') {
    state.applyRunMutation(projectId, runId, run => {
      if (run.automaticDelivery && progress.usage) {
        applyDecisionTrace(run.automaticDelivery, progress);
        run.automaticDelivery.usage = progress.usage;
        run.automaticDelivery.durationMs = progress.durationMs ?? run.automaticDelivery.durationMs;
      }
      if (progress.nodeTraces) run.nodeTraces = progress.nodeTraces;
      if (Array.isArray(progress.artifacts) && progress.artifacts.length) run.artifacts = progress.artifacts;
    }, true).then(() => {
      state.emitSse(projectId, runId, SSE_EVENT_TYPES.NODE_LOG, null, { kind: 'trace_update', message: '节点白盒轨迹已更新' });
    }).catch(() => {});
    return;
  }
  if (progress.phase === 'task_status' && progress.taskStatuses) {
    state.applyRunMutation(projectId, runId, run => {
      run.taskStatuses = progress.taskStatuses;
    }).catch(() => {});
    return;
  }
  const compactProgress = {
    phase: progress.phase,
    workflowTemplate,
    attempt: progress.attempt,
    maxAttempts: progress.maxAttempts,
    turn: progress.turn,
    maxTurns: progress.maxTurns,
    ok: progress.ok,
    testsPassed: progress.testsPassed,
    testsFailed: progress.testsFailed,
    smokeStatus: progress.smokeStatus,
    candidateCommit: progress.candidateCommit,
    message: progress.message,
  };
  state.persistRunState(projectId, runId, {
    status: 'running',
    phase: resolveDisplayPhase(progress.phase, workflowTemplate),
    progress: compactProgress,
    ...(progress.spec ? { spec: progress.spec } : {}),
    ...(progress.attempts ? { attempts: progress.attempts } : {}),
    ...(progress.usage ? { usage: progress.usage } : {}),
  }, (run, ts) => applyProgressPhaseMutation(run, progress, ts, taskCtx)).then(() => {
    state.emitSse(projectId, runId, SSE_EVENT_TYPES.NODE_STATUS, progress.phase || null, {
      status: 'running',
      phase: progress.phase,
      message: progress.message || '',
    });
  }).catch(() => {});
}

function applyDecisionTrace(delivery, progress) {
  if (progress.strategy) delivery.strategy = progress.strategy;
  if (progress.windows) delivery.windows = progress.windows;
  if (progress.recoveries?.length) delivery.recoveries = progress.recoveries;
}
