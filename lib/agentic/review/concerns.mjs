import { createHash } from 'node:crypto';
import { identifiesHttpCase, issueSuite } from './decision.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');

function scriptHash(attempt, kind, artifacts) {
  const hash = attempt[kind]?.scriptHash;
  if (hash || kind !== 'browser') return hash;
  // Checkpoints predating browser script hashes still contain the exact file.
  const index = /^attempt-(\d+)$/u.exec(attempt.attemptId)?.[1];
  const file = artifacts.find(f => f.name === 'e2e-tests-r' + index + '.test.mjs');
  return file?.content && digest(file.content);
}

function current(scripts, issue) {
  const kind = issueSuite(issue);
  const code = scripts?.[kind + 'TestCode'];
  return kind && code && issue.scriptHash === scripts[kind + 'Hash'] && digest(code) === issue.scriptHash;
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

// Keep earlier test defects visible across code repairs and checkpoint retries.
// Never interpret a review as permission to replace a script or skip a run.
export function retainReviewGaps(scripts, attempts = [], artifacts = []) {
  if (!scripts) return scripts;
  const issues = new Map((scripts.reviewGaps ?? []).filter(g => current(scripts, g)).map(g => [g.key, g]));
  for (const attempt of attempts) {
    if (attempt.review?.complete !== true) continue;
    for (const issue of attempt.review.blockingVerificationGaps ?? []) {
      const item = reviewGap(attempt, issue, artifacts);
      if (item && current(scripts, item)) issues.set(item.key, item);
    }
  }
  if (issues.size) return { ...scripts, reviewGaps: [...issues.values()].slice(-16) };
  if (!scripts.reviewGaps) return scripts;
  const copy = { ...scripts };
  delete copy.reviewGaps;
  return copy;
}

export function reviewContext(previous, scripts) {
  const prior = previous ?? [];
  const gaps = scripts?.reviewGaps?.filter(g => current(scripts, g) && !prior.some(i => i.key === g.key));
  return gaps?.length ? [...prior, ...gaps] : prior;
}

export function disputedRegressions(previous, http) {
  if (!http.regressions?.length || previous?.review?.complete !== true) return [];
  const gaps = previous.review.blockingVerificationGaps ?? [];
  return http.regressions.filter(name => gaps.some(issue => identifiesHttpCase(issue, name, previous.http.cases)));
}
