import { createHash } from 'node:crypto';

const relativePath = value => typeof value === 'string' && value.length <= 240
  && !/[\\\u0000-\u001f:]/u.test(value) && !value.startsWith('/')
  && value.split('/').every(part => part && part !== '.' && part !== '..');

function locateBlock(lines, start, count, quote) {
  if (lines.slice(start - 1, start - 1 + count).join('\n') === quote) return start;
  const block = quote.split('\n');
  if (block.length < 2 || block.length !== count) return null;
  const hits = [];
  for (let i = 0; i + count <= lines.length; i++) {
    if (block.every((line, offset) => lines[i + offset] === line)) hits.push(i + 1);
  }
  const candidates = hits.length === 1 ? hits : hits.filter(hit => Math.abs(hit - start) <= 15);
  return candidates.length === 1 ? candidates[0] : null;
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
  if (typeof quote !== 'string' || !quote.trim()) return invalid('quote_mismatch');
  const count = endLine - startLine + 1;
  const matched = locateBlock(lines, startLine, count, quote.replace(/\r\n/gu, '\n'));
  if (!matched) return invalid('quote_mismatch');
  const actual = lines.slice(matched - 1, matched - 1 + count).join('\n');
  return { status: 'verified', path: evidence.path, startLine: matched, endLine: matched + count - 1, quote: actual,
    quoteHash: createHash('sha256').update(actual).digest('hex'), ...binding };
}

export function attachIssueEvidence(issue, files, binding) {
  const evidence = verifyIssueEvidence(issue.evidence, files, binding);
  return { ...issue, evidence, evidenceStatus: evidence.status,
    ...(evidence.status === 'unverified' ? { originalSeverity: issue.severity, severity: 'advisory' } : {}) };
}
