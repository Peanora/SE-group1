import { freezeScenarios } from '../acceptance/scenarios.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { invalidateDesignBaseline, verifyDesignBaselineConsistency } from '../design-review.mjs';
import { runSharedDesignReviewStage } from '../workflow/shared-stages.mjs';
import {
  buildPlanReview,
  computeCpmSchedule,
  generatePmTaskPlan,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderTasksMarkdown,
} from '../planning.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { codingPlanPayload } from '../prompts/coder.mjs';
import { collectDeliveryResult, emitStageSnapshot, jsonPretty, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';
import { enrichTaskPlanEvidence, failInvalidPlan, hydrateCoderPreview, registerTaskArtifacts } from './planning.mjs';

function registerFrozenScenarios(ctx) {
  const plan = freezeScenarios(ctx.testCases, ctx.specResult.spec.apiContract);
  if (plan.length) ctx.tracer.registerArtifact({
    nodeId: 'design_review', name: 'frozen-scenarios.json', kind: 'json', title: '独立场景清单',
    content: JSON.stringify(plan.map(({ id, reqIds, hash }) => ({ id, reqIds, hash }))),
  });
}

async function applyShiftLeftDesignRevision(ctx, designReview) {
  const spec = ctx.specResult.spec;
  ctx.designReviewFindings = designReview.blockingFindings;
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
  registerTaskArtifacts(ctx);

  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '系统架构设计（修订版）', stageId: 'architecture', kind: 'markdown', content: ctx.architectureMarkdown });
  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: '项目估算（PERT）与关键路径计划（修订版）', stageId: 'tasks', kind: 'markdown', content: ctx.scheduleMarkdown });
  ctx.tracer.registerArtifact({ nodeId: 'planning', name: 'review.json', title: '规格与任务覆盖核对（修订版）', stageId: 'review', kind: 'json', content: jsonPretty(ctx.planReview) });
  if (!ctx.planReview.passed) return;
  ctx.tracer.log('design_review', 'info', 'revision_applied', `已更新任务计划（planRevision ${revisedPlan.planRevision.slice(0, 10)}），开始重新评审。`);
}

export function invalidateDesignReview(ctx, reason) {
  const record = invalidateDesignBaseline(ctx.designReview, reason);
  const history = ctx.invalidatedDesignReviews ?? [];
  ctx.invalidatedDesignReviews = record ? [...history, record] : history;
  ctx.designReview = null;
  ctx.designBaseline = null;
  ctx.testCases = [];
  ctx.riskRegister = null;
  ctx.tracer.invalidateNodeArtifacts?.('design_review');
  ctx.tracer.log('design_review', 'warn', 'design_review_invalidated', reason, record?.baselineId);
}

function reviewCurrentPlan(ctx) {
  return runSharedDesignReviewStage({
    llm: ctx.guardedLlm('review'),
    ...(ctx.taskPlan?.source === 'compiled' && {
      qaLlm: ctx.guardedLlm('verification'), repairClient: () => ctx.guardedLlm('repair'),
    }),
    requirements: ctx.effectiveRequirements,
    spec: ctx.specResult.spec,
    specHash: ctx.specResult.specHash,
    prd: ctx.meetingResult?.prd ?? null,
    taskPlan: ctx.taskPlan,
    planningPending: Boolean(ctx.runPlanning && !ctx.taskPlan),
    schedule: ctx.planSchedule ?? null,
    parentBaselineId: ctx.invalidatedDesignReviews?.at(-1)?.baselineId,
    invalidatedBaselines: ctx.invalidatedDesignReviews,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  });
}

export function verifyCurrentDesignReview(ctx, { allowPrePlanning = false, required = Boolean(ctx.runDesignReview) } = {}) {
  return verifyDesignBaselineConsistency({
    designReview: ctx.designReview,
    spec: ctx.specResult?.spec,
    specHash: ctx.specResult?.specHash,
    taskPlan: ctx.taskPlan,
    testCases: ctx.testCases,
    requireDesignReview: required,
    allowPrePlanning,
  });
}

export async function blockDesignReview(ctx, error) {
  ctx.tracer.finishNode('design_review', { status: 'failed', summary: error });
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'failed', phase: 'design_review', routing: 'design_review_blocked',
    delivery: null, releaseVerification: null, zipBytes: null, error,
  });
  await emitStageSnapshot(ctx, 'design_review');
  return ctx;
}

function finalizeDesignReviewProgress(ctx, designReview, revisedBeforeCoding) {
  const passCount = designReview.checklist.filter(c => c.status === 'pass').length;
  const planningPending = ctx.runPlanning && !ctx.taskPlan;
  ctx.tracer.finishNode('design_review', {
    status: 'passed',
    summary: `前置设计评审完成（结论 ${designReview.verdict}，Checklist ${passCount}/${designReview.checklist.length} 通过，测试矩阵 ${designReview.testPlan.testMatrix.length} 条，RMMM 风险 ${designReview.risks.length} 项${revisedBeforeCoding ? '，已完成 1 轮编码前设计修订' : ''}）。`,
    handoffToNext: buildHandoffContract({
      fromNode: 'design_review',
      toNode: planningPending ? 'planning' : 'coding',
      summary: planningPending
        ? '交接前置评审结果，任务计划生成后必须重新评审。'
        : `冻结前置设计评审结论、${designReview.testPlan.testMatrix.length} 项左移测试矩阵与高风险防护要求，交接 Coding Agent 与下游独立验收。`,
      artifactHashes: {
        ...designReview.versionSummary,
        'design-review-report.md': digestText(designReview.designReviewMarkdown),
        'test-plan.md': digestText(designReview.testPlanMarkdown),
        'test-cases.json': digestText(jsonPretty(designReview.testPlan.testCases)),
        'risk-register.md': digestText(designReview.riskRegisterMarkdown),
      },
      keyDecisions: designReview.risks.slice(0, 5).map(r => `[${r.id} RE=${r.exposure ?? '未提供'}] ${r.description}`),
      constraints: designReview.testPlan.exitCriteria,
      payload: { ...codingPlanPayload(ctx.taskPlan ?? {}), testCases: ctx.testCases, risks: designReview.risks },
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

function shouldRevisePlan(ctx, review) {
  return ctx.taskPlan?.source !== 'compiled' && !ctx.stopOnFirstFailure && review.verdict === 'revise' && review.blockingFindings.length > 0 && ctx.runPlanning;
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const designReviewNode = {
  id: 'design_review',

  shouldRun(ctx) {
    return !ctx.gfResume?.designReview && Boolean(ctx.runDesignReview);
  },

  onSkip(ctx) {
    ctx.testCases ??= ctx.designReview?.testPlan?.testCases ?? [];
    if (!ctx.designReview) {
      ctx.tracer.finishNode('design_review', {
        status: 'skipped',
        summary: ctx.workflowGraph ? '已按自定义工作流配置跳过前置设计评审。' : '轻量快速工作流（fast）跳过前置设计评审模型调用。',
      });
    }
    return ctx;
  },

  async run(ctx, { afterPlanning = false } = {}) {
    startDesignReviewTrace(ctx);
    let designReview = await reviewCurrentPlan(ctx);
    const revise = shouldRevisePlan(ctx, designReview);
    if (revise) {
      ctx.designReview = designReview;
      await applyShiftLeftDesignRevision(ctx, designReview);
      invalidateDesignReview(ctx, 'plan_revised');
      if (!ctx.planReview.passed) {
        ctx.tracer.finishNode('design_review', { status: 'failed', summary: ctx.planReview.summary });
        failInvalidPlan(ctx);
        await emitStageSnapshot(ctx, 'design_review');
        return ctx;
      }
      designReview = await reviewCurrentPlan(ctx);
      designReview.revisionRound = 2;
    }
    designReview.revisedBeforeCoding = Boolean(revise);
    ctx.designReview = designReview;
    ctx.designBaseline = designReview.baseline;
    ctx.testCases = designReview.testCases;
    try {
      registerFrozenScenarios(ctx);
    } catch (error) {
      return blockDesignReview(ctx, error.message);
    }
    const gate = verifyCurrentDesignReview(ctx, { required: true, allowPrePlanning: Boolean(ctx.runPlanning && !ctx.taskPlan) });
    if (!gate.ok) return blockDesignReview(ctx, gate.error);
    ctx.riskRegister = advanceRiskRegister({ phase: 'planning', risks: designReview.risks, at: new Date().toISOString() });
    enrichTaskPlanEvidence(ctx);
    if (ctx.taskPlan) hydrateCoderPreview(ctx);

    finalizeDesignReviewProgress(ctx, designReview, designReview.revisedBeforeCoding);
    await emitStageSnapshot(ctx, 'design_review');
    if (afterPlanning) return ctx;
    if (ctx.needsHumanGate('design_review')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'design_review');
      return ctx;
    }
    if (ctx.isPauseRequested?.()) ctx.terminalResult = pauseAtSafeBoundary(ctx, 'coding');
    return ctx;
  },
};
