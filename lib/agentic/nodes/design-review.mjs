import { recordDecision } from '../workflow/recovery.mjs';
import { nodeRequirements } from '../requirements-context.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { runDesignReviewGate } from '../design-review.mjs';
import { generateCheckedTaskPlan } from '../planning.mjs';
import { generateStagePlan } from '../workflow/stage-plan.mjs';
import { publishTaskPlan } from './planning.mjs';
import { advanceRiskRegister } from '../risk.mjs';
import { onlyCoverageIssues } from '../review/coverage-repair.mjs';
import { assessScopeProfile } from '../spec/scope-profile.mjs';
import { emitStageSnapshot, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';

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
    name: 'risk-register.md',
    title: '主动风险登记册（RMMM）',
    stageId: 'review',
    kind: 'markdown',
    content: designReview.riskRegisterMarkdown,
  });
}

async function applyShiftLeftDesignRevision(ctx, findings) {
  const spec = ctx.specResult.spec;
  ctx.tracer.log(
    'design_review',
    'warn',
    'shift_left_revise',
    `前置设计评审发现 ${findings.length} 项编码前阻塞问题，触发最多 1 轮有界设计修订。`,
    findings.map(f => `[${f.id}] ${f.title}: ${f.detail}`).join('\n'),
  );
  ctx.tracer.log('planning', 'warn', 'design_revision', '根据前置设计评审阻塞意见执行编码前 1 轮任务与架构修订。');

  if (ctx.strategy?.intake === 'source') {
    ctx.strategy = { ...ctx.strategy, mode: 'deliberate', reason: '设计评审退回，按阻塞项重新规划并复审' };
  }
  recordDecision(ctx, 'design_review', {
    action: 'revise_plan', reason: '设计评审发现 ' + findings.length + ' 项阻塞，回到规划修订并复审',
    planRevision: ctx.taskPlan?.planRevision, findingIds: findings.map(f => f.id),
  });
  const reqs = nodeRequirements(ctx, 'design_review');
  const plan = ctx.stagePolicy ? generateStagePlan : generateCheckedTaskPlan;
  const revisedPlan = await plan({
    policy: ctx.stagePolicy,
    seed: ctx.stageControl?.seed,
    preparationMode: ctx.preparationMode,
    llm: ctx.guardedLlm('engineering'),
    requirements: reqs,
    spec,
    scopeProfile: assessScopeProfile({ requirements: reqs, prd: ctx.meetingResult?.prd ?? null, spec }),
    workflowTemplate: ctx.template,
    previousTaskPlan: ctx.taskPlan,
    designReviewFindings: findings,
    stackProfile: ctx.stackProfile ?? null,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  });
  publishTaskPlan(ctx, revisedPlan);
  ctx.tracer.log('design_review', 'info', 'revision_applied', '已更新任务计划，需对新版本重新评审。');
}

function finalizeDesignReviewProgress(ctx, designReview, revisedBeforeCoding) {
  const passCount = designReview.checklist.filter(c => c.status === 'pass').length;
  ctx.tracer.finishNode('design_review', {
    status: designReview.incomplete ? 'failed' : 'passed',
    proof: { count: designReview.testPlan.testMatrix.length },
    summary: `前置设计评审完成（结论 ${designReview.verdict}，Checklist ${passCount}/${designReview.checklist.length} 通过，测试矩阵 ${designReview.testPlan.testMatrix.length} 条，RMMM 风险 ${designReview.risks.length} 项${revisedBeforeCoding ? '，已完成 1 轮编码前设计修订' : ''}）。`,
    handoffToNext: buildHandoffContract({
      fromNode: 'design_review',
      toNode: 'coding',
      summary: `冻结前置设计评审结论、${designReview.testPlan.testMatrix.length} 项左移测试矩阵与高风险防护要求，交接 Coding Agent 与下游独立验收。`,
      artifactHashes: {
        'design-review-report.md': digestText(designReview.designReviewMarkdown),
        'test-plan.md': digestText(designReview.testPlanMarkdown),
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
    attempt: ctx.designRevision || ctx.preliminaryReview ? 2 : 1,
    summary: '编码前执行正式设计评审检查清单、左移制定测试计划矩阵（Test Matrix）与 RMMM 风险表。',
    inputContext: {
      fromNode: ctx.taskPlan ? 'planning' : 'spec',
      specHash: ctx.specResult.specHash,
      planRevision: ctx.taskPlan?.planRevision ?? null,
      taskCount: ctx.taskPlan?.tasks?.length ?? 0,
    },
  });
}

function revisionFindings(report) {
  if (report.blockingFindings.length) return report.blockingFindings;
  const failures = report.checklist.filter(c => c.status === 'fail')
    .map(c => ({ id: c.id, title: c.item, detail: c.evidence, target: 'planning' }));
  return failures.length ? failures : [{ id: 'DRF-01', title: '待修订', detail: report.summary, target: 'planning' }];
}

async function reviewCurrentPlan(ctx) {
  startDesignReviewTrace(ctx);
  const report = await runDesignReviewGate({
    failFast: ctx.stagePolicy?.failFast,
    preparationMode: ctx.preparationMode,
    adaptive: ctx.preparationMode === 'efficient' || ['source', 'focused_roundtable'].includes(ctx.strategy?.intake),
    stackProfile: ctx.stackProfile,
    llm: ctx.guardedLlm('review', undefined, { nodeId: 'design_review' }),
    requirements: nodeRequirements(ctx, 'design_review'),
    spec: ctx.specResult.spec,
    prd: ctx.meetingResult?.prd ?? null,
    taskPlan: ctx.taskPlan ?? { tasks: [], architecture: null, planRevision: null },
    schedule: ctx.planSchedule ?? null,
    priorBlockingFindings: ctx.designRevision ? (ctx.priorDesignReviewFindings ?? []) : [],
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  });
  registerDesignReviewArtifacts(ctx.tracer, report);
  if (report.coverageRepair) {
    const { added, status, gaps } = report.coverageRepair;
    recordDecision(ctx, 'design_review', {
      action: 'repair_test_plan', planRevision: ctx.taskPlan.planRevision, status, added, gapCount: gaps.length,
      reason: '测试计划有 ' + gaps.length + ' 项缺口，交回测试席位补充，保留原有分工。',
    });
    ctx.tracer.log('design_review', status === 'passed' ? 'info' : 'warn', 'test_plan_recheck',
      '测试计划补充 ' + added.length + ' 条。' + (status === 'passed' ? '已通过复审。' : '未通过复审。'));
  }
  if (report.incomplete) throw new Error('设计评审未提交可解析的报告，已暂停开发。请重试设计评审。');
  return report;
}

function deferUntilPlanning(ctx, report) {
  // A custom workflow can place this node before PM. DR-01 and DR-05
  // require the real tasks. Only the review of that plan can permit coding.
  ctx.preliminaryReview = { blockingFindings: report.blockingFindings };
  ctx.designReviewFindings = report.blockingFindings;
  ctx.tracer.finishNode('design_review', {
    status: 'pending', summary: '已检查规格，待任务拆解后复核覆盖范围及写入边界。',
  });
  return ctx;
}

async function reviseAndRecheck(ctx, report) {
  const findings = revisionFindings(report);
  ctx.priorDesignReviewFindings = findings;
  await applyShiftLeftDesignRevision(ctx, findings);
  ctx.approvedGateSet.delete('planning');
  ctx.approvedGateSet.delete('design_review');
  ctx.designRevision = ctx.taskPlan.planRevision;
  ctx.tracer.finishNode('design_review', { status: 'pending', summary: '计划已更新，待复审。' });
  await emitStageSnapshot(ctx, 'planning');
  if (ctx.needsHumanGate('planning')) {
    ctx.terminalResult = pauseForHumanGate(ctx, 'planning');
    return null;
  }
  return reviewCurrentPlan(ctx);
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const designReviewNode = {
  id: 'design_review',

  shouldRun(ctx) {
    return !ctx.gfResume?.designReview && !ctx.preliminaryReview && Boolean(ctx.runDesignReview);
  },

  onSkip(ctx) {
    if (!ctx.designReview && !ctx.preliminaryReview) {
      ctx.tracer.finishNode('design_review', {
        status: 'skipped',
        summary: ctx.workflowGraph ? '已按自定义工作流配置跳过前置设计评审。' : '轻量快速工作流（fast）跳过前置设计评审模型调用。',
      });
    }
    return ctx;
  },

  async run(ctx) {
    ctx.designReview = null;
    let designReview = await reviewCurrentPlan(ctx);
    if (!ctx.taskPlan) return deferUntilPlanning(ctx, designReview);
    ctx.preliminaryReview = null;
    if ((ctx.stagePolicy || ctx.preparationMode === 'efficient') && onlyCoverageIssues(designReview))
      throw new Error('测试计划未通过核验，保留开发分工，暂不开始编码。' +
        designReview.blockingFindings.map(f => f.detail).join('。').slice(0, 640));
    if (designReview.verdict !== 'pass' && !ctx.designRevision && !ctx.stagePolicy?.failFast) {
      designReview = await reviseAndRecheck(ctx, designReview);
      if (!designReview) return ctx;
    }
    if (designReview.verdict !== 'pass') {
      const summary = revisionFindings(designReview).map(f => f.id + ' ' + f.detail).join('；').slice(0, 640);
      throw new Error('设计复审仍有阻塞项，请检查规格或修订任务计划后再试。' + summary);
    }
    const revisedBeforeCoding = Boolean(ctx.designRevision);
    designReview.revisedBeforeCoding = revisedBeforeCoding;
    designReview.planRevision = ctx.taskPlan.planRevision;
    ctx.designReview = designReview;
    ctx.riskRegister = advanceRiskRegister({ phase: 'planning', risks: designReview.risks, at: new Date().toISOString() });

    finalizeDesignReviewProgress(ctx, designReview, revisedBeforeCoding);
    await emitStageSnapshot(ctx, 'design_review');
    if (ctx.needsHumanGate('design_review')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'design_review');
      return ctx;
    }
    if (ctx.isPauseRequested?.()) ctx.terminalResult = pauseAtSafeBoundary(ctx, 'coding');
    return ctx;
  },
};
