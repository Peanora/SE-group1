import { buildHandoffContract, digestText } from '../context.mjs';
import { runDesignReviewGate } from '../design-review.mjs';
import {
  buildPlanReview,
  computeCpmSchedule,
  generatePmTaskPlan,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderTasksMarkdown,
} from '../planning.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';
import { failInvalidPlan } from './planning.mjs';

function registerDesignReviewArtifacts(tracer, designReview) {
  tracer.registerArtifact({
    nodeId: 'design_review',
    name: 'design-review-report.md',
    title: '前置设计评审报告（Checklist）',
    stageId: 'review',
    kind: 'markdown',
    content: designReview.designReviewMarkdown,
  });
  tracer.registerArtifact({
    nodeId: 'design_review',
    name: 'test-plan.md',
    title: '前置测试计划与测试矩阵（测试左移）',
    stageId: 'review',
    kind: 'markdown',
    content: designReview.testPlanMarkdown,
  });
  tracer.registerArtifact({
    nodeId: 'design_review',
    name: 'test-cases.json',
    title: '前置测试用例清单',
    stageId: 'review',
    kind: 'json',
    content: jsonPretty(designReview.testPlan.testCases),
  });
  tracer.registerArtifact({
    nodeId: 'design_review',
    name: 'risk-register.md',
    title: '主动风险登记册（RMMM）',
    stageId: 'review',
    kind: 'markdown',
    content: designReview.riskRegisterMarkdown,
  });
}

async function applyShiftLeftDesignRevision(ctx, designReview) {
  const spec = ctx.specResult.spec;
  ctx.designReviewFindings = designReview.blockingFindings;
  if (!ctx.taskPlan) {
    ctx.tracer.log(
      'design_review',
      'warn',
      'shift_left_revise',
      `前置设计评审发现 ${designReview.blockingFindings.length} 项设计阻塞问题，将在下游 PM 任务规划阶段直接纳入修订要求。`,
      designReview.blockingFindings.map(f => `[${f.id}] ${f.title}: ${f.detail}`).join('\n'),
    );
    return;
  }
  ctx.tracer.log(
    'design_review',
    'warn',
    'shift_left_revise',
    `前置设计评审发现 ${designReview.blockingFindings.length} 项编码前阻塞问题，触发最多 1 轮有界设计修订。`,
    designReview.blockingFindings.map(f => `[${f.id}] ${f.title}: ${f.detail}`).join('\n'),
  );
  ctx.tracer.log('planning', 'warn', 'design_revision', '根据前置设计评审阻塞意见执行编码前 1 轮任务与架构修订。');

  const revisedPlan = await generatePmTaskPlan({
    llm: ctx.guardedLlm('engineering'),
    requirements: ctx.effectiveRequirements,
    spec,
    workflowTemplate: ctx.template,
    designReviewFindings: designReview.blockingFindings,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  });
  ctx.taskPlan = revisedPlan;
  ctx.architectureMarkdown = renderArchitectureMarkdown(revisedPlan.architecture, spec);
  ctx.tasksMarkdown = renderTasksMarkdown(revisedPlan.tasks, spec, revisedPlan);
  ctx.planSchedule = revisedPlan.schedule ?? computeCpmSchedule(revisedPlan.tasks);
  ctx.scheduleMarkdown = renderSchedulePlanMarkdown(ctx.planSchedule, spec);
  ctx.planReview = buildPlanReview(spec, revisedPlan.tasks, revisedPlan.structure);

  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '系统架构设计（修订版）', stageId: 'architecture', kind: 'markdown', content: ctx.architectureMarkdown });
  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'task.md', title: 'PM 开发任务拆解与编排（修订版）', stageId: 'tasks', kind: 'markdown', content: ctx.tasksMarkdown });
  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: '项目估算（PERT）与关键路径计划（修订版）', stageId: 'tasks', kind: 'markdown', content: ctx.scheduleMarkdown });
  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.json', title: '任务 DAG 结构数据（修订版）', stageId: 'tasks', kind: 'json', content: jsonPretty(revisedPlan.tasks) });
  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'review.json', title: '规格与任务覆盖核对（修订版）', stageId: 'review', kind: 'json', content: jsonPretty(ctx.planReview) });
  if (!ctx.planReview.passed) return;
  ctx.tracer.log('design_review', 'success', 'revision_applied', `编码前设计修订已完成（新 planRevision ${revisedPlan.planRevision.slice(0, 10)}），放行进入编码阶段。`);
}

function finalizeDesignReviewProgress(ctx, designReview, revisedBeforeCoding) {
  const passCount = designReview.checklist.filter(c => c.status === 'pass').length;
  ctx.tracer.finishNode('design_review', {
    status: designReview.incomplete ? 'failed' : 'passed',
    summary: `前置设计评审完成（结论 ${designReview.verdict}，Checklist ${passCount}/${designReview.checklist.length} 通过，测试矩阵 ${designReview.testPlan.testMatrix.length} 条，RMMM 风险 ${designReview.risks.length} 项${revisedBeforeCoding ? '，已完成 1 轮编码前设计修订' : ''}）。`,
    handoffToNext: buildHandoffContract({
      fromNode: 'design_review',
      toNode: 'coding',
      summary: `冻结前置设计评审结论、${designReview.testPlan.testMatrix.length} 项左移测试矩阵与高风险防护要求，交接 Coding Agent 与下游独立验收。`,
      artifactHashes: {
        'design-review-report.md': digestText(designReview.designReviewMarkdown),
        'test-plan.md': digestText(designReview.testPlanMarkdown),
        'test-cases.json': digestText(jsonPretty(designReview.testPlan.testCases)),
        'risk-register.md': digestText(designReview.riskRegisterMarkdown),
      },
      keyDecisions: designReview.risks.slice(0, 5).map(r => `[${r.id} RE=${r.exposure ?? '未提供'}] ${r.description}`),
      constraints: designReview.testPlan.exitCriteria,
      nextPromptPreview: ctx.coderUserPreview,
    }),
  });
  ctx.onProgress({
    phase: 'design_review_ready',
    workflowTemplate: ctx.template,
    designReview: {
      verdict: designReview.verdict,
      incomplete: Boolean(designReview.incomplete),
      summary: designReview.summary,
      revisedBeforeCoding,
      testMatrixCount: designReview.testPlan.testMatrix.length,
      riskCount: designReview.risks.length,
    },
    taskPlan: ctx.taskPlan,
    schedule: ctx.planSchedule,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    message: `前置设计评审完成：已生成设计评审报告、${designReview.testPlan.testMatrix.length} 项测试矩阵与 ${designReview.risks.length} 项 RMMM 风险登记册。`,
  });
}

function startDesignReviewTrace(ctx) {
  ctx.onProgress({
    phase: 'design_review',
    workflowTemplate: ctx.template,
    message: '前置设计评审中（Checklist 检查 + 测试计划左移 + RMMM 风险登记册）…',
  });
  ctx.tracer.startNode('design_review', {
    attempt: 1,
    summary: '编码前执行正式设计评审检查清单、左移制定测试计划矩阵（Test Matrix）与 RMMM 风险表。',
    inputContext: {
      fromNode: ctx.taskPlan ? 'planning' : 'spec',
      specHash: ctx.specResult.specHash,
      planRevision: ctx.taskPlan?.planRevision ?? null,
      taskCount: ctx.taskPlan?.tasks?.length ?? 0,
    },
  });
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const designReviewNode = {
  id: 'design_review',

  shouldRun(ctx) {
    return !ctx.gfResume?.designReview && Boolean(ctx.runDesignReview);
  },

  onSkip(ctx) {
    ctx.testCases = ctx.designReview?.testPlan?.testCases ?? [];
    if (!ctx.designReview) {
      ctx.tracer.finishNode('design_review', {
        status: 'skipped',
        summary: ctx.workflowGraph ? '已按自定义工作流配置跳过前置设计评审。' : '轻量快速工作流（fast）跳过前置设计评审模型调用。',
      });
    }
    return ctx;
  },

  async run(ctx) {
    startDesignReviewTrace(ctx);
    const designReview = await runDesignReviewGate({
      llm: ctx.guardedLlm('review'),
      requirements: ctx.effectiveRequirements,
      spec: ctx.specResult.spec,
      prd: ctx.meetingResult?.prd ?? null,
      taskPlan: ctx.taskPlan ?? { tasks: [], architecture: null, planRevision: null },
      schedule: ctx.planSchedule ?? null,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
    });
    ctx.designReview = designReview;
    ctx.testCases = designReview.testCases;
    ctx.riskRegister = advanceRiskRegister({ phase: 'planning', risks: designReview.risks, at: new Date().toISOString() });
    registerDesignReviewArtifacts(ctx.tracer, designReview);

    const revisedBeforeCoding = designReview.verdict === 'revise' && designReview.blockingFindings.length > 0;
    if (revisedBeforeCoding && ctx.runPlanning) await applyShiftLeftDesignRevision(ctx, designReview);
    designReview.revisedBeforeCoding = revisedBeforeCoding && ctx.runPlanning;
    if (ctx.planReview?.passed === false) {
      ctx.tracer.finishNode('design_review', { status: 'failed', summary: ctx.planReview.summary });
      failInvalidPlan(ctx);
      await emitStageSnapshot(ctx, 'design_review');
      return ctx;
    }

    finalizeDesignReviewProgress(ctx, designReview, designReview.revisedBeforeCoding);
    await emitStageSnapshot(ctx, 'design_review');
    if (ctx.needsHumanGate('design_review')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'design_review');
      return ctx;
    }
    if (ctx.isPauseRequested?.()) ctx.terminalResult = pauseAtSafeBoundary(ctx, 'coding');
    return ctx;
  },
};
