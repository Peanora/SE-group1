import { nodeRequirements } from '../requirements-context.mjs';
import { generateStagePlan } from '../workflow/stage-plan.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import {
  analyzeParallelPlan,
  buildPlanReview,
  buildAdaptivePlan,
  computeCpmSchedule,
  generateCheckedTaskPlan,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderTasksMarkdown,
} from '../planning.mjs';
import { buildCoderUserPrompt } from '../prompts/coder.mjs';
import { computeEstimateDeviation } from '../schedule.mjs';
import { readEstimateDeviationHistory } from '../estimate-history.mjs';
import { assessScopeProfile } from '../spec/scope-profile.mjs';
import { isNodeEnabledInGraph } from '../workflow/node-registry.mjs';
import { emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';

function registerPlanningArtifacts(ctx) {
  if (ctx.taskPlan.stages?.length) {
    const { stages, tasks, planRevision } = ctx.taskPlan;
    ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'milestone-plan.json',
      title: '主管阶段图与派单约定', stageId: 'tasks', kind: 'json',
      content: jsonPretty({ planRevision, stages, tasks, policy: ctx.stagePolicy }) });
  }
  ctx.tracer.registerArtifact({
    nodeId: 'planning',
    name: 'architecture.md',
    title: '系统架构设计',
    stageId: 'architecture',
    kind: 'markdown',
    content: ctx.architectureMarkdown,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'planning',
    name: 'task.md',
    title: 'PM 开发任务拆解与编排',
    stageId: 'tasks',
    kind: 'markdown',
    content: ctx.tasksMarkdown,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'planning',
    name: 'schedule-plan.md',
    title: '项目估算（PERT）与关键路径计划（CPM）',
    stageId: 'tasks',
    kind: 'markdown',
    content: ctx.scheduleMarkdown,
  });
  ctx.tracer.registerArtifact({
    nodeId: 'planning',
    name: 'tasks.json',
    title: '任务 DAG 结构数据',
    stageId: 'tasks',
    kind: 'json',
    content: jsonPretty(ctx.taskPlan.tasks),
  });
  ctx.tracer.registerArtifact({
    nodeId: 'planning',
    name: 'review.json',
    title: '规格与任务覆盖核对',
    stageId: 'review',
    kind: 'json',
    content: jsonPretty(ctx.planReview),
  });
}

function hydrateCoderPreview(ctx) {
  ctx.coderUserPreview = buildCoderUserPrompt({
    requirements: nodeRequirements(ctx, 'planning'),
    spec: ctx.specResult.spec,
    taskPlan: ctx.taskPlan,
    existingFiles: ctx.previousFiles,
    feedback: ctx.reworkFeedback,
  });
}

function buildPlanningHandoff(ctx, taskPlan, nextNodeId) {
  return buildHandoffContract({
    fromNode: 'planning',
    toNode: nextNodeId,
    summary: ctx.runDesignReview
      ? `交接设计规格、架构设计与 ${taskPlan.tasks.length} 项任务 DAG 给前置设计评审（Checklist + 测试计划左移 + RMMM 风险管理）。`
      : `交接架构设计与 ${taskPlan.tasks.length} 项任务清单给受控工具循环 Coding Agent。`,
    artifactHashes: {
      'tasks.json': taskPlan.planRevision,
      'schedule-plan.md': digestText(ctx.scheduleMarkdown),
    },
    keyDecisions: taskPlan.tasks.map(t => `${t.id} ${t.title} [${(t.writePaths || []).join(', ')}]`),
    nextPromptPreview: ctx.coderUserPreview,
  });
}

function finalizePlanningTrace(ctx, taskPlan, nextNodeId) {
  const criticalPathLabel = ctx.planSchedule.criticalPaths[0]?.join('→') || '—';
  ctx.tracer.finishNode('planning', {
    proof: { count: taskPlan.tasks.length },
    status: ctx.planReview.passed ? 'passed' : 'failed',
    summary: `PM 任务编排完成：${taskPlan.tasks.length} 项任务构成无环 DAG（总期望工期 ${ctx.planSchedule.totalExpectedHours}h，σ=${ctx.planSchedule.criticalPathStdDev}h，关键路径 ${criticalPathLabel}），覆盖全部 ${ctx.planReview.requirementCount} 条需求（来源：${taskPlan.source}）。`,
    handoffToNext: buildPlanningHandoff(ctx, taskPlan, nextNodeId),
  });
  ctx.onProgress({
    phase: 'plan_ready',
    workflowTemplate: ctx.template,
    taskPlan,
    schedule: ctx.planSchedule,
    planReview: ctx.planReview,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    message: `PM 任务拆解完成：共 ${taskPlan.tasks.length} 项任务（总期望工期 ${ctx.planSchedule.totalExpectedHours}h，关键路径 ${criticalPathLabel}），已生成无环任务编排图并覆盖全部需求。`,
  });
}

export function publishTaskPlan(ctx, taskPlan) {
  const spec = ctx.specResult.spec;
  ctx.planSchedule = taskPlan.schedule ?? computeCpmSchedule(taskPlan.tasks);
  const parallelPlan = taskPlan.parallelPlan ?? analyzeParallelPlan({
    tasks: taskPlan.tasks,
    layers: ctx.planSchedule.layers,
    stackProfile: ctx.stackProfile ?? null,
    executionMode: taskPlan.executionMode ?? 'layered',
  });
  ctx.taskPlan = { ...taskPlan, parallelPlan };
  ctx.architectureMarkdown = renderArchitectureMarkdown(ctx.taskPlan.architecture, spec);
  ctx.tasksMarkdown = renderTasksMarkdown(ctx.taskPlan.tasks, spec, parallelPlan);
  ctx.scheduleMarkdown = renderSchedulePlanMarkdown(ctx.planSchedule, spec);
  if (taskPlan.stages?.length) {
    ctx.scheduleMarkdown += '\n\n工期按阶段交接的保守顺序估算。独立验收期间可以提前进行下一阶段的开发，实际起止时间见派单记录。';
    ctx.tasksMarkdown += '\n\n## 阶段与交接\n\n' + taskPlan.stages.map(s =>
      '### ' + s.id + ' ' + s.goal + '\n\n' + s.contract + '\n\n任务 ' + s.taskIds.join('、')
      + '\n\n负责需求 ' + s.requirementIds.join('、')).join('\n\n');
  }
  ctx.planReview = buildPlanReview(spec, ctx.taskPlan.tasks, ctx.taskPlan.structure, parallelPlan);
  if (!ctx.planReview.passed) throw new Error(ctx.planReview.summary);
  ctx.tracer.log('planning', 'info', 'parallel_plan_analysis', parallelPlan.summary, parallelPlan.warnings.length ? JSON.stringify(parallelPlan.warnings, null, 2) : null);
  registerPlanningArtifacts(ctx);
  hydrateCoderPreview(ctx);

  const nextNodeId = ctx.runDesignReview ? 'design_review' : 'coding';
  finalizePlanningTrace(ctx, ctx.taskPlan, nextNodeId);
}

function buildPlanningCallOptions(ctx, spec, reqs, estimateCalibration) {
  const scopeProfile = assessScopeProfile({ requirements: reqs, prd: ctx.meetingResult?.prd ?? null, spec });
  return {
    llm: ctx.template === 'standard' ? ctx.guardedLlm('engineering') : null,
    requirements: reqs,
    spec,
    stackProfile: ctx.stackProfile ?? null,
    scopeProfile,
    preparationMode: ctx.preparationMode ?? null,
    workflowTemplate: ctx.template,
    estimateCalibration,
    ...(ctx.designReviewFindings?.length ? { designReviewFindings: ctx.designReviewFindings } : {}),
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  };
}

function canPlanFromSource(ctx, options) {
  return ctx.strategy?.intake === 'source' && !options.designReviewFindings && !ctx.nodeNotes?.planning;
}

function selectPlan(ctx, spec, reqs, calibration) {
  const options = buildPlanningCallOptions(ctx, spec, reqs, calibration);
  if (ctx.stagePolicy) return generateStagePlan({ ...options, policy: ctx.stagePolicy, seed: ctx.stageControl?.seed });
  if (ctx.stackProfile && !ctx.stackProfile.isLegacyNodeWeb) return generateCheckedTaskPlan(options);
  if (canPlanFromSource(ctx, options)) {
    const profile = options.scopeProfile;
    if (profile.tier !== 'complex' && profile.signals.routeCount <= 8) {
      const mode = profile.tier !== 'light' || spec.persistenceRequired ? 'modular' : ctx.strategy.mode;
      const strategy = { ...ctx.strategy, tier: profile.tier, mode };
      if (mode !== ctx.strategy.mode) strategy.reason = '规格包含数据与依赖，按接口、页面和联调分步执行';
      const plan = buildAdaptivePlan(spec, strategy, reqs);
      if (plan.structure.ok) {
        ctx.strategy = plan.strategy;
        ctx.tracer.log('planning', 'info', 'workflow_strategy', ctx.strategy.reason, JSON.stringify(ctx.strategy));
        return { ...plan, scopeProfile: profile };
      }
    }
    ctx.strategy = { ...ctx.strategy, mode: 'deliberate', reason: '规格或依赖超出简化计划，转入完整规划' };
  }
  return generateCheckedTaskPlan(options);
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const planningNode = {
  id: 'planning',

  shouldRun(ctx) {
    if (!isNodeEnabledInGraph(ctx?.workflowGraph, 'planning', true)) return false;
    return !ctx.gfResume?.taskPlan;
  },

  async onSkip(ctx) {
    const gf = ctx.gfResume;
    if (!ctx.specResult?.spec) {
      throw new Error('前置阶段「spec」尚未产出设计规格，无法恢复或跳过任务规划。');
    }
    const spec = ctx.specResult.spec;
    if (gf?.taskPlan) {
      ctx.taskPlan = gf.taskPlan;
      ctx.planSchedule = gf.planSchedule ?? ctx.taskPlan.schedule ?? computeCpmSchedule(ctx.taskPlan.tasks);
      ctx.scheduleMarkdown = gf.scheduleMarkdown ?? renderSchedulePlanMarkdown(ctx.planSchedule, spec);
      ctx.architectureMarkdown = gf.architectureMarkdown ?? renderArchitectureMarkdown(ctx.taskPlan.architecture, spec);
      ctx.tasksMarkdown = gf.tasksMarkdown ?? renderTasksMarkdown(ctx.taskPlan.tasks, spec);
      ctx.planReview = gf.planReview ?? buildPlanReview(spec, ctx.taskPlan.tasks);
      hydrateCoderPreview(ctx);
      return ctx;
    }
    const reqs = nodeRequirements(ctx, 'planning');
    const taskPlan = await generateCheckedTaskPlan({
      llm: null,
      requirements: reqs,
      spec,
      stackProfile: ctx.stackProfile ?? null,
      scopeProfile: assessScopeProfile({ requirements: reqs, prd: ctx.meetingResult?.prd ?? null, spec }),
      workflowTemplate: 'fast',
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
    });
    publishTaskPlan(ctx, taskPlan);
    ctx.tracer.finishNode('planning', { status: 'skipped', summary: '已按工作流配置跳过模型规划，改用确定性基础任务计划。' });
    return ctx;
  },

  async run(ctx) {
    if (!ctx?.specResult?.spec) {
      throw new Error('前置阶段「spec」尚未产出设计规格，无法执行任务规划。');
    }
    const spec = ctx.specResult.spec;
    ctx.onProgress({
      phase: 'planning',
      workflowTemplate: ctx.template,
      message: ctx.template === 'standard'
        ? 'PM / 架构师 Agent 正在基于设计规格拆解无环任务 DAG…'
        : '轻量快速工作流：按设计规格生成基础任务编排视图…',
    });
    ctx.tracer.startNode('planning', {
      attempt: 1,
      summary: '基于设计规格生成分层系统架构与无环并行任务 DAG。',
      inputContext: {
        fromNode: 'spec',
        specHash: ctx.specResult.specHash,
        requirementIds: spec.requirements.map(r => r.id),
      },
    });
    const nextNodeId = ctx.runDesignReview ? 'design_review' : 'coding';
    const priorHistory = await readEstimateDeviationHistory(ctx.estimateHistoryDir);
    const estimateCalibration = priorHistory.length
      ? computeEstimateDeviation({ tasks: [], actuals: {}, history: priorHistory }).history
      : null;
    ctx.estimateCalibration = estimateCalibration;
    const reqs = nodeRequirements(ctx, 'planning');
    const taskPlan = await selectPlan(ctx, spec, reqs, estimateCalibration);
    publishTaskPlan(ctx, taskPlan);
    await emitStageSnapshot(ctx, 'planning');
    if (ctx.needsHumanGate('planning')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'planning');
      return ctx;
    }
    if (ctx.isPauseRequested?.()) {
      ctx.terminalResult = pauseAtSafeBoundary(ctx, nextNodeId);
    }
    return ctx;
  },
};
