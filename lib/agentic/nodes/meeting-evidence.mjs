import { meetingBlockers } from '../requirements-context.mjs';
import { buildHandoffContract, digestText } from '../context.mjs';
import { buildSpecMessages } from '../prompts/spec.mjs';

export function buildMeetingAudit(ctx, meetingResult) {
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

export function registerMeetingArtifacts(tracer, meetingResult) {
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

export function buildMeetingHandoff(ctx, meetingResult, summary) {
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
