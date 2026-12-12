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
          ? '登记需求来源。开启人工确认或多角色讨论时，提交会议评审。'
          : '将原始需求直接交给需求规格节点。',
        artifactHashes: { 'requirements.md': ctx.reqHash },
        nextPromptPreview: ctx.effectiveRequirements.slice(0, 1500),
      }),
    });
    return ctx;
  },
};
