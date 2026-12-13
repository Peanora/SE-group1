// Send the decisions and measurable outcomes, without replaying the transcript.
export function requirementsContext(meeting) {
  if (!meeting?.prd || meeting.mode === 'source') return null;
  const { inScope, decisions, acceptanceCriteria, outOfScope, openIssues } = meeting.prd;
  return {
    hash: meeting.prdHash, round: meeting.round ?? 1,
    scope: (inScope ?? []).map(({ id, priority, title, requirement, sourceIds }) => ({ id, priority, title, requirement, sourceIds })),
    decisions: (decisions ?? []).map(({ topic, resolution }) => ({ topic, resolution })),
    acceptanceCriteria: acceptanceCriteria ?? [], outOfScope: outOfScope ?? [],
    issues: (openIssues ?? []).filter(issue => issue.source !== 'unsourced_metric'), disposition: meeting.approval?.note ?? null,
  };
}

export function metricSources(requirements, meeting) {
  const clauses = meeting?.prd?.nonFunctionalRequirements ?? [];
  return [...new Set([requirements, meeting?.approval?.note, ...clauses.map(item => item.testableClause)]
    .filter(Boolean).flatMap(value => String(value).split(/\n/u)))].join('\n');
}

export function meetingBlockers(meeting) {
  if (meeting?.mode === 'source') return [];
  const reasons = [];
  if (!meeting?.prd?.inScope?.length) reasons.push('主持人没有给出可验收的需求条款，请提交修订意见。');
  const contested = (meeting?.consensusVotes ?? []).filter(row => row.hasOpposition);
  if (contested.length) reasons.push('仍有反对票，请修订或写明处理决定。涉及 ' + contested.map(row => row.prdId).join('、'));
  return reasons;
}

export function compactScopeForBatch(baseline, items) {
  if (!baseline) return null;
  const ids = new Set(items.map(item => item.prdId).filter(Boolean));
  return { ...baseline, scope: baseline.scope.filter(item => !ids.size || ids.has(item.id)) };
}

export function nodeRequirements(ctx, id) {
  const note = ctx.nodeNotes?.[id];
  if (!note) return ctx.effectiveRequirements;
  return ctx.effectiveRequirements + '\n\n## 本节点的修订意见（仅供本步骤参考，不改变已确认的需求和验收标准）\n' + note;
}

export function validatePrdDecision(input, data) {
  const expectedPrdHash = typeof input?.expectedPrdHash === 'string' && input.expectedPrdHash.trim()
    ? input.expectedPrdHash.trim()
    : null;
  if (expectedPrdHash && data.currentPrdHash && expectedPrdHash !== data.currentPrdHash) {
    throw Object.assign(new Error('PRD 基线版本已变化，请刷新页面核对最新 PRD 后再批准。'), { status: 409 });
  }
  const note = typeof input?.note === 'string' ? input.note.trim().slice(0, 1000) : '';
  if (!data.meetingResult.prd.inScope?.length) throw Object.assign(new Error('尚无可批准的需求条款，请提交修订意见。'), { status: 409 });
  if (!note && data.meetingResult.consensusVotes?.some(row => row.hasOpposition)) {
    throw Object.assign(new Error('请说明反对意见如何处理，或提交修订意见。'), { status: 400 });
  }
  return note;
}
