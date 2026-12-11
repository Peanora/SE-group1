import { extractJsonObject } from '../llm.mjs';
import { buildReviewMessages } from '../prompts/review.mjs';
import { normalizeSeatIssues } from './issues.mjs';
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

function buildSeatRecord({
  seat, res, candidateFiles, httpTestCode, browserTestCode,
  resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
}) {
  let parsed;
  try { parsed = res.finishReason === 'length' ? {} : extractJsonObject(res.content); } catch { parsed = {}; }
  const seatId = seat?.id || 'panel';
  const evidenceFiles = buildSeatEvidenceFiles(candidateFiles, httpTestCode, browserTestCode);
  const issues = normalizeSeatIssues(parsed.issues, seatId, attempt)
    .map(issue => attachIssueEvidence(issue, evidenceFiles, { candidateCommit, sourceHash }));
  const blockingCount = issues.filter(i => i.severity === 'blocking').length;
  const check = normalizeReviewChecklist(parsed.checklist);
  const complete = isSeatReviewComplete({ knowledgeError, resolvedStaticAudit, check, parsed, issues, blockingCount });
  const seatVerdict = !complete ? 'incomplete' : blockingCount > 0 ? 'fail' : 'pass';
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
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

async function requestSeatReview({ llm, purpose, messages, signal, tracer, receipts, bounded }) {
  const chat = async maxOutputTokens => {
    signal?.throwIfAborted();
    const response = await llm.chat({ signal, role: 'review', purpose, jsonMode: true, maxOutputTokens, messages });
    if (response.receipt) receipts.push(response.receipt);
    recordSeatPrompt(tracer, purpose, messages, response);
    return response;
  };
  const initial = await chat(6144);
  if (bounded || initial.finishReason !== 'length') return initial;
  try {
    return await chat(8192);
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'budget_exceeded' || error?.name === 'AbortError') throw error;
    tracer?.log('review', 'warn', 'seat_retry_failed', `${purpose} retry failed: ${error?.message ?? 'Model request failed.'}`);
    return initial;
  }
}

export async function runReviewSeat({seat,llm,requirements,candidateFiles,httpTestCode,browserTestCode,executionResult,
  resolvedStaticAudit,previousIssues,bugTracker,reviewScope,sourceContext,knowledge,knowledgeError,attempt,candidateCommit,sourceHash,tracer,signal,receipts,bounded}) {
  const purpose = seat
    ? `review_seat_${seat.id}`
    : (executionResult.allPassed ? 'independent_review' : 'failure_triage_review');
  const openTrackerIssues = bugTracker.filter(bug => bug.status !== 'closed' && !previousIssues.some(issue => issue.key === bug.key));
  const messages = buildReviewMessages({
    seat,
    requirements,
    candidateFiles,
    httpTestCode,
    browserTestCode,
    executionResult,
    staticAudit: resolvedStaticAudit,
    previousIssues: [...previousIssues, ...openTrackerIssues],
    reviewScope,
    sourceContext,
    codingChecklist: knowledge,
  });
  if (bounded) messages[0].content += '\nThis is the final closure review of the supplied diff and open issues. Check the promoted changes and frozen regression results on this candidate. Report missing proof or new blocking defects explicitly.';
  const res = await requestSeatReview({ llm, purpose, messages, signal, tracer, receipts, bounded });
  const record = buildSeatRecord({
    seat, res, candidateFiles, httpTestCode, browserTestCode,
    resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
  });
  const passedChecks = record.checklist.filter(c => c.status === 'pass').length;
  tracer?.log(
    'review',
    record.verdict === 'pass' ? 'success' : 'warn',
    'seat_done',
    `${record.title}完成审查：${record.verdict}（阻塞 ${record.blockingCount} 项，总计 ${record.issueCount} 项，Checklist ${passedChecks}/${record.checklist.length} 通过）。`,
    record.summary,
  );
  return record;
}
