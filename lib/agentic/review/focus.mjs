import { posix } from 'node:path';
import { currentConcern } from './concerns.mjs';
import { issueSuite } from './decision.mjs';

function issueRanges(issue, scripts) {
  if (!currentConcern(scripts, issue)) return null;
  const kind = issueSuite(issue);
  const path = kind + '.test.mjs';
  const lines = scripts[kind + 'TestCode'].split('\n');
  // Without a precise line range, review the entire disputed script.
  const positions = /\.test\.mjs:([\d,:，、\s-]+)/u.exec(issue.target)?.[1] ?? '';
  const ranges = [...positions.matchAll(/(\d+)(?:[-:](\d+))?/gu)].map(([, start, end]) => [Number(start), Number(end ?? start)]);
  if (!ranges.length || ranges.some(([start, end]) => start < 1 || end < start || end > lines.length))
    return [{ path, start: 1, end: lines.length }];
  return ranges.map(([start, end]) => ({ path, start, end }));
}

function boundSnapshot(attempt, scripts) {
  if (!attempt?.candidateCommit || !attempt.sourceHash || !attempt.review?.complete) return false;
  if (attempt.review.candidateCommit !== attempt.candidateCommit || attempt.review.sourceHash !== attempt.sourceHash) return false;
  return attempt.http?.scriptHash === scripts.httpHash && attempt.browser?.scriptHash === scripts.browserHash;
}

// Only an intervening *failed* replay can use focused triage. Passing runs
// with outstanding disputes, replacements and stale scripts get a full review.
export function triageFocus(previous, scripts, execution) {
  if (!scripts?.reviewGaps?.length || scripts.replayEvidence || execution?.allPassed !== false) return;
  if (!execution.sourceUnchanged || !execution.terminationConfirmed || !boundSnapshot(previous, scripts)) return;
  const ranges = scripts.reviewGaps.map(i => issueRanges(i, scripts));
  if (ranges.some(group => !group)) return;
  return { base: previous.candidateCommit, ranges: ranges.flat() };
}

function imports(path, content) {
  return [...content.matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/gu)]
    .map(([, specifier]) => posix.join(posix.dirname(path), specifier));
}

export function affectedSources(files, changes) {
  const changed = new Set(changes.map(c => c.path));
  const linked = new Set();
  for (const file of files) {
    if (!/\.[cm]?js$/u.test(file.path) || /^(?:http|browser)\.test\.mjs$/u.test(file.path)) continue;
    const refs = imports(file.path, file.content);
    if (changed.has(file.path)) refs.forEach(p => linked.add(p));
    else if (refs.some(p => changed.has(p))) linked.add(file.path);
  }
  return files.filter(f => linked.has(f.path) && !changed.has(f.path));
}
