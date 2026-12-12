import { verifyIssueEvidence } from './evidence.mjs';

export function buildCodingChecklistPrompt(knowledge) {
  return ['提交前逐条对照以下清单自查，返回 {checklistVersion,checks:[{id,status,note,evidence}]}。',
    'status 只能为 pass/fail/na。每项都要有真实说明。pass 优先在 evidence.sourceRef 原样填入工具最近返回的相关源码引用，控制器会核对实际源码行。也可填写 path、startLine、endLine、quote 精确逐字引用并保留缩进。na 必须说明不适用原因。',
    '缺失、失败或无依据不能提交；此自查不代替独立验收。',
    JSON.stringify({ checklistVersion: knowledge.version, items: knowledge.items.map(({ id, title }) => ({ id, title })) })].join('\n');
}

/** A calls this after the coding Agent response and before commit. */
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
