import { buildHandoffContract } from '../context.mjs';
import { jsonPretty } from './context.mjs';

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const intakeNode = {
  id: 'intake',

  shouldRun(ctx) {
    return !ctx.resumeFrom;
  },

  run(ctx) {
    const { score, assessedTier, selectedTier, mode, codingMode } = ctx.complexityAssessment;
    const { maxTotalCalls } = ctx.limits;
    ctx.tracer.log('intake', 'info', 'complexity_assessment',
      `任务复杂度 ${score}/100，执行轨道 ${selectedTier}（${mode}），模型调用上限 ${maxTotalCalls}。`,
      { score, assessedTier, selectedTier, mode, codingMode, maxTotalCalls });
    ctx.tracer.registerArtifact({
      nodeId: 'intake', name: 'complexity-assessment.json', title: '任务复杂度评估与双轨路由决策',
      stageId: 'intake', kind: 'json', content: jsonPretty(ctx.complexityAssessment),
    });
    ctx.tracer.registerArtifact({
      nodeId: 'intake',
      name: 'requirements.md',
      title: '原始需求基线快照',
      stageId: 'intake',
      kind: 'markdown',
      content: ctx.effectiveRequirements,
    });
    ctx.tracer.finishNode('intake', {
      status: 'passed',
      summary: `已锁定需求基线（${ctx.effectiveRequirements.length} 字符，SHA-256 ${ctx.reqHash.slice(0, 12)}）。`,
      handoffToNext: buildHandoffContract({
        fromNode: 'intake',
        toNode: ctx.runMeeting ? 'meeting' : 'spec',
        summary: ctx.runMeeting
          ? '将原始需求快照交接至多角色需求讨论会议（产品/架构/测试三席并发提案）。'
          : '轻量快速模板：将原始需求直接交接至需求规格 Agent。',
        artifactHashes: { 'requirements.md': ctx.reqHash },
        nextPromptPreview: ctx.effectiveRequirements.slice(0, 1500),
      }),
    });
    return ctx;
  },
};
