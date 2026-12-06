import { createHash } from 'node:crypto';
import { classifyReviewIssueCategory } from './project-review-model.mjs';

/** Combine two audited branches without changing the identity or evidence of an opinion. */
export function mergePlannedReviewHistory(current, previous) {
  const issues = new Map();
  for (const issue of [...current, ...previous]) {
    const core = Object.fromEntries(['id', 'severity', 'file', 'line', 'message', 'evidence', 'originCommit', ...(issue.category ? ['category'] : [])].map(key => [key, issue[key]]));
    const prior = issues.get(issue.id);
    const retained = { ...core, status: 'open' };
    if (prior && JSON.stringify(prior) !== JSON.stringify(retained)) throw new Error('同一历史审查编号的原始证据发生变化。');
    if (!prior) issues.set(issue.id, retained);
  }
  return [...issues.values()];
}

function normalizeIssueCategoryAndSeverity(issue) {
  const category = classifyReviewIssueCategory(issue);
  if (category === 'documentation_evidence' && issue.severity === 'blocking') {
    return { ...issue, category, severity: 'advisory', originalSeverity: 'blocking', nonBlockingReason: 'documentation_evidence' };
  }
  return { ...issue, category };
}

/** Apply a validated opinion to the issue IDs from the preceding candidate. */
export function reconcilePlannedReviewIssues({ result, previousIssues, commit }) {
  const resolutions = new Map(result.resolutions.map(item => [item.id, item]));
  const checked = previousIssues.map(raw => {
    const issue = normalizeIssueCategoryAndSeverity(raw);
    const resolution = resolutions.get(issue.id);
    if (!resolution) return { ...issue, status: 'open' };
    return { ...issue, status: resolution.status, checkedCommit: commit, resolution: resolution.reason };
  });
  const discovered = result.issues.map(raw => {
    const issue = normalizeIssueCategoryAndSeverity(raw);
    const idSeed = Object.fromEntries(['severity', 'file', 'line', 'message', 'evidence']
      .filter(field => raw[field] !== undefined)
      .map(field => [field, raw[field]]));
    const key = createHash('sha256').update(JSON.stringify({ ...idSeed, commit })).digest('hex').slice(0, 20);
    return { ...issue, id: `ISSUE-${key}`, status: 'open', originCommit: commit };
  });
  const issues = [...checked, ...discovered];
  const openBlockers = issues.filter(issue => issue.severity === 'blocking' && issue.status !== 'resolved');
  const openCodeDefectIssues = openBlockers.filter(issue => (issue.category ?? 'code_defect') === 'code_defect').length;
  const openVerificationGapIssues = openBlockers.filter(issue => issue.category === 'verification_gap').length;
  const documentationNotes = issues.filter(issue => issue.category === 'documentation_evidence').length;
  return {
    issues,
    openBlockingIssues: openCodeDefectIssues + openVerificationGapIssues,
    openCodeDefectIssues,
    openVerificationGapIssues,
    documentationNotes,
  };
}
