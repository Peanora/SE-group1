// Send the decisions and measurable outcomes, without replaying the transcript.
export function requirementsContext(meeting) {
  if (!meeting?.prd || meeting.mode === 'source') return null;
  const { inScope, decisions, acceptanceCriteria, outOfScope, openIssues } = meeting.prd;
  return {
    hash: meeting.prdHash, round: meeting.round ?? 1,
    scope: (inScope ?? []).map(({ id, priority, title, requirement, sourceIds, evidenceVerified, evidenceStatus, evidenceCheck }) => ({
      id,
      priority,
      title,
      requirement,
      sourceIds,
      ...(typeof evidenceVerified === 'boolean' ? { evidenceVerified } : {}),
      ...(evidenceStatus ? { evidenceStatus } : {}),
      ...(evidenceCheck?.reasons?.length ? { evidenceReasons: evidenceCheck.reasons.map(r => r.kind) } : {}),
    })),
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

function collectSeatBlockers(meeting, reasons) {
  const seats = Array.isArray(meeting?.seatOutputs) ? meeting.seatOutputs : [];
  if (!seats.length) return;
  const failedSeats = seats.filter(s => s?.parseFailed);
  if (failedSeats.length) {
    reasons.push('部分席位提案解析失败，请重试或补充确认：' + failedSeats.map(s => s.title || s.seatId).join('、'));
  } else if (seats.every(s => !s?.proposals?.length)) {
    reasons.push('三席均未输出有效提案，不能视为完整会议讨论，请重试或写明裁决。');
  }
}

function formatBlockerItem(item) {
  const kinds = Array.isArray(item?.evidenceCheck?.reasons)
    ? [...new Set(item.evidenceCheck.reasons.map(r => r.kind).filter(Boolean))]
    : [];
  return kinds.length ? `${item.id}(${kinds.join('/')})` : item.id;
}

function collectEvidenceBlockers(inScope, reasons) {
  const flagged = (inScope ?? []).filter(item => {
    if (item?.evidenceStatus === 'elaborated' && item?.evidenceVerified === true) return false;
    return item?.evidenceVerified === false || (item?.evidenceStatus && item.evidenceStatus !== 'verified');
  });
  if (!flagged.length) return;
  const conflicted = flagged.filter(item => item.evidenceStatus === 'conflicted');
  const unsupported = flagged.filter(item => item.evidenceStatus === 'unsupported');
  const needsReview = flagged.filter(item => item.evidenceStatus === 'needs_review' || item.evidenceStatus === 'inferred');
  const missing = flagged.filter(item => !['conflicted', 'unsupported', 'needs_review', 'inferred'].includes(item.evidenceStatus));

  if (conflicted.length) {
    reasons.push('以下需求与引用原文依据存在语义冲突（conflicted），请人工复核并修订或写明裁决：' + conflicted.map(formatBlockerItem).join('、'));
  }
  if (unsupported.length) {
    reasons.push('以下需求缺少核实的原文依据或包含原文未支持的附加功能（unsupported），请人工核对并写明裁决或修订：' + unsupported.map(formatBlockerItem).join('、'));
  }
  if (needsReview.length) {
    reasons.push('以下需求与原文依据的语义对应未确定（needs_review），请人工核对并写明裁决或修订：' + needsReview.map(formatBlockerItem).join('、'));
  }
  if (missing.length) {
    reasons.push('以下需求缺少核实的原文依据（unverified），请人工核对并写明裁决或修订：' + missing.map(formatBlockerItem).join('、'));
  }
}

function collectVoteAndEvidenceBlockers(meeting, reasons) {
  const votes = Array.isArray(meeting?.consensusVotes) ? meeting.consensusVotes : [];
  const contested = votes.filter(row => row?.hasOpposition);
  if (contested.length) reasons.push('仍有反对票，请修订或写明处理决定。涉及 ' + contested.map(row => row.prdId).join('、'));
  const incompleteVotes = votes.filter(row => row?.outcome === 'incomplete' || Number(row?.notProvidedCount) > 0);
  if (incompleteVotes.length) {
    reasons.push('存在缺票/不完整表决，请重新表决或写明人工裁决。涉及 ' + incompleteVotes.map(row => row.prdId).join('、'));
  }
  collectEvidenceBlockers(meeting?.prd?.inScope, reasons);
}

export function meetingBlockers(meeting) {
  if (meeting?.mode === 'source') return [];
  const reasons = [];
  if (!meeting?.prd?.inScope?.length) reasons.push('主持人没有给出可验收的需求条款，请提交修订意见。');
  collectSeatBlockers(meeting, reasons);
  collectVoteAndEvidenceBlockers(meeting, reasons);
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
  const blockers = meetingBlockers(data.meetingResult);
  if (!note && blockers.length) {
    throw Object.assign(new Error('存在未决阻塞项，请说明处理决定或提交修订意见：' + blockers.join('；')), { status: 400 });
  }
  return note;
}
