const clean = value => typeof value === 'string' ? value.trim() : '';

function normalizeCriterion(item, index) {
  const outcome = clean(item?.outcome);
  if (!outcome) return null;
  const id = clean(item.id).toUpperCase();
  const verification = [item.verification].flat().map(clean).filter(Boolean);
  const ownerTaskId = clean(item.ownerTaskId);
  return { id: /^EXP-\d{2,}$/u.test(id) ? id : 'EXP-' + String(index+1).padStart(2,'0'),
    domain: clean(item.domain) || 'interaction', outcome, verification,
    ...(ownerTaskId ? { ownerTaskId } : {}), ...(item.required === false ? { required: false } : {}) };
}

export function normalizeExperienceContract(raw) {
  if (!Array.isArray(raw?.criteria)) return undefined;
  const criteria = raw.criteria.map(normalizeCriterion).filter(Boolean);
  if (!criteria.length) return undefined;
  const ids = new Set();
  let next = criteria.length + 1;
  for (const c of criteria) {
    while (ids.has(c.id)) c.id = 'EXP-' + String(next++).padStart(2,'0');
    ids.add(c.id);
  }
  return { profile: clean(raw.profile), language: clean(raw.language), coreLoop: clean(raw.coreLoop),
    assetStrategy: clean(raw.assetStrategy), criteria };
}

const MALFORMED_OUTCOME_PREFIX_RE = /^[.:：;；,，]/u;

export function mergeExperienceContract(meeting, spec) {
  const base = normalizeExperienceContract(meeting);
  const proposed = normalizeExperienceContract(spec);
  if (!base || !proposed) return base || proposed;
  const criteria = new Map(base.criteria.map(c => [c.id,c]));
  for (const c of proposed.criteria) {
    const prior = criteria.get(c.id);
    if (!prior) {
      criteria.set(c.id, c);
      continue;
    }
    const outcome = MALFORMED_OUTCOME_PREFIX_RE.test(prior.outcome) && c.outcome ? c.outcome : prior.outcome;
    criteria.set(c.id, { ...prior, outcome, verification: [...new Set([...prior.verification,...c.verification])] });
  }
  return { ...proposed, ...Object.fromEntries(Object.entries(base).filter(([,v]) => v)), criteria: [...criteria.values()] };
}

export function experienceSummary(contract, task) {
  if (!contract) return '';
  const criteria = contract.criteria.filter(c => !task || task.experienceIds?.includes(c.id) || c.ownerTaskId === task.id);
  return JSON.stringify({ ...contract, criteria });
}
