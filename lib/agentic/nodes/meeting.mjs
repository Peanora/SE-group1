import { meetingBlockers } from '../requirements-context.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { runRequirementsMeeting } from '../meeting.mjs';
import { captureRequirements } from '../spec/intake.mjs';
import { buildSpecMessages } from '../prompts/spec.mjs';
import { collectDeliveryResult, emitStageSnapshot, pauseAtSafeBoundary } from './context.mjs';

function buildMeetingAudit(ctx, meetingResult) {
  return {
    enableCrossCritique: ctx.workflowGraph?.enableCrossCritique !== false,
    critiques: meetingResult.critiques || [],
    blockers: meetingBlockers(meetingResult),
    sourceSegments: meetingResult.sourceSegments ?? [],
    proposals: meetingResult.seatOutputs ?? meetingResult.seats ?? [],
    consensusVotes: meetingResult.consensusVotes ?? [],
    round: meetingResult.round ?? 1,
    prd: meetingResult.prd ?? null,
    mode: meetingResult.mode ?? 'discussion',
    evidenceAudit: meetingResult.evidenceAudit || null,
    baseline: meetingResult.baseline || null,
  };
}

function registerMeetingArtifacts(tracer, meetingResult) {
  if (meetingResult.minutesMarkdown) {
    tracer.registerArtifact({
      nodeId: 'meeting',
      name: 'meeting-minutes.md',
      title: meetingResult.mode === 'source' ? '需求来源记录' : '多角色需求讨论纪要',
      stageId: 'meeting',
      kind: 'markdown',
      content: meetingResult.minutesMarkdown,
    });
  }
  if (meetingResult.prdMarkdown) {
    tracer.registerArtifact({
      nodeId: 'meeting',
      name: 'prd.md',
      title: '收敛产品需求基线（PRD）',
      stageId: 'meeting',
      kind: 'markdown',
      content: meetingResult.prdMarkdown,
    });
  }
}

function buildMeetingHandoff(ctx, meetingResult, summary) {
  const specMessagesPreview = buildSpecMessages({
    requirements: ctx.effectiveRequirements,
    meeting: meetingResult,
  })[1]?.content ?? '';
  return buildHandoffContract({
    fromNode: 'meeting',
    toNode: 'spec',
    summary,
    artifactHashes: {
      ...(meetingResult.minutesMarkdown ? { 'meeting-minutes.md': digestText(meetingResult.minutesMarkdown) } : {}),
      'prd.md': meetingResult.prdHash,
    },
    keyDecisions: meetingResult.prd.decisions.map(d => `${d.topic}: ${d.resolution}`),
    constraints: meetingResult.prd.outOfScope,
    nextPromptPreview: specMessagesPreview,
  });
}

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
    summary: `第 ${meetingRound} 轮需求会议已收敛 PRD 基线（${prd.inScope.length} 条需求、${prd.personas?.length ?? 0} 类 Persona、${prd.scenarios?.length ?? 0} 个场景、${prd.nonFunctionalRequirements?.length ?? 0} 条 NFR），暂停等待人工确认。`,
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
    message: `第 ${meetingRound} 轮需求讨论会已完成并生成 PRD（${prd.inScope.length} 条需求），等待人工确认后进入设计规格。`,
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

async function registerSourceBaseline(ctx) {
  ctx.onProgress({ phase: 'meeting', message: '正在登记原始需求和来源编号。' });
  ctx.tracer.startNode('meeting', { attempt: 1, summary: '从原文提取需求基线', inputContext: { requirementHash: ctx.reqHash } });
  const meeting = captureRequirements(ctx.effectiveRequirements);
  ctx.meetingResult = meeting;
  registerMeetingArtifacts(ctx.tracer, meeting);
  const summary = '已登记 ' + meeting.prd.inScope.length + ' 项原始需求。未调用模型进行提案或投票。';
  const audit = { ...buildMeetingAudit(ctx, meeting), mode: 'source', enableCrossCritique: false };
  return finishMeetingPassed(ctx, meeting.prd, audit, buildMeetingHandoff(ctx, meeting, summary), summary);
}

async function executeRequirementsMeeting(ctx) {
  const config = resolveMeetingRunConfig(ctx);
  startMeetingNodeTrace(ctx, config);

  const meetingResult = await runRequirementsMeeting({
    llm: ctx.guardedLlm('spec'),
    requirements: ctx.effectiveRequirements,
    revisionFeedback: config.revisionFeedback,
    previousPrd: config.previousPrd,
    parentBaselineId: ctx.resumeFrom?.parentBaselineId ?? null,
    round: config.meetingRound,
    enableCritiqueRound: ctx.workflowGraph?.enableCrossCritique !== false,
    tracer: ctx.tracer,
    signal: ctx.combinedSignal,
  });
  ctx.meetingResult = meetingResult;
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
    if (ctx.workflowGraph?.meetingMode === 'source' && !ctx.prdGateEnabled && ctx.resumeFrom?.mode !== 'revise_meeting') {
      return registerSourceBaseline(ctx);
    }
    return executeRequirementsMeeting(ctx);
  },
};
