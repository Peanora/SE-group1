// Receipts and failed attempts are distinct from model roles and recovery checkpoints.
export function deliveryCounts(attempts = []) {
  const candidates = attempts.filter(a => a.status !== 'coding_partial_recovery');
  return { candidates, partialRecoveries: attempts.length - candidates.length };
}

function failureSummary(row, triage, failure) {
  return String(triage?.summary || row.error || failure?.message || '').slice(0, 320);
}

function describeFailure(row, triage = {}, failure = {}) {
  return {
    node: triage.nodeId ?? row.routedBy ?? 'coding',
    candidateCommit: row.candidateCommit ?? null, sourceHash: row.sourceHash ?? null,
    classification: triage.classification ?? row.routing ?? row.status,
    name: failure.name, summary: failureSummary(row, triage, failure),
    observation: String(failure.message ?? '').slice(0, 320),
    target: triage.faultTarget || null, scriptHash: triage.scriptHash ?? row.frozenChecks?.scriptHash ?? null,
  };
}

function observedFailure(row) {
  return row.frozenChecks?.failure ?? row.http?.failures?.[0] ?? row.browser?.failures?.[0];
}

export function firstFailure(attempts = []) {
  for (const row of attempts) {
    const triage = row.triage?.triageHistory?.[0] ?? row.triage;
    if (row.status === 'coding_partial_recovery') continue;
    const failure = triage?.failure ?? observedFailure(row);
    if (!failure && !triage && !row.error) continue;
    return describeFailure(row, triage, failure);
  }
  return null;
}

export function failureBrief(attempts) {
  const { partialRecoveries } = deliveryCounts(attempts);
  const first = firstFailure(attempts);
  const lines = partialRecoveries ? ['- 局部恢复 ' + partialRecoveries + ' 次，单独计数。'] : [];
  if (!first) return lines;
  const parts = [first.node, first.name, first.classification, first.summary,
    first.observation !== first.summary && first.observation, first.target, first.candidateCommit?.slice(0, 10)];
  return [...lines, '- 首次异常 · ' + parts.filter(Boolean).join(' · ').replace(/\s+/gu, ' ').slice(0, 540)];
}
