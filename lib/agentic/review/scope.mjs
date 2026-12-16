import { affectedSources } from './focus.mjs';
import { parse } from 'acorn';

function functions(content) {
  let tree;
  try { tree = parse(content, { ecmaVersion: 'latest', sourceType: 'module', locations: true }); }
  catch { return null; } // Unparseable changed source is reviewed whole, never omitted.
  const found = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (/^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/u.test(node.type)) found.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object' && value.type) visit(value);
    }
  }
  visit(tree); return found;
}

function buildFileDiff(path, oldContent, content) {
  const before = (oldContent ?? '').split('\n');
  const after = (content ?? '').split('\n');
  let prefix = 0;
  let suffix = 0;
  while (prefix < Math.min(before.length, after.length) && before[prefix] === after[prefix]) prefix++;
  while (suffix < Math.min(before.length, after.length) - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
  const startLine = prefix + 1;
  const endLine = Math.max(startLine, after.length - suffix);
  const patch = [
    `--- ${oldContent === undefined ? '/dev/null' : `a/${path}`}`,
    `+++ ${content === undefined ? '/dev/null' : `b/${path}`}`,
    `@@ -${startLine},${before.length - prefix - suffix} +${startLine},${after.length - prefix - suffix} @@`,
    ...before.slice(prefix, before.length - suffix).map(line => '-' + line),
    ...after.slice(prefix, after.length - suffix).map(line => '+' + line),
  ].join('\n');
  return { after, change: { path, startLine, endLine, patch, deleted: content === undefined } };
}

function mergeLineRanges(ranges) {
  const merged = [];
  for (const [first, last] of ranges.sort((a, b) => a[0] - b[0])) {
    const prior = merged.at(-1);
    if (prior && first <= prior[1] + 1) prior[1] = Math.max(prior[1], last);
    else merged.push([first, last]);
  }
  return merged;
}

function buildFileContexts(path, content, after, startLine, endLine) {
  const nodes = /\.[cm]?js$/u.test(path) ? functions(content) : null;
  const containing = nodes?.filter(node => node.loc.start.line <= endLine && node.loc.end.line >= startLine);
  const fallbackStart = nodes === null ? 1 : Math.max(1, startLine - 8);
  const fallbackEnd = nodes === null ? after.length : Math.min(after.length, endLine + 8);
  const ranges = containing?.length
    ? containing.map(node => [node.loc.start.line, node.loc.end.line])
    : [[fallbackStart, fallbackEnd]];
  return mergeLineRanges(ranges).map(([first, last]) => ({
    path,
    startLine: first,
    endLine: last,
    content: after.slice(first - 1, last).map((line, index) => `${first + index}: ${line}`).join('\n'),
  }));
}

function addFocus(contexts, files, changes, focus) {
  const byPath = new Map();
  for (const { path, start, end } of focus.ranges) {
    const content = files.get(path);
    if (content == null) return false;
    const lines = content.split('\n');
    const ranges = byPath.get(path) ?? [];
    const bounds = buildFileContexts(path, content, lines, start, end);
    ranges.push([Math.max(start - 4, 1), Math.min(end + 4, lines.length)], ...bounds.map(c => [c.startLine, c.endLine]));
    byPath.set(path, ranges);
  }
  for (const [path, ranges] of byPath) {
    const lines = files.get(path).split('\n');
    for (const [first, last] of mergeLineRanges(ranges)) {
      const content = lines.slice(first - 1, last).map((line, i) => (first + i) + ': ' + line).join('\n');
      contexts.push({ path, startLine: first, endLine: last, content });
    }
  }
  const all = Array.from(files, ([path, content]) => ({ path, content }));
  contexts.push(...affectedSources(all, changes));
  return true;
}

/** Exact prefix/suffix diff, with complete containing functions for changed lines.
 * This is not a minimum-edit diff; distant edits can deliberately retain more context. */
export function buildReviewScope({ candidateFiles, previousFiles, baseCommit = null, candidateCommit = null, focus }) {
  if (!Array.isArray(previousFiles)) {
    return { mode: 'full', reason: 'previous_snapshot_not_provided',
      baseCommit: null, candidateCommit, files: structuredClone(candidateFiles), changes: [] };
  }
  const previous = new Map(previousFiles.map(file => [file.path, file.content]));
  const current = new Map(candidateFiles.map(file => [file.path, file.content]));
  if (previous.size !== previousFiles.length || current.size !== candidateFiles.length) throw new Error('Review snapshot contains duplicate paths.');
  const changes = [], contexts = [];
  for (const path of new Set([...previous.keys(), ...current.keys()])) {
    const oldContent = previous.get(path), content = current.get(path);
    if (oldContent === content) continue;
    const { after, change } = buildFileDiff(path, oldContent, content);
    changes.push(change);
    if (content === undefined) continue;
    contexts.push(...buildFileContexts(path, content, after, change.startLine, change.endLine));
  }
  if (focus && (baseCommit !== focus.base || changes.some(c => /^(?:http|browser)\.test\.mjs$/u.test(c.path))
    || !addFocus(contexts, current, changes, focus))) {
    return { ...buildReviewScope({ candidateFiles, candidateCommit }), reason: 'unbound_dispute' };
  }
  return { mode: 'incremental', baseCommit, candidateCommit, files: contexts, changes,
    ...(focus ? { focused: true } : {}),
    scopeNotice: focus
      ? 'Check each disputed assertion against requirements, current evidence and the changed code. Identify a wrong assertion by its exact test file and case start line as a blocking verification_gap. A past passing test is not a requirement. Preserve all real regressions.'
      : 'Only changed lines/functions and prior open issues were reviewed; unchanged source was not re-reviewed.' };
}
