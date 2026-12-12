import { buildHandoffContract, digestText } from '../context.mjs';
import { compareDesignPlan } from '../design-review.mjs';
import {
  bindTaskEvidence,
  buildPlanReview,
  computeCpmSchedule,
  generatePmTaskPlan,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderTasksMarkdown,
} from '../planning.mjs';
import { registerPlanningTaskArtifacts, runSharedPlanningStage } from '../workflow/shared-stages.mjs';
import { buildCoderUserPrompt, codingPlanPayload } from '../prompts/coder.mjs';
import { computeEstimateDeviation } from '../schedule.mjs';
import { readEstimateDeviationHistory } from '../estimate-history.mjs';
import { applyTaskPlanBudgetScaling, collectDeliveryResult, emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';
import { designReviewNode, invalidateDesignReview } from './design-review.mjs';

function registerPlanReviewArtifact(ctx) {
  ctx.tracer.registerArtifact({
    nodeId: 'planning',
    name: 'review.json',
    title: '规格与任务覆盖核对',
    stageId: 'review',
    kind: 'json',
    content: jsonPretty(ctx.planReview),
  });
}

export function registerTaskArtifacts(ctx) {
  registerPlanningTaskArtifacts(ctx.tracer, ctx.taskPlan, ctx.tasksMarkdown);
}

export function enrichTaskPlanEvidence(ctx) {
  if (!ctx.taskPlan || !ctx.designReview) return;
  const testCases = ctx.designReview.testPlan.testCases;
  const risks = ctx.designReview.risks ?? [];
  const caseIds = new Set(testCases.map(item => item.id));
  const riskIds = new Set(risks.map(item => item.id));
  const currentTasks = ctx.taskPlan.tasks.map(task => ({
    ...task,
    testCaseIds: task.testCaseIds?.filter(id => caseIds.has(id)),
    riskIds: task.riskIds?.filter(id => riskIds.has(id)),
  }));
  const tasks = bindTaskEvidence(currentTasks, { testCases, risks });
  ctx.taskPlan = { ...ctx.taskPlan, tasks };
  ctx.tasksMarkdown = renderTasksMarkdown(tasks, ctx.specResult.spec, ctx.taskPlan);
  registerTaskArtifacts(ctx);
}

export function hydrateCoderPreview(ctx) {
  ctx.coderUserPreview = buildCoderUserPrompt({
    requirements: ctx.effectiveRequirements,
    spec: ctx.specResult.spec,
    taskPlan: ctx.taskPlan,
    existingFiles: ctx.previousFiles,
    feedback: ctx.reworkFeedback,
  });
}

function invalidateReviewForPlanUpdate(ctx) {
  const review = ctx.designReview;
  if (!review || (!ctx.runDesignReview && !review.baseline)) return false;
  if (compareDesignPlan(review.versionSummary, ctx.taskPlan)) return false;
  invalidateDesignReview(ctx, 'plan_updated_after_design_review');
  return Boolean(ctx.runDesignReview);
}

async function finishPlanningStage(ctx, needsReReview) {
  const nextNodeId = ctx.runDesignReview && !ctx.designReview && !needsReReview ? 'design_review' : 'coding';
  finalizePlanningTrace(ctx, ctx.taskPlan, nextNodeId);
  if (ctx.planReview.passed && needsReReview) {
    await designReviewNode.run(ctx, { afterPlanning: true });
    if (ctx.terminalResult) return ctx;
    applyTaskPlanBudgetScaling(ctx, ctx.taskPlan);
  }
  await emitStageSnapshot(ctx, 'planning');
  if (ctx.terminalResult) return ctx;
  if (ctx.needsHumanGate('planning')) {
    ctx.terminalResult = pauseForHumanGate(ctx, 'planning');
    return ctx;
  }
  if (ctx.isPauseRequested?.()) ctx.terminalResult = pauseAtSafeBoundary(ctx, nextNodeId);
  return ctx;
}

function buildPlanningHandoff(ctx, taskPlan, nextNodeId) {
  return buildHandoffContract({
    fromNode: 'planning',
    toNode: nextNodeId,
    summary: ctx.runDesignReview
      ? `交接设计规格、架构设计与 ${taskPlan.tasks.length} 项任务 DAG 给前置设计评审（Checklist + 测试计划左移 + RMMM 风险管理）。`
      : `交接架构设计与 ${taskPlan.tasks.length} 项任务清单给受控工具循环 Coding Agent。`,
    artifactHashes: {
      'tasks.json': digestText(jsonPretty(taskPlan.tasks)),
      'schedule-plan.md': digestText(ctx.scheduleMarkdown),
    },
    keyDecisions: taskPlan.tasks.map(t => `${t.id} ${t.title} [${(t.writePaths || []).join(', ')}]`),
    payload: codingPlanPayload(taskPlan),
    nextPromptPreview: ctx.coderUserPreview,
  });
}

function describePlanSource(taskPlan) {
  return `${taskPlan.source}${taskPlan.degradedFallback ? ' (降级兜底模板)' : ''}`;
}

export function failInvalidPlan(ctx) {
  const summary = `${ctx.planReview.summary}（来源：${describePlanSource(ctx.taskPlan)}）`;
  ctx.tracer.finishNode('planning', { status: 'failed', summary });
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'failed',
    phase: 'planning',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: summary,
  });
}

function finalizePlanningTrace(ctx, taskPlan, nextNodeId) {
  if (!ctx.planReview.passed) {
    failInvalidPlan(ctx);
    return;
  }
  const criticalPathLabel = ctx.planSchedule.criticalPaths[0]?.join('→') || '—';
  const summary = `PM 任务编排完成：${taskPlan.tasks.length} 项任务构成无环 DAG（总期望工期 ${ctx.planSchedule.totalExpectedHours}h，σ=${ctx.planSchedule.criticalPathStdDev}h，关键路径 ${criticalPathLabel}），覆盖全部 ${ctx.planReview.requirementCount} 条需求（来源：${describePlanSource(taskPlan)}）。`;
  ctx.tracer.finishNode('planning', {
    status: 'passed',
    summary,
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
    message: summary,
  });
}

function buildStructureFindings(structure) {
  const findings = [];
  const { cyclicTaskIds, uncoveredRequirementIds, oversizedTaskIds, weakAcceptanceTaskIds = [] } = structure;
  if (!structure.acyclic) findings.push({
    id: 'cyclic_dependencies', title: '任务依赖存在环', cyclicTaskIds,
    detail: `修正任务依赖环，涉及任务 ${cyclicTaskIds.join(', ')}。`,
  });
  if (uncoveredRequirementIds.length) findings.push({
    id: 'uncovered_requirements', title: '需求未覆盖', uncoveredRequirementIds,
    detail: `为 ${uncoveredRequirementIds.join(', ')} 补充可验收的任务。`,
  });
  if (oversizedTaskIds.length) findings.push({
    id: 'oversized_tasks', title: '任务写入范围超限', oversizedTaskIds,
    detail: `拆分任务 ${oversizedTaskIds.join(', ')}，每项任务最多写入 ${structure.maxWritePathsPerTask} 个文件。`,
  });
  if (weakAcceptanceTaskIds.length) findings.push({
    id: 'weak_acceptance', title: '任务验收条件不明确', weakAcceptanceTaskIds,
    detail: `为 ${weakAcceptanceTaskIds.join(', ')} 给出带输入、执行步骤和可观察结果的验收条件。`,
  });
  if (structure.sliceErrors?.length) findings.push({
    id: 'invalid_vertical_slices', title: 'Invalid vertical slices', detail: structure.sliceErrors.join(' '),
  });
  return findings;
}

async function generateReviewedTaskPlan(ctx, options) {
  const plan = await generatePmTaskPlan(options);
  if (ctx.stopOnFirstFailure || ctx.template !== 'standard' || plan.source !== 'model' || !plan.structure || plan.structure.ok) return plan;

  const findings = buildStructureFindings(plan.structure);
  ctx.tracer.log('planning', 'warn', 'dag_revision', '任务结构核对未通过，执行一轮修订。', findings.map(f => `[${f.id}] ${f.detail}`).join('\n'));
  const revised = await generatePmTaskPlan({
    ...options,
    designReviewFindings: [...(options.designReviewFindings ?? []), ...findings],
  });
  if (revised.source === 'model') return revised;

  ctx.tracer.log('planning', 'warn', 'dag_revision_unavailable', '修订未返回可用的模型任务清单，保留原计划的结构核对结果。');
  return plan;
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const planningNode = {
  id: 'planning',

  shouldRun(ctx) {
    return !ctx.gfResume?.taskPlan;
  },

  async onSkip(ctx) {
    const gf = ctx.gfResume;
    const spec = ctx.specResult.spec;
    ctx.taskPlan = gf.taskPlan;
    ctx.planSchedule = gf.planSchedule ?? ctx.taskPlan.schedule ?? computeCpmSchedule(ctx.taskPlan.tasks);
    ctx.scheduleMarkdown = gf.scheduleMarkdown ?? renderSchedulePlanMarkdown(ctx.planSchedule, spec);
    ctx.architectureMarkdown = gf.architectureMarkdown ?? renderArchitectureMarkdown(ctx.taskPlan.architecture, spec);
    ctx.tasksMarkdown = gf.tasksMarkdown ?? renderTasksMarkdown(ctx.taskPlan.tasks, spec, ctx.taskPlan);
    ctx.planReview = buildPlanReview(spec, ctx.taskPlan.tasks, ctx.taskPlan.structure);
    const needsReReview = ctx.runDesignReview && !ctx.resumedCodingSnapshot && invalidateReviewForPlanUpdate(ctx);
    if (!ctx.planReview.passed) {
      failInvalidPlan(ctx);
      return ctx;
    }
    if (needsReReview) {
      await designReviewNode.run(ctx, { afterPlanning: true });
      if (ctx.terminalResult) return ctx;
    }
    hydrateCoderPreview(ctx);
    applyTaskPlanBudgetScaling(ctx, ctx.taskPlan);
    return ctx;
  },

  async run(ctx) {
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
    const priorHistory = await readEstimateDeviationHistory(ctx.estimateHistoryDir);
    const estimateCalibration = priorHistory.length
      ? computeEstimateDeviation({ tasks: [], actuals: {}, history: priorHistory }).history
      : null;
    ctx.estimateCalibration = estimateCalibration;
    const llm = ctx.template === 'standard' ? ctx.guardedLlm('engineering') : null;
    const planningPolicy = llm?.planningPolicy ?? (ctx.useLayeredCoding ? 'vertical_slices' : null);
    const { taskPlan, architectureMarkdown, tasksMarkdown, schedule, scheduleMarkdown } = await runSharedPlanningStage({
      llm,
      requirements: ctx.effectiveRequirements,
      spec,
      workflowTemplate: ctx.template,
      planningPolicy,
      estimateCalibration,
      ...(ctx.designReviewFindings?.length ? { designReviewFindings: ctx.designReviewFindings } : {}),
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
    }, { generatePlan: options => generateReviewedTaskPlan(ctx, options) });
    ctx.taskPlan = taskPlan;
    ctx.architectureMarkdown = architectureMarkdown;
    ctx.tasksMarkdown = tasksMarkdown;
    ctx.planSchedule = schedule;
    ctx.scheduleMarkdown = scheduleMarkdown;
    ctx.planReview = buildPlanReview(spec, taskPlan.tasks, taskPlan.structure);
    registerPlanReviewArtifact(ctx);
    const needsReReview = invalidateReviewForPlanUpdate(ctx);
    enrichTaskPlanEvidence(ctx);
    if (ctx.planReview.passed) {
      hydrateCoderPreview(ctx);
      applyTaskPlanBudgetScaling(ctx, ctx.taskPlan);
    }

    return finishPlanningStage(ctx, needsReReview);
  },
};
