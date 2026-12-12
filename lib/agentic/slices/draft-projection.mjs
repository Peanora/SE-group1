// A reply proposes values. Only the controller can choose the write set.
// Known context may be echoed, but it is never copied into the result.
export function projectChanges(entries, requested, retained = [], onIgnore) {
  const targets = new Set(requested), fixed = new Set(retained);
  const ignored = [], seen = new Set(), selected = new Map();
  for (const [key, value] of entries) {
    if (seen.has(key)) throw new Error('Ambiguous duplicate replacement');
    seen.add(key);
    if (targets.has(key)) selected.set(key, value);
    else if (fixed.has(key)) ignored.push(key);
    else throw new Error('Unexpected or unassigned record in correction');
  }
  if (selected.size !== targets.size) throw new Error('Missing requested repair records');
  if (ignored.length) onIgnore?.(ignored);
  return selected;
}

export function blockedDraft(reason) {
  return Object.assign(new Error(reason), { code: 'business_blocked' });
}

export function draftEvents(tracer, node, purpose) {
  return {
    onCorrection: reason => tracer?.log(node, 'warn', 'draft_correction', purpose + ' 草稿需局部修正', reason),
    onIgnore: keys => tracer?.log(node, 'info', 'draft_projection', purpose + ' 保留原内容', keys.join(', ').slice(0, 240)),
  };
}
