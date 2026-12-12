import { projectChanges } from '../slices/draft-projection.mjs';
import { checkReply } from '../slices/draft-fields.mjs';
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

function seatReply(res) {
  if (res.finishReason === 'length') return {};
  try {
    checkReply(res.content, 'seat');
    return extractJsonObject(res.content);
  } catch { return {}; }
}

// The reviewer may correct the cited lines, never its decision or issue
// inventory. An unbound or incomplete correction leaves the seat incomplete.
function withUpdatedEvidence(res, correction, record) {
  const original = seatReply(res);
  const changes = seatReply(correction).issues;
  if (!Array.isArray(changes)) return null;
  const keys = record.issues.map(issue => issue.key);
  if (new Set(keys).size !== keys.length) return null;
  const missing = record.issues.filter(needsEvidence).map(issue => issue.key);
  try {
    const updates = projectChanges(changes.map(issue => [issue?.key, issue?.evidence]), missing, keys);
    const issues = original.issues.map((issue, index) => updates.has(keys[index])
      ? { ...issue, evidence: updates.get(keys[index]) } : issue);
    return { ...correction, content: JSON.stringify({ ...original, issues }) };
  } catch { return null; }
}

function buildSeatRecord({
  seat, res, candidateFiles, httpTestCode, browserTestCode,
  resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
}) {
  const parsed = seatReply(res);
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

function needsEvidence(issue) {
  return issue.evidenceStatus === 'unverified' && issue.originalSeverity === 'blocking';
}

function formatEvidenceRepairHint(issue, evidenceFiles) {
  const path = issue.evidence?.path ?? issue.target ?? '';
  const file = evidenceFiles.find(candidate => candidate.path === path);
  if (!file) {
    return `- Issue "${issue.key}" (${issue.evidence?.reason ?? 'invalid_path'}): file "${path}" not found. Valid files: ${evidenceFiles.map(f => f.path).join(', ')}`;
  }
  const lines = file.content.replace(/\r\n/gu, '\n').split('\n');
  const center = Math.max(1, Math.min(lines.length, Number(issue.evidence?.startLine) || 1));
  const lo = Math.max(1, center - 4);
  const hi = Math.min(lines.length, center + 4);
  const snippet = lines.slice(lo - 1, hi).map((text, idx) => `${lo + idx}: ${text}`).join('\n');
  return `- Issue "${issue.key}" (${issue.evidence?.reason ?? 'quote_mismatch'}) in ${file.path} around line ${center}:\n${snippet}`;
}

async function retrySeatEvidence({ llm, purpose, messages, record, evidenceFiles, signal, tracer, receipts }) {
  const unverified = record.issues.filter(needsEvidence);
  const hints = unverified.map(issue => formatEvidenceRepairHint(issue, evidenceFiles)).join('\n\n');
  const retryMessages = [
    ...messages,
    {
      role: 'user',
      content: [
        'Your previous review JSON had unverified source evidence on blocking issue(s), making this seat incomplete.',
        'Return only {"issues":[{"key":"original issue key","evidence":{"path":"...","startLine":1,"endLine":1,"quote":"..."}}]} for each listed key. Use 1–3 exact full lines from the source below. The verdict, checklist and issue details are locked.',
        hints,
      ].join('\n\n'),
    },
  ];
  const retryPurpose = `${purpose}_evidence_retry`;
  tracer?.log('review', 'warn', 'seat_evidence_retry', `${record.title}有 ${unverified.length} 项阻塞证据未对齐，定向重试单席对齐真实源码行号。`);
  try {
    signal?.throwIfAborted();
    const response = await llm.chat({ signal, role: 'review', purpose: retryPurpose, jsonMode: true, maxOutputTokens: 6144, messages: retryMessages });
    if (response.receipt) receipts.push(response.receipt);
    recordSeatPrompt(tracer, retryPurpose, retryMessages, response);
    return response;
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'budget_exceeded' || error?.name === 'AbortError') throw error;
    tracer?.log('review', 'warn', 'seat_retry_failed', `${retryPurpose} retry failed: ${error?.message ?? 'Model request failed.'}`);
    return null;
  }
}

function seatPurpose(seat, executionResult, topicId) {
  const rolePurpose = seat
    ? `review_seat_${seat.id}`
    : (executionResult.allPassed ? 'independent_review' : 'failure_triage_review');
  return topicId ? rolePurpose + '_' + topicId : rolePurpose;
}

export async function runReviewSeat({seat,llm,topicId,requirements,candidateFiles,httpTestCode,browserTestCode,executionResult,
  resolvedStaticAudit,previousIssues,bugTracker,reviewScope,sourceContext,knowledge,knowledgeError,attempt,candidateCommit,sourceHash,tracer,signal,receipts,bounded}) {
  const purpose = seatPurpose(seat, executionResult, topicId);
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
  if (topicId) messages[0].content += '\nReview ONLY the supplied cross-slice objective or stale earlier review on this final commit. The excerpts are scoped to this objective. Check UI and API consistency, permissions, state and contract boundaries relevant to your seat. Other tasks have separate reviews. Never infer missing behavior merely from excerpt boundaries.';
  const singleAttempt = bounded || llm.stopOnFirstFailure;
  const res = await requestSeatReview({ llm, purpose, messages, signal, tracer, receipts, bounded: singleAttempt });
  let record = buildSeatRecord({
    seat, res, candidateFiles, httpTestCode, browserTestCode,
    resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
  });
  if (!singleAttempt && !record.complete && res.finishReason !== 'length' && record.issues.some(needsEvidence)) {
    const evidenceFiles = buildSeatEvidenceFiles(candidateFiles, httpTestCode, browserTestCode);
    const retried = await retrySeatEvidence({ llm, purpose, messages, record, evidenceFiles, signal, tracer, receipts });
    const updated = retried && withUpdatedEvidence(res, retried, record);
    if (updated) record = buildSeatRecord({
      seat, res: updated, candidateFiles, httpTestCode, browserTestCode,
      resolvedStaticAudit, knowledgeError, attempt, candidateCommit, sourceHash,
    });
  }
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
