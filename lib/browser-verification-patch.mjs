import { copyBrowserScenarioData, normalizeBrowserScenario } from './browser-scenario-contract.mjs';

const MAX_PATCH_BYTES = 64 * 1024;
const MAX_INSERTED_CHECKS = 8;
const observable = new Set(['text', 'value', 'count', 'containsItem', 'fitsViewport', 'visible']);
const editable = new Map([
  ['fill', ['value']], ['select', ['value']], ['text', ['value']], ['value', ['value']],
  ['containsItem', ['value']], ['createWithDelayedLoad', ['value']],
  ['itemOrder', ['values']], ['click', ['sourceText']], ['drag', ['sourceText', 'expect']],
]);

function invalidPatch(targeted = false) {
  const message = targeted ? '浏览器定点修复补丁无效。请只在指定步骤前追加同会话的可观察断言，保留原步骤和顺序。'
    : '浏览器修复补丁无效。请保留全部原步骤和检查结构，只修正允许的样例值或顺序。';
  return Object.assign(new Error(message), { code: 'invalid_model_response' });
}

function exactFields(object, required, optional = []) {
  return object && typeof object === 'object' && !Array.isArray(object)
    && required.every(key => Object.hasOwn(object, key))
    && Object.keys(object).every(key => required.includes(key) || optional.includes(key));
}

function insertChecks(patch, body, requirements, steps, rawOptions) {
  const options = copyBrowserScenarioData(rawOptions, MAX_PATCH_BYTES);
  if (!exactFields(options, ['targets']) || !Array.isArray(options.targets) || !options.targets.length
    || options.targets.length > steps.size || !exactFields(patch, ['insertions']) || !Array.isArray(patch.insertions)
    || !patch.insertions.length || patch.insertions.length > MAX_INSERTED_CHECKS) throw invalidPatch(true);

  const targets = new Map();
  for (const target of options.targets) {
    if (!exactFields(target, ['beforeStepId', 'session', 'requirementIds'])) throw invalidPatch(true);
    const anchor = steps.get(target.beforeStepId);
    if (!anchor || anchor.session !== target.session || targets.has(anchor.id) || !Array.isArray(target.requirementIds)
      || !target.requirementIds.length || target.requirementIds.some(id => !requirements.includes(id))
      || new Set(target.requirementIds).size !== target.requirementIds.length) throw invalidPatch(true);
    targets.set(anchor.id, target);
  }

  const insertions = new Map();
  let inserted = 0;
  for (const item of patch.insertions) {
    if (!exactFields(item, ['beforeStepId', 'steps'])) throw invalidPatch(true);
    const target = targets.get(item.beforeStepId);
    if (!target || insertions.has(item.beforeStepId) || !Array.isArray(item.steps) || !item.steps.length) throw invalidPatch(true);
    inserted += item.steps.length;
    if (inserted > MAX_INSERTED_CHECKS) throw invalidPatch(true);
    const allowed = new Set(target.requirementIds);
    for (const step of item.steps) {
      if (!step || !observable.has(step.op) || step.session !== target.session || !Array.isArray(step.requirementIds)
        || !step.requirementIds.length || !step.requirementIds.every(id => allowed.has(id))) throw invalidPatch(true);
    }
    insertions.set(item.beforeStepId, item.steps);
  }
  return normalizeBrowserScenario({
    ...body, steps: body.steps.flatMap(step => [...(insertions.get(step.id) ?? []), step]),
  }, requirements);
}

function applyPatch(raw, baseline, options) {
  const patch = copyBrowserScenarioData(raw, MAX_PATCH_BYTES);
  const source = copyBrowserScenarioData(baseline);
  if (!Array.isArray(source?.steps)) throw invalidPatch();
  const requirements = [...new Set(source.steps.flatMap(step => step?.requirementIds ?? []))];
  const body = normalizeBrowserScenario(source, requirements);
  const steps = new Map(body.steps.map(step => [step.id, step]));
  if (options !== undefined) return insertChecks(patch, body, requirements, steps, options);
  if (!exactFields(patch, ['replacements'], ['order']) || !Array.isArray(patch.replacements)) throw invalidPatch();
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

/** Expand a bounded fixture patch or targeted observations against the authenticated browser seed. */
export function applyBrowserVerificationPatch(raw, baseline, options) {
  try { return applyPatch(raw, baseline, options); }
  catch { throw invalidPatch(options !== undefined); }
}

export function decodeBrowserVerificationPatch(content, baseline, options) {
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
    return applyPatch(patch, baseline, options);
  } catch { throw invalidPatch(options !== undefined); }
}
