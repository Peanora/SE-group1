import { createHash } from 'node:crypto';

const relativePath = value => typeof value === 'string' && value.length <= 240
  && !/[\\\u0000-\u001f:]/u.test(value) && !value.startsWith('/')
  && value.split('/').every(part => part && part !== '.' && part !== '..');

export function isImplementationFile({ path }) {
  return /^(?:src|public|migrations)\//u.test(path)
    && !/(?:^|\/)(?:tests?|__tests__)\//iu.test(path)
    && !/\.(?:test|spec)\.[^.]+$/iu.test(path);
}

/** Adapted from 26accda^ project-review-model: controller-owned source lines,
 * exact quotations, bounded ranges. Never read a path supplied by the model. */
export function verifyIssueEvidence(evidence, files, binding = {}) {
  const invalid = reason => ({ status: 'unverified', reason });
  if (!evidence || !relativePath(evidence.path)) return invalid('invalid_path');
  const matches = files.filter(file => file.path === evidence.path);
  if (matches.length !== 1 || typeof matches[0].content !== 'string') return invalid('source_not_unique');
  const { startLine, endLine, quote } = evidence;
  const lines = matches[0].content.replace(/\r\n/gu, '\n').split('\n');
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)
    || startLine < 1 || endLine < startLine || endLine > lines.length || endLine - startLine >= 100) return invalid('invalid_range');
  const actual = lines.slice(startLine - 1, endLine).join('\n');
  if (typeof quote !== 'string' || !quote.trim() || quote.replace(/\r\n/gu, '\n') !== actual) return invalid('quote_mismatch');
  return { status: 'verified', path: evidence.path, startLine, endLine, quote: actual,
    quoteHash: createHash('sha256').update(actual).digest('hex'), ...binding };
}

function findUniqueSpan(lines, qLines, hintLine, compare) {
  const matches = [];
  for (let i = 0; i <= lines.length - qLines.length; i += 1) {
    let ok = true;
    for (let k = 0; k < qLines.length; k += 1) {
      if (!compare(lines[i + k], qLines[k])) { ok = false; break; }
    }
    if (ok) matches.push(i + 1);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 && Number.isSafeInteger(hintLine) && hintLine >= 1) {
    const near = matches.filter(line => Math.abs(line - hintLine) <= 25);
    if (near.length === 1) return near[0];
  }
  return null;
}

function findNonEmptySpan(lines, qLines, hintLine) {
  const nonEmpty = qLines.map(line => line.trim()).filter(Boolean);
  if (nonEmpty.length < 2 || !nonEmpty.some(line => line.length >= 12)) return null;
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== nonEmpty[0]) continue;
    let cursor = i + 1;
    let matched = 1;
    while (cursor < lines.length && matched < nonEmpty.length) {
      const trimmed = lines[cursor].trim();
      if (!trimmed) { cursor += 1; continue; }
      if (trimmed !== nonEmpty[matched]) break;
      matched += 1;
      cursor += 1;
    }
    if (matched === nonEmpty.length) matches.push({ startLine: i + 1, endLine: cursor });
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 && Number.isSafeInteger(hintLine) && hintLine >= 1) {
    const near = matches.filter(span => Math.abs(span.startLine - hintLine) <= 25);
    if (near.length === 1) return near[0];
  }
  return null;
}

function matchRelocatedSpan(lines, qLines, hint) {
  const exact = findUniqueSpan(lines, qLines, hint, (a, b) => a === b);
  if (exact) return { startLine: exact, endLine: exact + qLines.length - 1 };
  const trimmed = findUniqueSpan(lines, qLines, hint, (a, b) => a.trim() === b.trim());
  if (trimmed) return { startLine: trimmed, endLine: trimmed + qLines.length - 1 };
  const nonEmpty = findNonEmptySpan(lines, qLines, hint);
  if (nonEmpty) return nonEmpty;
  if (qLines.length !== 1 || qLines[0].trim().length < 16) return null;
  const sub = findUniqueSpan(lines, qLines, hint, (a, b) => a.includes(b.trim()));
  return sub ? { startLine: sub, endLine: sub } : null;
}

export function relocateIssueEvidence(evidence, files, binding = {}) {
  if (!evidence || !relativePath(evidence.path) || typeof evidence.quote !== 'string') return null;
  const matches = files.filter(file => file.path === evidence.path);
  if (matches.length !== 1 || typeof matches[0].content !== 'string') return null;
  const qLines = evidence.quote.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n');
  if (!qLines.length || qLines.length >= 100 || !qLines.some(line => line.trim().length >= 6)) return null;
  const lines = matches[0].content.replace(/\r\n/gu, '\n').split('\n');
  const span = matchRelocatedSpan(lines, qLines, Number(evidence.startLine));
  if (!span || span.endLine - span.startLine >= 100) return null;
  const quote = lines.slice(span.startLine - 1, span.endLine).join('\n');
  const relocated = verifyIssueEvidence({ path: evidence.path, startLine: span.startLine, endLine: span.endLine, quote }, files, binding);
  return relocated.status === 'verified' ? relocated : null;
}

export function attachIssueEvidence(issue, files, binding) {
  let evidence = verifyIssueEvidence(issue.evidence, files, binding);
  if (evidence.status === 'unverified' && ['quote_mismatch', 'invalid_range'].includes(evidence.reason)) {
    evidence = relocateIssueEvidence(issue.evidence, files, binding) ?? evidence;
  }
  return { ...issue, evidence, evidenceStatus: evidence.status,
    ...(evidence.status === 'unverified' ? { originalSeverity: issue.severity, severity: 'advisory' } : {}) };
}
