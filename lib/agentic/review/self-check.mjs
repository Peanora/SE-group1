import { verifyIssueEvidence } from './evidence.mjs';

/** Check a legacy checklist against its archived source, never gate a new submission. */
export function validateCodingChecklist(raw, knowledge, files) {
  const checks = Array.isArray(raw?.checks) ? raw.checks : [];
  if (raw?.checklistVersion !== knowledge.version || checks.length !== knowledge.items.length
    || new Set(checks.map(item => item.id)).size !== checks.length) return { ok: false, reason: 'incomplete_checklist' };
  for (const item of knowledge.items) {
    const check = checks.find(entry => entry.id === item.id);
    if (!check || !['pass', 'na'].includes(check.status) || typeof check.note !== 'string' || !check.note.trim()) return { ok: false, reason: 'failed_or_missing_item', id: item.id };
    if (check.status === 'pass' && verifyIssueEvidence(check.evidence, files).status !== 'verified') return { ok: false, reason: 'unverified_evidence', id: item.id };
  }
  if (!checks.some(check => check.status === 'pass')) return { ok: false, reason: 'all_not_applicable' };
  return { ok: true, version: knowledge.version, checks: structuredClone(checks) };
}
