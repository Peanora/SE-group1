import { copyBrowserScenarioData, normalizeBrowserScenario } from './browser-scenario-contract.mjs';

const MAX_PATCH_BYTES = 64 * 1024;
const editable = new Map([
  ['fill', ['value']], ['select', ['value']], ['text', ['value']], ['value', ['value']],
  ['containsItem', ['value']], ['createWithDelayedLoad', ['value']],
  ['itemOrder', ['values']], ['click', ['sourceText']], ['drag', ['sourceText', 'expect']],
]);

function invalidPatch() {
  return Object.assign(new Error('浏览器修复补丁无效。请保留全部原步骤和检查结构，只修正允许的样例值或顺序。'), { code: 'invalid_model_response' });
}

function exactFields(object, required, optional = []) {
  return object && typeof object === 'object' && !Array.isArray(object)
    && required.every(key => Object.hasOwn(object, key))
    && Object.keys(object).every(key => required.includes(key) || optional.includes(key));
}

function applyPatch(raw, baseline) {
  const patch = copyBrowserScenarioData(raw, MAX_PATCH_BYTES);
  if (!exactFields(patch, ['replacements'], ['order']) || !Array.isArray(patch.replacements)) throw invalidPatch();
  const source = copyBrowserScenarioData(baseline);
  if (!Array.isArray(source?.steps)) throw invalidPatch();
  const requirements = [...new Set(source.steps.flatMap(step => step?.requirementIds ?? []))];
  const body = normalizeBrowserScenario(source, requirements);
  const steps = new Map(body.steps.map(step => [step.id, step]));
  if (patch.replacements.length > steps.size) throw invalidPatch();

  const replacements = new Map();
  for (const entry of patch.replacements) {
    if (!exactFields(entry, ['id', 'changes']) || !steps.has(entry.id) || replacements.has(entry.id)
      || !entry.changes || typeof entry.changes !== 'object' || Array.isArray(entry.changes)) throw invalidPatch();
    const original = steps.get(entry.id), updated = { ...original };
    const changes = Object.entries(entry.changes);
    const allowed = editable.get(original.op) ?? [];
    if (!changes.length || changes.some(([key]) => !allowed.includes(key))) throw invalidPatch();
    for (const [key, value] of changes) {
      if (value === null && original.op === 'drag') delete updated[key];
      else if (key === 'sourceText' && original.op === 'click' && !Object.hasOwn(original, key)) throw invalidPatch();
      else updated[key] = value;
    }
    if (JSON.stringify(updated) === JSON.stringify(original)) throw invalidPatch();
    replacements.set(entry.id, updated);
  }

  const originalOrder = [...steps.keys()];
  const order = Object.hasOwn(patch, 'order') ? patch.order : originalOrder;
  if (!Array.isArray(order) || order.length !== steps.size || new Set(order).size !== steps.size || !order.every(id => steps.has(id))
    || !replacements.size && order.every((id, index) => id === originalOrder[index])) throw invalidPatch();
  return normalizeBrowserScenario({ ...body, steps: order.map(id => replacements.get(id) ?? steps.get(id)) }, requirements);
}

/** Expand a bounded fixture-only patch against the authenticated browser seed. */
export function applyBrowserVerificationPatch(raw, baseline) {
  try { return applyPatch(raw, baseline); }
  catch { throw invalidPatch(); }
}

export function decodeBrowserVerificationPatch(content, baseline) {
  try {
    if (typeof content !== 'string' || !content.isWellFormed() || Buffer.byteLength(content) > MAX_PATCH_BYTES) throw invalidPatch();
    const patch = JSON.parse(content), containers = [];
    // JSON.parse validates the grammar. Track object keys to reject ambiguous duplicate fields.
    for (const token of content.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[\[\]{}]/gu)) {
      const text = token[0];
      if (text === '{' || text === '[') containers.push(text === '{' ? new Set() : null);
      else if (text === '}' || text === ']') containers.pop();
      else if (containers.at(-1) && /^\s*:/u.test(content.slice(token.index + text.length))) {
        const keys = containers.at(-1), key = JSON.parse(text);
        if (keys.has(key)) throw invalidPatch();
        keys.add(key);
      }
    }
    return applyPatch(patch, baseline);
  } catch { throw invalidPatch(); }
}
