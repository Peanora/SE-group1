import { unityDomainPack } from './unity.mjs';

const registeredPacks = new Map();

export function registerDomainPack(pack) {
  if (!pack || typeof pack.id !== 'string' || !pack.id.trim()) {
    throw new Error('Domain Pack 缺少有效 id');
  }
  if (typeof pack.detect !== 'function') {
    throw new Error(`Domain Pack ${pack.id} 缺少 detect 函数`);
  }
  registeredPacks.set(pack.id, pack);
  return pack;
}

export function unregisterDomainPack(id) {
  return registeredPacks.delete(id);
}

export function listDomainPacks() {
  return [...registeredPacks.values()].sort((a, b) => (b.priority || 0) - (a.priority || 0));
}

export function resolveDomainPacks(facts = {}) {
  const active = [];
  for (const pack of listDomainPacks()) {
    try {
      if (pack.detect(facts)) active.push(pack);
    } catch (err) {
      // Fail-safe: a misbehaving custom pack must not crash core routing.
      void err;
    }
  }
  return active;
}

export function collectDomainDiagnosisHints(facts = {}) {
  const packs = resolveDomainPacks(facts);
  const hints = [];
  for (const pack of packs) {
    if (typeof pack.diagnosisHints !== 'function') continue;
    const rows = pack.diagnosisHints(facts);
    if (Array.isArray(rows)) hints.push(...rows.filter(Boolean));
  }
  return { packIds: packs.map(p => p.id), hints };
}

export function classifyDomainFailure(facts = {}) {
  for (const pack of resolveDomainPacks(facts)) {
    if (typeof pack.classifyFailure !== 'function') continue;
    const verdict = pack.classifyFailure(facts);
    if (verdict) return { ...verdict, packId: pack.id };
  }
  return null;
}

export function isDomainImportantLogLine(line, facts = {}) {
  for (const pack of listDomainPacks()) {
    if (typeof pack.extractImportantLogLine === 'function' && pack.extractImportantLogLine(line, facts)) {
      return true;
    }
  }
  return false;
}

export function isDomainTransientLock(text, facts = {}) {
  for (const pack of resolveDomainPacks({ ...facts, text })) {
    if (typeof pack.isTransientLock === 'function' && pack.isTransientLock(text)) {
      return true;
    }
  }
  return false;
}

export function normalizeDomainFeedback(feedback, facts = {}) {
  let out = feedback;
  for (const pack of resolveDomainPacks({ ...facts, feedback })) {
    if (typeof pack.normalizeFeedback === 'function') {
      out = pack.normalizeFeedback(out, facts);
    }
  }
  return out;
}

export function rankDomainSource(file, feedback, facts = {}) {
  let score = 0;
  for (const pack of resolveDomainPacks({ ...facts, feedback, files: [file] })) {
    if (typeof pack.rankSourceForInspection === 'function') {
      score = Math.max(score, Number(pack.rankSourceForInspection(file, feedback) || 0));
    }
  }
  return score;
}

export function findDomainExcerptFocusLine(lines, feedback, facts = {}) {
  for (const pack of resolveDomainPacks({ ...facts, feedback })) {
    if (typeof pack.focusLineForExcerpt === 'function') {
      const idx = pack.focusLineForExcerpt(lines, feedback);
      if (Number.isInteger(idx) && idx >= 0) return idx;
    }
  }
  return -1;
}

export function validateDomainScopeAmendment(candidatePath, task, facts = {}) {
  for (const pack of resolveDomainPacks({ ...facts, tasks: task ? [task] : facts.tasks, files: [candidatePath] })) {
    if (typeof pack.validateScopeAmendment !== 'function') continue;
    const result = pack.validateScopeAmendment(candidatePath, task, facts);
    if (result && result.allowed === false) {
      return { ...result, packId: pack.id };
    }
  }
  return { allowed: true };
}

export function collectDomainDesignReviewNotices(facts = {}) {
  const notices = [];
  for (const pack of resolveDomainPacks(facts)) {
    if (typeof pack.designReviewNotice !== 'function') continue;
    const notice = pack.designReviewNotice(facts);
    if (notice && String(notice).trim()) notices.push(String(notice).trim());
  }
  return notices.join('\n');
}

registerDomainPack(unityDomainPack);
