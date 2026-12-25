import { buildMeetingAudit, buildMeetingHandoff, registerMeetingArtifacts } from './meeting-evidence.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { runRequirementsMeeting } from '../meeting.mjs';
import { captureRequirements } from '../spec/intake.mjs';
import { resolveEfficientMeetingPlan } from '../workflow/strategy.mjs';
import { collectDeliveryResult, emitStageSnapshot, pauseAtSafeBoundary } from './context.mjs';

async function applyApprovedPrd(ctx) {
  const meetingResult = ctx.resumeFrom.meetingResult;
  ctx.meetingResult = meetingResult;
  registerMeetingArtifacts(ctx.tracer, meetingResult);
  const approval = ctx.resumeFrom.approval ?? {};
  meetingResult.approval = approval;
  const approver = approval.approvedBy || 'Product Owner';
  const noteSuffix = approval.note ? `（备注：${approval.note}）` : '';
  const prd = meetingResult.prd;
  ctx.tracer.finishNode('meeting', {
    status: 'passed',
    summary: `${approver} 已批准第 ${meetingResult.round ?? 1} 轮 PRD 基线（SHA-256 ${String(meetingResult.prdHash || '').slice(0, 12)}）${noteSuffix}，进入设计规格阶段。`,
    meetingAudit: buildMeetingAudit(ctx, meetingResult),
    proof: { approval },
    handoffToNext: buildMeetingHandoff(
      ctx,
      meetingResult,
      `交接人工已确认的 PRD 基线（${prd.inScope.length} 条需求 + ${prd.personas?.length ?? 0} 类画像 + ${prd.nonFunctionalRequirements?.length ?? 0} 条 NFR）给设计规格 Agent。`,
    ),
  });
  await emitStageSnapshot(ctx, 'meeting');
  return ctx;
}

function pauseForPrdApproval(ctx, meetingResult, meetingRound, meetingAudit, handoff) {
  const prd = meetingResult.prd;
  ctx.tracer.finishNode('meeting', {
    status: 'awaiting_approval',
    summary: meetingResult.mode === 'source' ? '已按原文登记需求基线，等待人工确认。' : `第 ${meetingRound} 轮需求会议已收敛 PRD 基线（${prd.inScope.length} 条需求、${prd.personas?.length ?? 0} 类 Persona、${prd.scenarios?.length ?? 0} 个场景、${prd.nonFunctionalRequirements?.length ?? 0} 条 NFR），暂停等待人工确认。`,
    meetingAudit,
    handoffToNext: handoff,
  });
  ctx.onProgress({
    phase: 'awaiting_prd_approval',
    workflowTemplate: ctx.template,
    meeting: prd,
    prdHash: meetingResult.prdHash,
    meetingRound,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    usage: summarizeReceipts(ctx.allReceipts),
    message: meetingResult.mode === 'source' ? '已按原文登记需求基线，等待人工确认。' : `第 ${meetingRound} 轮需求讨论会已完成并生成 PRD（${prd.inScope.length} 条需求），等待人工确认后进入设计规格。`,
  });
  ctx.terminalResult = collectDeliveryResult(ctx, {
    status: 'awaiting_prd_approval',
    phase: 'awaiting_prd_approval',
    delivery: null,
    releaseVerification: null,
    zipBytes: null,
    error: null,
  });
  return ctx;
}

function resolveMeetingRunConfig(ctx) {
  if (ctx.meetingDraft) {
    const { round, revisionFeedback, previousPrd } = ctx.meetingDraft;
    return { isRevise: round > 1, meetingRound: round, revisionFeedback, previousPrd };
  }
  const isRevise = ctx.resumeFrom?.mode === 'revise_meeting';
  if (!isRevise) {
    return { isRevise: false, meetingRound: 1, revisionFeedback: ctx.nodeNotes?.meeting ?? ctx.nodeNotes?.intake ?? null, previousPrd: null };
  }
  return {
    isRevise: true,
    meetingRound: Math.max(2, Number(ctx.resumeFrom.round || 2)),
    revisionFeedback: String(ctx.resumeFrom.revisionFeedback || '').trim(),
    previousPrd: ctx.resumeFrom.previousPrd ?? null,
  };
}

function startMeetingNodeTrace(ctx, { isRevise, meetingRound, revisionFeedback }) {
  ctx.onProgress({
    phase: 'meeting',
    workflowTemplate: ctx.template,
    meetingRound,
    message: isRevise
      ? `第 ${meetingRound} 轮多角色需求修订会议进行中（根据人工修订意见重新收敛 PRD）…`
      : '多角色需求评审会议进行中（产品 / 架构 / 测试三席并发讨论 + 主持人收敛 PRD）…',
  });
  ctx.tracer.startNode('meeting', {
    attempt: meetingRound,
    summary: isRevise
      ? `第 ${meetingRound} 轮修订：根据 Product Owner 意见重新召集三席提案并收敛 PRD 基线。`
      : '产品经理、系统架构师、测试负责人三席并发提案并由主持人收敛为标准 PRD 基线。',
    inputContext: {
      fromNode: isRevise ? 'prd_approval_gate' : 'intake',
      requirementHash: ctx.reqHash,
      requirementChars: ctx.effectiveRequirements.length,
      meetingRound,
      ...(revisionFeedback ? { revisionFeedback } : {}),
    },
  });
}

async function finishMeetingPassed(ctx, prd, meetingAudit, handoff, sourceSummary = null) {
  ctx.tracer.finishNode('meeting', {
    status: 'passed',
    summary: sourceSummary ?? `三席并发讨论完成并收敛为标准 PRD 基线（${prd.inScope.length} 条需求、${prd.personas?.length ?? 0} 类 Persona、${prd.scenarios?.length ?? 0} 个场景、${prd.nonFunctionalRequirements?.length ?? 0} 条 NFR、${prd.acceptanceCriteria.length} 条 AC）。`,
    meetingAudit,
    handoffToNext: handoff,
  });
  await emitStageSnapshot(ctx, 'meeting');
  if (ctx.isPauseRequested?.()) {
    ctx.terminalResult = pauseAtSafeBoundary(ctx, 'spec');
    return ctx;
  }
  ctx.onProgress({
    phase: 'meeting_ready',
    workflowTemplate: ctx.template,
    meeting: prd,
    nodeTraces: ctx.tracer.snapshot(),
    artifacts: ctx.tracer.listArtifacts(),
    message: sourceSummary ?? `需求讨论会议收敛完成：已生成会议纪要与标准 PRD 基线（${prd.inScope.length} 条范围条目）。`,
  });
  return ctx;
}

async function registerSourceBaseline(ctx, customReason = null) {
  ctx.onProgress({ phase: 'meeting', message: '正在登记原始需求和来源编号。' });
  ctx.tracer.startNode('meeting', { attempt: 1, summary: '从原文提取需求基线', inputContext: { requirementHash: ctx.reqHash } });
  const meeting = captureRequirements(ctx.effectiveRequirements);
  const decision = {
    id: 'D-001',
    topic: '需求分析模式分流',
    ruling: '跳过固定三席会议，直接按原文锁定需求基线',
    rationale: customReason || ctx.strategy?.reason || '需求边界明确，无需多轮群聊消耗上下文',
    owner: '主 Agent',
    relatedPrdIds: meeting.prd.inScope.map(item => item.id),
  };
  meeting.decisions = [decision];
  ctx.decisions = [...(ctx.decisions ?? []), decision];
  ctx.meetingResult = meeting;
  registerMeetingArtifacts(ctx.tracer, meeting);
  const summary = '已登记 ' + meeting.prd.inScope.length + ' 项原始需求。未调用模型进行提案或投票。';
  const audit = { ...buildMeetingAudit(ctx, meeting), mode: 'source', enableCrossCritique: false };
  const handoff = buildMeetingHandoff(ctx, meeting, summary);
  if (ctx.prdGateEnabled || audit.blockers.length) return pauseForPrdApproval(ctx, meeting, 1, audit, handoff);
  return finishMeetingPassed(ctx, meeting.prd, audit, handoff, summary);
}

function recordCompactKickoffDecision(ctx, meetingResult, reason) {
  const decision = {
    id: 'D-001',
    topic: '单次综合需求收敛',
    ruling: '采用单次综合会议收敛 PRD 基线、决策与待决项（省略多轮群聊与投票）',
    rationale: reason || ctx.strategy?.reason || '高效准备模式：控制前置上下文与调用消耗',
    owner: '主 Agent',
    relatedPrdIds: meetingResult.prd.inScope.map(item => item.id),
  };
  meetingResult.decisions = [...(meetingResult.decisions ?? []), decision];
  ctx.decisions = [...(ctx.decisions ?? []), decision];
}

async function executeCompactKickoffMeeting(ctx, reason = null) {
  const config = resolveMeetingRunConfig(ctx);
  startMeetingNodeTrace(ctx, config);
  const meetingResult = await runRequirementsMeeting({
    ...meetingCallOptions(ctx, config, true),
    compactKickoff: true,
    enableCritiqueRound: false,
    enableConsensusVote: false,
  });
  recordCompactKickoffDecision(ctx, meetingResult, reason);
  ctx.meetingResult = meetingResult;
  ctx.meetingDraft = null;
  registerMeetingArtifacts(ctx.tracer, meetingResult);

  const prd = meetingResult.prd;
  const summary = `单次综合会议完成并收敛 PRD 基线（${prd.inScope.length} 条需求、${prd.nonFunctionalRequirements?.length ?? 0} 条 NFR、${prd.acceptanceCriteria.length} 条 AC，仅 1 次模型调用）。`;
  const handoff = buildMeetingHandoff(ctx, meetingResult, summary);
  const meetingAudit = { ...buildMeetingAudit(ctx, meetingResult), mode: 'compact_kickoff', enableCrossCritique: false };
  if (ctx.prdGateEnabled || meetingAudit.blockers.length) {
    return pauseForPrdApproval(ctx, meetingResult, config.meetingRound, meetingAudit, handoff);
  }
  return finishMeetingPassed(ctx, prd, meetingAudit, handoff, summary);
}

function recordRoundtableDecision(ctx, meetingResult) {
  const decision = {
    id: 'D-001',
    topic: '聚焦议题短圆桌收敛',
    ruling: '三席独立给出关键观点，由主 Agent 一次性汇总裁决（省略冗余互评与投票轮）',
    rationale: ctx.strategy?.reason || '聚焦关键风险议题，控制讨论成本',
    owner: '主 Agent',
    relatedPrdIds: meetingResult.prd.inScope.map(item => item.id),
  };
  meetingResult.decisions = [decision];
  ctx.decisions = [...(ctx.decisions ?? []), decision];
}

function meetingCallOptions(ctx, config, focusedRoundtable) {
  return {
    llm: ctx.guardedLlm('spec', undefined, { nodeId: 'meeting' }),
    requirements: ctx.effectiveRequirements,
    iterationFeedback: ctx.trimmedIteration,
    revisionFeedback: config.revisionFeedback,
    previousPrd: config.previousPrd,
    parentBaselineId: ctx.meetingDraft?.parentBaselineId ?? ctx.resumeFrom?.parentBaselineId ?? null,
    meetingDraft: ctx.meetingDraft,
    saveMeetingDraft: async draft => {
      ctx.meetingDraft = draft;
      await emitStageSnapshot(ctx, 'meeting');
    },
    round: config.meetingRound,
    enableCritiqueRound: focusedRoundtable ? false : ctx.workflowGraph?.enableCrossCritique !== false,
    enableConsensusVote: !focusedRoundtable,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  };
}

async function executeRequirementsMeeting(ctx) {
  const config = resolveMeetingRunConfig(ctx);
  startMeetingNodeTrace(ctx, config);
  const focusedRoundtable = ctx.strategy?.intake === 'focused_roundtable' && !ctx.workflowGraph;
  const meetingResult = await runRequirementsMeeting(meetingCallOptions(ctx, config, focusedRoundtable));
  if (focusedRoundtable) recordRoundtableDecision(ctx, meetingResult);
  ctx.meetingResult = meetingResult;
  ctx.meetingDraft = null;
  registerMeetingArtifacts(ctx.tracer, meetingResult);

  const prd = meetingResult.prd;
  const handoff = buildMeetingHandoff(
    ctx,
    meetingResult,
    `交接已收敛 PRD 基线（${prd.inScope.length} 条需求 + ${prd.personas?.length ?? 0} 类画像 + ${prd.nonFunctionalRequirements?.length ?? 0} 条 NFR + ${prd.outOfScope.length} 条防幻觉排除项）给设计规格 Agent。`,
  );
  const meetingAudit = buildMeetingAudit(ctx, meetingResult);
  if (ctx.prdGateEnabled || meetingAudit.blockers.length) {
    return pauseForPrdApproval(ctx, meetingResult, config.meetingRound, meetingAudit, handoff);
  }
  return finishMeetingPassed(ctx, prd, meetingAudit, handoff);
}

async function runEfficientMeeting(ctx) {
  if (ctx.resumeFrom?.mode === 'revise_meeting') {
    return executeCompactKickoffMeeting(ctx, '高效准备模式：按人工修订意见执行单次综合修订');
  }
  const plan = resolveEfficientMeetingPlan(ctx.effectiveRequirements, { approach: ctx.strategy?.approach });
  ctx.tracer.log('intake', 'info', 'preparation_plan', plan.reason, JSON.stringify({ preparationMode: ctx.preparationMode, meetingPlan: plan.mode }));
  if (plan.mode === 'source') return registerSourceBaseline(ctx, plan.reason);
  if (plan.mode === 'compact_kickoff') return executeCompactKickoffMeeting(ctx, plan.reason);
  return executeRequirementsMeeting(ctx);
}

function shouldRegisterLegacySource(ctx) {
  if (ctx.resumeFrom?.mode === 'revise_meeting') return false;
  if (ctx.strategy?.intake === 'source' && !ctx.meetingDraft) {
    ctx.tracer.log('intake', 'info', 'workflow_strategy', ctx.strategy.reason, JSON.stringify(ctx.strategy));
    return true;
  }
  return ctx.workflowGraph?.meetingMode === 'source' && !ctx.prdGateEnabled;
}

/** @type {import('./context.mjs').DeliveryNodeHandler} */
export const meetingNode = {
  id: 'meeting',

  shouldRun(ctx) {
    if (ctx.gfResume?.meetingResult) return false;
    if (ctx.resumeFrom?.mode === 'approve_prd' && ctx.resumeFrom.meetingResult?.prd) return true;
    return Boolean(ctx.runMeeting);
  },

  onSkip(ctx) {
    if (!ctx.meetingResult) {
      ctx.tracer.finishNode('meeting', {
        status: 'skipped',
        summary: '当前为轻量快速工作流（fast），已按用户选择跳过多角色需求讨论会议。',
      });
    }
    return ctx;
  },

  async run(ctx) {
    if (ctx.resumeFrom?.mode === 'approve_prd' && ctx.resumeFrom.meetingResult?.prd) {
      return applyApprovedPrd(ctx);
    }
    if (ctx.workflowGraph?.meetingMode === 'compact_kickoff') {
      return executeCompactKickoffMeeting(ctx, '工作流配置指定单次综合会议模式');
    }
    if (ctx.preparationMode === 'efficient' && !ctx.meetingDraft) {
      return runEfficientMeeting(ctx);
    }
    if (shouldRegisterLegacySource(ctx)) return registerSourceBaseline(ctx);
    return executeRequirementsMeeting(ctx);
  },
};
