import { reviewIssueKey } from './decision.mjs';

const clone = tracker => structuredClone(Array.isArray(tracker) ? tracker : []);

function markItemResolved(bugTracker, item, attempt, candidateCommit, evidence) {
  return clone(bugTracker).map(bug => reviewIssueKey(bug) === item.issueKey ? {
    ...bug, ...evidence, status: 'resolved_unverified', resolvedInAttempt: attempt, regressionTests: item.regressionTests,
    originCommit: bug.originCommit ?? item.evidence?.candidateCommit,
    history: [...(bug.history ?? []), { attempt, status: 'resolved_unverified', candidateCommit }],
  } : bug);
}

export function markBugItemPromoted(bugTracker, item, attempt) {
  const fixCommit = item.verification.candidateCommit;
  return markItemResolved(bugTracker, item, attempt, fixCommit, {
    fixCommit, regressionEvidence: { reproduction: item.reproduction, verification: item.verification },
  });
}

export function markVerificationGapRepaired(bugTracker, gap, attempt) {
  const { oldHash, newHash, after } = gap.proof;
  return markItemResolved(bugTracker, gap, attempt, after.candidateCommit, {
    gapEvidence: { oldHash, newHash, candidateCommit: after.candidateCommit, sourceHash: after.sourceHash },
  });
}

export function markBugTrackerResolvedForRework(bugTracker = [], attempt = 2) {
  return clone(bugTracker).map(bug => {
    if (['open', 'reopened'].includes(bug.status)) {
      bug.status = 'resolved_unverified'; bug.resolvedInAttempt = attempt;
      bug.history = [...(bug.history || []), { attempt, status: bug.status, note: '修复已提交，尚缺同版测试与独立复审。' }];
    }
    return bug;
  });
}

function hasValidIdentityHashes(evidence) {
  return Boolean(
    evidence?.reviewComplete
    && /^[a-f0-9]{40}$/u.test(evidence.candidateCommit || '')
    && /^[a-f0-9]{64}$/u.test(evidence.sourceHash || ''),
  );
}

function hasVerifiedExecution(evidence) {
  const result = evidence?.executionResult;
  return Boolean(
    result
    && (!evidence.promotedCommits || result.candidateCommit === evidence.candidateCommit)
    && result.sourceHash === evidence.sourceHash
    && result.sourceUnchanged === true
    && result.terminationConfirmed === true
    && result.allPassed,
  );
}

function isPassingRegressionRef(ref, result) {
  if (!['http', 'browserSuite'].includes(ref?.suite) || typeof ref.name !== 'string') return false;
  const suite = result[ref.suite];
  const matches = suite?.cases?.filter(test => test.name === ref.name) || [];
  if (suite.ok !== true || suite.skipped || suite.failed !== 0 || matches.length !== 1) return false;
  const [matched] = matches;
  return matched.passed === true && !matched.skipped && !matched.todo;
}

function regressionEvidence(bug, evidence) {
  if (!hasValidIdentityHashes(evidence) || !hasVerifiedExecution(evidence)) return null;
  if (!bug.originCommit || bug.originCommit === evidence.candidateCommit) return null;
  if (bug.fixCommit && !evidence.promotedCommits?.includes(bug.fixCommit)) return null;
  if (!Array.isArray(bug.regressionTests) || !bug.regressionTests.length) return null;
  const result = evidence.executionResult;
  const tested = [];
  for (const ref of bug.regressionTests) {
    if (!isPassingRegressionRef(ref, result)) return null;
    tested.push({ suite: ref.suite, name: ref.name });
  }
  return { candidateCommit: evidence.candidateCommit, sourceHash: evidence.sourceHash, tests: tested };
}

function upsertReportedIssue(next, byKey, issue, attempt) {
  const existing = byKey.get(reviewIssueKey(issue));
  if (!existing) {
    const bug = {
      ...issue,
      status: 'open',
      openedInAttempt: attempt,
      originCommit: issue.evidence?.candidateCommit ?? null,
      history: [{ attempt, status: 'open', note: '本轮检出，有同版源码证据。' }],
    };
    next.push(bug);
    byKey.set(reviewIssueKey(bug), bug);
    return;
  }
  if (['closed', 'resolved', 'resolved_unverified'].includes(existing.status)) {
    Object.assign(existing, { status: 'reopened', symptom: issue.symptom, fault: issue.fault, rootCause: issue.rootCause });
    existing.history = [...(existing.history || []), { attempt, status: 'reopened', note: '新一轮复审仍报告该问题。' }];
  }
}

function reconcileMissingBug(bug, attempt, closureEvidence) {
  const proof = regressionEvidence(bug, closureEvidence);
  const status = proof ? 'closed' : 'resolved_unverified';
  if (bug.status === status) return;
  bug.status = status;
  bug.resolvedInAttempt ??= attempt;
  bug.history = [
    ...(bug.history || []),
    {
      attempt,
      status,
      note: proof ? '新提交上关联回归通过，且完整独立复审未再报告。' : '复审未再报告，尚缺关联测试或同版验证依据。',
    },
  ];
  if (proof) {
    bug.closedInAttempt = attempt;
    bug.closureEvidence = proof;
  }
}

/** Disappearance is an observation, never proof of a fix. */
export function updateBugTracker(bugTracker = [], { attempt = 1, issues = [], closureEvidence } = {}) {
  const next = clone(bugTracker), byKey = new Map(next.map(bug => [reviewIssueKey(bug), bug]));
  const keys = new Set(issues.map(reviewIssueKey));
  for (const issue of issues.filter(item => item.evidenceStatus !== 'unverified')) {
    upsertReportedIssue(next, byKey, issue, attempt);
  }
  for (const bug of next) {
    if (keys.has(reviewIssueKey(bug)) || bug.status === 'closed') continue;
    reconcileMissingBug(bug, attempt, closureEvidence);
  }
  return next;
}
