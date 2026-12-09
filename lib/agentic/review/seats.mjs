import { extractJsonObject } from '../llm.mjs';
import { buildReviewMessages } from '../prompts/review.mjs';
import { normalizeSeatIssues } from './issues.mjs';
import { attachIssueEvidence } from './evidence.mjs';
import { normalizeReviewChecklist } from './checklist.mjs';

export async function runReviewSeat({seat,llm,requirements,candidateFiles,httpTestCode,browserTestCode,executionResult,
  resolvedStaticAudit,previousIssues,bugTracker,reviewScope,knowledge,knowledgeError,attempt,candidateCommit,sourceHash,tracer,signal,receipts}) {
  const purpose = seat
    ? `review_seat_${seat.id}`
    : (executionResult.allPassed ? 'independent_review' : 'failure_triage_review');
  const messages = buildReviewMessages({
    seat,
    requirements,
    candidateFiles,
    httpTestCode,
    browserTestCode,
    executionResult,
    staticAudit: resolvedStaticAudit,
    previousIssues: [...previousIssues, ...bugTracker.filter(bug => bug.status !== 'closed' && !previousIssues.some(issue => issue.key === bug.key))],
    reviewScope,
    codingChecklist: knowledge,
  });
  const res = await llm.chat({
    signal,
    role: 'review',
    purpose,
    jsonMode: true,
    maxOutputTokens: 3072,
    messages,
  });
  if (res.receipt) receipts.push(res.receipt);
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
  let parsed;
  try { parsed = extractJsonObject(res.content); } catch { parsed = {}; }
  const evidenceFiles = [...candidateFiles.filter(file => !['http.test.mjs', 'browser.test.mjs'].includes(file.path)),
    { path: 'http.test.mjs', content: httpTestCode }, { path: 'browser.test.mjs', content: browserTestCode }];
  const issues = normalizeSeatIssues(parsed.issues, seat?.id || 'panel', attempt)
    .map(issue => attachIssueEvidence(issue, evidenceFiles, { candidateCommit, sourceHash }));
  const blockingCount = issues.filter(i => i.severity === 'blocking').length;
  const check = normalizeReviewChecklist(parsed.checklist);
  const complete = !knowledgeError && resolvedStaticAudit.lint.status === 'completed' && check.complete && Array.isArray(parsed.issues) && ['pass', 'fail'].includes(parsed.verdict)
    && !issues.some(issue => issue.evidenceStatus === 'unverified' && issue.originalSeverity === 'blocking')
    && !(parsed.verdict === 'fail' && blockingCount === 0 && !issues.length)
    && !(check.items.some(item => item.status === 'fail') && blockingCount === 0);
  const seatVerdict = !complete ? 'incomplete' : blockingCount > 0 ? 'fail' : 'pass';
  const checklist = check.items;
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const record = {
    seatId: seat?.id || 'panel',
    title: seat?.title || '独立代码审查 Agent',
    verdict: seatVerdict,
    summary,
    checklist,
    checklistStatus: check.status,
    complete,
    issueCount: issues.length,
    blockingCount,
    durationMs: res.receipt?.durationMs ?? null,
    issues,
  };
  tracer?.log(
    'review',
    seatVerdict === 'pass' ? 'success' : 'warn',
    'seat_done',
    `${record.title}完成审查：${seatVerdict}（阻塞 ${blockingCount} 项，总计 ${issues.length} 项，Checklist ${checklist.filter(c => c.status === 'pass').length}/${checklist.length} 通过）。`,
    summary,
  );
  return record;
}
