import { createHash } from 'node:crypto';
import { identifiesHttpCase, issueSuite } from './decision.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');

export function sanitizeReworkBlockingIssue(issue) {
  if (!issue || typeof issue !== 'object') return issue;
  if (issue.evidenceStatus === 'verified' || issue.seatId === 'platform_guard') return issue;
  return {
    ...(issue.bugId ? { bugId: issue.bugId } : {}),
    key: issue.key,
    category: issue.category,
    severity: issue.severity,
    ...(issue.sev ? { sev: issue.sev } : {}),
    target: issue.target,
    evidenceStatus: 'unverified',
    symptom: issue.symptom || issue.title || 'Acceptance failure observed; verify exact cause in candidate source.',
    ...(Array.isArray(issue.regressionTests) && issue.regressionTests.length ? { regressionTests: issue.regressionTests } : {}),
    note: 'Source location was NOT verified by review. Inspect the failing browser/HTTP error and read the actual candidate file yourself — do NOT chase unverified guessed symbol/function names.',
  };
}

function scriptHash(attempt, kind, artifacts) {
  const hash = attempt[kind]?.scriptHash;
  if (hash || kind !== 'browser') return hash;
  // Checkpoints predating browser script hashes still contain the exact file.
  const index = /^attempt-(\d+)$/u.exec(attempt.attemptId)?.[1];
  const file = artifacts.find(f => f.name === 'e2e-tests-r' + index + '.test.mjs');
  return file?.content && digest(file.content);
}

export function currentConcern(scripts, issue) {
  const kind = issueSuite(issue);
  const code = scripts?.[kind + 'TestCode'];
  return kind && code && issue.scriptHash === scripts[kind + 'Hash'] && digest(code) === issue.scriptHash;
}

// An execution retry must not count a second vote for the same candidate.
// A failing HTTP case needs two exact, independent identifications. Browser
// coverage additions may target already passing scenarios on the same script.
function mixedReview(attempt) {
  const { candidateCommit, sourceHash, review } = attempt;
  return attempt.routing === 'rework_code' && review.blockingCodeDefects?.length &&
    candidateCommit && sourceHash && review.candidateCommit === candidateCommit && review.sourceHash === sourceHash;
}

function bindConfirmation(attempt, issue, prior, item) {
  if (!mixedReview(attempt)) return;
  const { candidateCommit, sourceHash } = attempt;
  if (issueSuite(item) === 'http') {
    const cases = attempt.http.cases ?? [];
    const matches = cases.filter(c => identifiesHttpCase(issue, c.name, cases));
    if (matches.length !== 1) return;
    item.caseName = matches[0].name;
  }
  const same = prior?.scriptHash === item.scriptHash && prior?.caseName === item.caseName;
  const history = same ? prior.confirmations ?? [] : [];
  const distinct = history.filter(rec => rec.commit !== candidateCommit && rec.source !== sourceHash);
  item.confirmations = [...distinct, { commit: candidateCommit, source: sourceHash }].slice(-2);
}

function reviewGap(attempt, issue, artifacts) {
  const kind = issueSuite(issue);
  if (!kind || issue.evidenceStatus === 'unverified' || issue.category !== 'verification_gap'
    || issue.severity !== 'blocking') return null;
  return {
    key: issue.key, title: issue.title, target: issue.target, detail: issue.detail?.slice(0, 800),
    severity: issue.severity, category: issue.category, scriptHash: scriptHash(attempt, kind, artifacts),
  };
}

// Keep historic concerns for the reviewer, but don't auto-edit a scenario
// that was no longer disputed at the most recent complete review.
function latestConfirmations(issues, attempts) {
  const latest = attempts.findLast(a => a.review?.complete === true && a.candidateCommit);
  return [...issues.values()].slice(-16).map(item => {
    if (!latest || !item.confirmations || item.confirmations.at(-1)?.commit === latest.candidateCommit) return item;
    const copy = { ...item };
    delete copy.confirmations;
    return copy;
  });
}

export function retainReviewGaps(scripts, attempts = [], artifacts = []) {
  if (!scripts) return scripts;
  const issues = new Map((scripts.reviewGaps ?? []).filter(g => currentConcern(scripts, g)).map(g => [g.key, g]));
  for (const attempt of attempts) {
    if (attempt.review?.complete !== true) continue;
    for (const issue of attempt.review.blockingVerificationGaps ?? []) {
      const item = reviewGap(attempt, issue, artifacts);
      if (!item || !currentConcern(scripts, item)) continue;
      bindConfirmation(attempt, issue, issues.get(item.key), item);
      issues.set(item.key, item);
    }
  }
  if (issues.size) return { ...scripts, reviewGaps: latestConfirmations(issues, attempts) };
  if (!scripts.reviewGaps) return scripts;
  const copy = { ...scripts };
  delete copy.reviewGaps;
  return copy;
}

export function reviewContext(previous, scripts) {
  const prior = previous ?? [];
  const issues = [...prior];
  const gaps = scripts?.reviewGaps?.filter(g => currentConcern(scripts, g)) ?? [];
  for (const gap of [...gaps, ...(scripts?.replayEvidence?.issues ?? [])]) {
    if (!issues.some(i => i.key === gap.key)) issues.push(gap);
  }
  return issues;
}

export function disputedRegressions(previous, http) {
  if (!http.regressions?.length || previous?.review?.complete !== true) return [];
  const gaps = previous.review.blockingVerificationGaps ?? [];
  return http.regressions.filter(name => gaps.some(issue => identifiesHttpCase(issue, name, previous.http.cases)));
}
