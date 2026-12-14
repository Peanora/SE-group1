// @ts-check
import { extractRequirementClauses } from './fact-store.mjs';

function clipFallback(text, maxChars, label) {
  const str = String(text ?? '');
  if (!str || maxChars <= 0 || str.length <= maxChars) return str;
  const marker = `\n... [${label}: compacted from ${str.length} chars] ...\n`;
  if (maxChars <= marker.length + 32) return `${str.slice(0, Math.max(16, maxChars - 16))}...[clipped]`;
  const usable = maxChars - marker.length;
  const headLen = Math.floor(usable * 0.68);
  const tailLen = Math.max(0, usable - headLen);
  return `${str.slice(0, headLen)}${marker}${tailLen ? str.slice(-tailLen) : ''}`;
}

function buildFocusSet(assignedReqIds, focusKeywords) {
  const reqSet = assignedReqIds instanceof Set
    ? assignedReqIds
    : (Array.isArray(assignedReqIds) && assignedReqIds.length ? new Set(assignedReqIds) : null);
  const keywords = (Array.isArray(focusKeywords) ? focusKeywords : [])
    .map(k => String(k || '').trim().toLowerCase())
    .filter(k => k.length >= 2);
  return { reqSet, keywords };
}

function scoreClauseRelevance(clause, { reqSet, keywords }) {
  let score = clause.score;
  if (reqSet && clause.explicitId) {
    score += reqSet.has(clause.explicitId) ? 10 : -4;
  }
  if (keywords.length) {
    const lower = clause.text.toLowerCase();
    for (const kw of keywords) {
      if (lower.includes(kw)) score += 4;
    }
  }
  if ((clause.mandatory || clause.condition) && clause.position === 'middle') score += 3;
  return score;
}

function formatPreservedClause(clause) {
  const tag = clause.ruleId || clause.explicitId || clause.id;
  const heading = clause.heading ? ` · ${clause.heading}` : '';
  const body = clause.text.length > 360 ? `${clause.text.slice(0, 340)}…` : clause.text;
  return `- [${tag}${heading}] ${body}`;
}

function selectMandatoryLines(clauses, budgetChars, focus) {
  const candidates = clauses
    .filter(c => c.mandatory || c.condition || c.explicitId || c.numbered || c.trackable)
    .map((clause, order) => ({ clause, order, priority: scoreClauseRelevance(clause, focus) }))
    .sort((a, b) => b.priority - a.priority || a.order - b.order);
  const chosen = [];
  const omittedIds = [];
  let used = 0;
  for (const item of candidates) {
    const line = formatPreservedClause(item.clause);
    if (used + line.length + 1 <= budgetChars) {
      chosen.push({ order: item.order, line, clause: item.clause });
      used += line.length + 1;
    } else if (item.clause.mandatory || item.clause.condition) {
      omittedIds.push(item.clause.ruleId || item.clause.id);
    }
  }
  chosen.sort((a, b) => a.order - b.order);
  return {
    lines: chosen.map(c => c.line),
    usedChars: used,
    omittedIds,
    selectedTexts: new Set(chosen.map(c => c.clause.text)),
  };
}

function assembleCompactedText(text, picked, maxChars, label) {
  const headerBanner = `\n... [${label}: preserved ${picked.lines.length} mandatory/key clauses across head/middle/tail from ${text.length} chars] ...\n`;
  const omittedLine = picked.omittedIds.length
    ? `\n[Additional rule IDs truncated for budget: ${picked.omittedIds.slice(0, 12).join(', ')}]`
    : '';
  const middleBlock = `${headerBanner}${picked.lines.join('\n')}${omittedLine}\n`;
  const remaining = maxChars - middleBlock.length;
  if (remaining < 160) return middleBlock.trim().slice(0, maxChars);
  const headChars = Math.floor(remaining * 0.65);
  const tailChars = Math.max(0, remaining - headChars - 6);
  const head = text.slice(0, headChars).trimEnd();
  const tail = tailChars > 40 ? text.slice(-tailChars).trimStart() : '';
  const combined = tail ? `${head}\n${middleBlock}... \n${tail}` : `${head}\n${middleBlock.trimEnd()}`;
  return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
}

/**
 * Compact long raw requirements without dropping mandatory business/constraint
 * clauses buried in the middle of the document. Preserves head/tail context
 * alongside all extracted mandatory/numbered rules across head, middle, and tail.
 * @param {string} rawText
 * @param {{ maxChars: number, label?: string, assignedReqIds?: Set<string>|string[]|null, focusKeywords?: string[] }} options
 */
export function compactRequirementsPreservingClauses(rawText, options = { maxChars: 4000 }) {
  const text = String(rawText ?? '').trim();
  const maxChars = Math.max(120, Math.floor(Number(options.maxChars) || 4000));
  const label = options.label || 'requirements';
  if (!text || text.length <= maxChars) return text;

  const clauses = extractRequirementClauses(text);
  const hasImportant = clauses.length > 2 && clauses.some(c => c.mandatory || c.condition || c.explicitId || c.numbered || c.trackable);
  if (!hasImportant) return clipFallback(text, maxChars, label);

  const focus = buildFocusSet(options.assignedReqIds ?? null, options.focusKeywords ?? []);
  const picked = selectMandatoryLines(clauses, Math.floor(maxChars * 0.62), focus);
  if (!picked.lines.length) return clipFallback(text, maxChars, label);
  return assembleCompactedText(text, picked, maxChars, label);
}
