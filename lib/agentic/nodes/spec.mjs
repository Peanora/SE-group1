import { buildHandoffContract } from '../context.mjs';
import { useSliceLifecycle, runOutlineStage } from '../slices/outline.mjs';
import { runSharedSpecStage } from '../workflow/shared-stages.mjs';
import { buildPmPlanMessages, planningSpecPayload } from '../prompts/planning.mjs';
import { emitStageSnapshot, pauseAtSafeBoundary, pauseForHumanGate } from './context.mjs';

function startSpecNodeTrace(ctx) {
  ctx.onProgress({
    phase: 'spec',
    workflowTemplate: ctx.template,
    message: ctx.trimmedIteration ? '正在结合用户修改意见更新设计规格…' : '正在基于需求基线生成结构化设计规格…',
  });
  const meeting = ctx.meetingResult;
  ctx.tracer.startNode('spec', {
    attempt: 1,
    summary: meeting && meeting.mode !== 'source'
      ? '读取多角色会议收敛 PRD 基线与原文快照，生成结构化设计规格（spec.md / spec.json）。'
      : '读取原始需求快照，生成结构化设计规格（spec.md / spec.json）。',
    inputContext: {
      fromNode: meeting ? 'meeting' : 'intake',
      requirementHash: ctx.reqHash,
      prdHash: meeting?.prdHash ?? null,
      prdItems: meeting?.prd?.inScope?.length ?? 0,
    },
  });
}

function finalizeSpecNodeTrace(ctx, specResult) {
  const { sliceOutline } = specResult.spec;
  const compiled = sliceOutline?.version === 2;
  const pmPromptPreview = compiled ? JSON.stringify({ outcomes: sliceOutline.outcomes }) : buildPmPlanMessages({
    requirements: ctx.effectiveRequirements,
    spec: specResult.spec,
  })[1]?.content ?? '';
  ctx.tracer.finishNode('spec', {
    status: 'passed',
    summary: `${specResult.spec.sliceOutline ? "全局概要已生成，接口响应将随各片评审冻结" : "设计规格已生成"}：${specResult.spec.requirements.length} 条需求条款、${specResult.spec.apiRoutes.length} 条接口契约、持久化=${specResult.spec.persistenceRequired ? 'SQLite' : '轻量'}。`,
    handoffToNext: buildHandoffContract({
      fromNode: 'spec',
      toNode: 'planning',
      summary: compiled ? '控制器按业务结果生成串行任务、写入范围和验收项。' : `交接结构化设计规格（${specResult.spec.requirements.length} 条 REQ）给 PM 架构与任务编排 Agent。`,
      artifactHashes: { 'spec.json': specResult.specHash },
      keyDecisions: specResult.spec.apiRoutes.slice(0, 12),
      payload: planningSpecPayload(specResult.spec),
      nextPromptPreview: pmPromptPreview,
    }),
  });
  ctx.onProgress({
    phase: 'spec_ready',
    workflowTemplate: ctx.template,
    spec: specResult.spec,
    specHash: specResult.specHash,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    message: `设计规格已生成（${specResult.spec.requirements.length} 条需求条款）。`,
  });
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const specNode = {
  id: 'spec',

  shouldRun(ctx) {
    return !ctx.gfResume?.specResult;
  },

  async run(ctx) {
    startSpecNodeTrace(ctx);
    const specResult = useSliceLifecycle(ctx) ? await runOutlineStage(ctx) : await runSharedSpecStage({
      llm: ctx.guardedLlm('spec'),
      requirements: ctx.effectiveRequirements,
      meeting: ctx.meetingResult,
      tracer: ctx.tracer,
      signal: ctx.combinedSignal,
    });
    ctx.specResult = specResult;
    finalizeSpecNodeTrace(ctx, specResult);
    await emitStageSnapshot(ctx, 'spec');
    if (ctx.needsHumanGate('spec')) {
      ctx.terminalResult = pauseForHumanGate(ctx, 'spec');
      return ctx;
    }
    if (ctx.isPauseRequested?.()) {
      ctx.terminalResult = pauseAtSafeBoundary(ctx, 'planning');
    }
    return ctx;
  },
};
