import { extractJsonObject } from '../llm.mjs';
import { buildReviewMessages, planReviewShards } from '../prompts/review.mjs';
import { isIndependentFinding, normalizeSeatIssues } from './issues.mjs';
import { attachIssueEvidence } from './evidence.mjs';
import { normalizeReviewChecklist } from './checklist.mjs';

function recordSeatPrompt(tracer, purpose, messages, res) {
  tracer?.recordPrompt('review', {
    role: 'review',
    purpose,
    model: res.receipt?.model,
    messages,
    responsePreview: res.content,
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });
}

function buildSeatEvidenceFiles(candidateFiles, httpTestCode, browserTestCode) {
  return [
    ...candidateFiles.filter(file => !['http.test.mjs', 'browser.test.mjs'].includes(file.path)),
    { path: 'http.test.mjs', content: httpTestCode },
    { path: 'browser.test.mjs', content: browserTestCode },
  ];
}

function isSeatReviewComplete({ knowledgeError, resolvedStaticAudit, check, parsed, issues, blockingCount }) {
  if (knowledgeError || resolvedStaticAudit.lint.status !== 'completed') return false;
  if (!check.complete || !Array.isArray(parsed.issues) || !['pass', 'fail'].includes(parsed.verdict)) return false;
  if (issues.some(issue => issue.evidenceStatus === 'unverified' && issue.originalSeverity === 'blocking')) return false;
  if (parsed.verdict === 'fail' && blockingCount === 0 && !issues.length) return false;
  if (check.items.some(item => item.status === 'fail') && blockingCount === 0) return false;
  return true;
}

function reviewChecklist(seat, parsed, summary) {
  // The independent review contract asks for a verdict, a summary and
  // findings. A formal panel still has to supply its individual checklists.
  if (!seat && summary && parsed.checklist === undefined) {
    return { items: [], status: 'not_requested', complete: true };
  }
  return normalizeReviewChecklist(parsed.checklist);
}

function reviewFinding(compact, issue, files, binding) {
  if (compact && issue.evidence === undefined && issue.severity === 'blocking') {
    return { ...issue, evidenceStatus: 'reported' };
  }
  return attachIssueEvidence(issue, files, binding);
}

function buildSeatRecord({
  seat, res, candidateFiles, httpTestCode, browserTestCode,
  resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
}) {
  let parsed;
  try { parsed = extractJsonObject(res.content); } catch { parsed = {}; }
  const compact = !seat && parsed.checklist === undefined;
  // Do not let normalization turn empty findings into invented code defects.
  if (compact && Array.isArray(parsed.issues) && !parsed.issues.every(isIndependentFinding)) {
    parsed.issues = null;
  }
  const seatId = seat?.id || 'independent';
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const evidenceFiles = buildSeatEvidenceFiles(candidateFiles, httpTestCode, browserTestCode);
  const issues = normalizeSeatIssues(parsed.issues, seatId, attempt)
    .map(issue => reviewFinding(compact, issue, evidenceFiles, { candidateCommit, sourceHash }));
  const blockingCount = issues.filter(i => i.severity === 'blocking').length;
  const check = reviewChecklist(seat, parsed, summary);
  const complete = isSeatReviewComplete({ knowledgeError, resolvedStaticAudit, check, parsed, issues, blockingCount });
  const seatVerdict = !complete ? 'incomplete' : blockingCount > 0 ? 'fail' : 'pass';
  return {
    seatId,
    title: seat?.title || '独立代码审查 Agent',
    verdict: seatVerdict,
    summary,
    checklist: check.items,
    checklistStatus: check.status,
    complete,
    issueCount: issues.length,
    blockingCount,
    durationMs: res.receipt?.durationMs ?? null,
    issues,
  };
}

function collectShardIssues(records) {
  const deduped = new Map();
  for (const rec of records) {
    for (const issue of rec.issues || []) {
      const key = `${issue.category}:${issue.key}`;
      const existing = deduped.get(key);
      if (!existing || (issue.severity === 'blocking' && existing.severity !== 'blocking')) {
        deduped.set(key, issue);
      }
    }
  }
  return [...deduped.values()];
}

function sumShardDurations(records) {
  const vals = records.map(r => r.durationMs).filter(v => v != null);
  return vals.length ? vals.reduce((acc, v) => acc + v, 0) : null;
}

function mergeShardSeatRecords(seat, records) {
  if (records.length === 1) return records[0];
  const issues = collectShardIssues(records);
  const blockingCount = issues.filter(i => i.severity === 'blocking').length;
  const complete = records.every(r => r.complete);
  return {
    seatId: seat?.id || 'independent',
    title: seat?.title || '独立代码审查 Agent',
    verdict: !complete ? 'incomplete' : (blockingCount > 0 ? 'fail' : 'pass'),
    summary: records.map((r, i) => `[分片 ${i + 1}/${records.length}] ${r.summary}`).filter(Boolean).join('；'),
    checklist: records.flatMap(r => r.checklist || []),
    checklistStatus: records.every(r => r.checklistStatus === 'not_requested') ? 'not_requested' : 'provided',
    complete,
    sharded: true,
    shardCount: records.length,
    issueCount: issues.length,
    blockingCount,
    durationMs: sumShardDurations(records),
    issues,
  };
}

export async function runReviewSeat({seat,llm,requirements,requirementsBaseline,candidateFiles,httpTestCode,browserTestCode,executionResult,
  resolvedStaticAudit,previousIssues,bugTracker,reviewScope,knowledge,knowledgeError,attempt,candidateCommit,sourceHash,tracer,signal,receipts}) {
  const basePurpose = seat
    ? `review_seat_${seat.id}`
    : (executionResult.allPassed ? 'independent_review' : 'failure_triage_review');
  const openTrackerIssues = bugTracker.filter(bug => bug.status !== 'closed' && !previousIssues.some(issue => issue.key === bug.key));
  const combinedPrevious = [...previousIssues, ...openTrackerIssues];
  const sourceFiles = reviewScope?.mode === 'incremental' ? reviewScope.files : candidateFiles;
  const shards = planReviewShards(sourceFiles);
  const shardList = shards.length > 1 ? shards : [null];
  const shardRecords = [];
  for (const shard of shardList) {
    const purpose = shard && shard.shardIndex > 1 ? `${basePurpose}_shard_${shard.shardIndex}` : basePurpose;
    const messages = buildReviewMessages({
      seat,
      requirements,
      requirementsBaseline,
      candidateFiles,
      httpTestCode,
      browserTestCode,
      executionResult,
      staticAudit: resolvedStaticAudit,
      previousIssues: combinedPrevious,
      reviewScope,
      codingChecklist: knowledge,
      shard,
    });
    const res = await llm.chat({
      signal,
      role: 'review',
      purpose,
      jsonMode: true,
      maxOutputTokens: seat ? 3072 : 4096,
      messages,
    });
    if (res.receipt) receipts.push(res.receipt);
    recordSeatPrompt(tracer, purpose, messages, res);
    shardRecords.push(buildSeatRecord({
      seat, res, candidateFiles, httpTestCode, browserTestCode,
      resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
    }));
  }
  const record = mergeShardSeatRecords(seat, shardRecords);
  const passedChecks = record.checklist.filter(c => c.status === 'pass').length;
  tracer?.log(
    'review',
    record.verdict === 'pass' ? 'success' : 'warn',
    'seat_done',
    `${record.title}完成审查，结论为 ${record.verdict}（阻塞 ${record.blockingCount} 项，总计 ${record.issueCount} 项` +
      (record.shardCount > 1 ? `，${record.shardCount} 分片` : '') +
      (record.checklist.length ? `，Checklist ${passedChecks}/${record.checklist.length} 通过）。` : '）。'),
    record.summary,
  );
  return record;
}
