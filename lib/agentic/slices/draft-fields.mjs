import { isDeepStrictEqual as same } from 'node:util';
import { blockedDraft, projectChanges } from './draft-projection.mjs';

// Split a *closed* container at its own commas. Values must still pass
// JSON.parse. Never add missing delimiters, coerce a value or evaluate code.
function members(text, open, close) {
  if (text[0] + text.at(-1) !== open + close) return null;
  const parts = [], stack = [];
  let quoted = false, start = 1;
  for (let i = 1; i < text.length - 1; ++i) {
    const c = text[i];
    if (quoted && c === '\\') { i++; continue; }
    if (c === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if ('[{'.includes(c)) stack.push(c === '[' ? ']' : '}');
    if (']}'.includes(c) && c !== stack.pop()) return null;
    if (c === ',' && !stack.length) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quoted || stack.length) return null;
  parts.push(text.slice(start, -1).trim());
  return parts;
}

function readValue(source) {
  try { return { value: JSON.parse(source) }; }
  catch { return { invalid: source }; }
}

function jsonFields(content) {
  const body = String(content).trim();
  const from = body.indexOf('{'), to = body.lastIndexOf('}');
  if (from < 0 || to <= from) return null;
  const fields = members(body.slice(from, to + 1), '{', '}');
  if (!fields) return null;
  const found = new Map();
  for (const field of fields) {
    const pair = /^("(?:[^"\\]|\\.)*")\s*:\s*([\s\S]*)$/u.exec(field);
    if (!pair) return null;
    const key = readValue(pair[1]).value;
    if (typeof key !== 'string') return null;
    if (found.has(key)) throw blockedDraft('Ambiguous duplicate field in draft');
    found.set(key, readValue(pair[2]));
  }
  return found;
}

// JSON.parse silently keeps the last duplicate. Never allow a second verdict
// or a malformed sibling to erase a refusal. Valid review findings stay with
// the existing independent reviewer and its original validation path.
function rejectVeto(fields, reviewer) {
  const invalid = [...fields.values()].some(row => row.invalid !== undefined);
  const expected = { review: 'blockers', design_review: 'blockingFindings' }[reviewer];
  for (const key of ['blockers', 'blockingFindings']) {
    const part = fields.get(key);
    if (part && (!Array.isArray(part.value) || (part.value.length && (key !== expected || invalid)))) {
      throw blockedDraft('Draft blocked by unresolved findings');
    }
  }
  const decision = fields.get('verdict')?.value;
  if (['revise', 'fail'].includes(decision) && (!reviewer || invalid)) throw blockedDraft('Draft blocked by ' + decision);
}

// Free-text commentary has no authority over a plan. Only remove named
// commentary fields when the caller did not request them as actual data.
function withoutNotes(content, fields, allowed, onIgnore) {
  const ignored = ['notes', 'explanation', 'summary'].filter(key =>
    !allowed.includes(key) && typeof fields.get(key)?.value === 'string');
  if (!ignored.length || [...fields.values()].some(row => row.invalid !== undefined)) return content;
  onIgnore?.(ignored);
  return JSON.stringify(Object.fromEntries([...fields].filter(([key]) => !ignored.includes(key))
    .map(([key, part]) => [key, part.value])));
}

export function checkReply(content, reviewer, allowed, onIgnore) {
  if (typeof content !== 'string') return content;
  const blocker = content.match(/^\s*BLOCKED\s*\|(.*)/mu);
  if (blocker) throw blockedDraft(blocker[1].trim());
  if (!reviewer && /^\s*(?:INPUT|RESPONSE|RULE|USE)\s*\|/mu.test(content)) return content;
  const fields = jsonFields(content);
  if (!fields) {
    if (reviewer && /"verdict"\s*:\s*"(?:fail|revise)"/u.test(content)) throw blockedDraft('Incomplete rejection by reviewer');
    return content;
  }
  const blocked = fields.get('blocked');
  if (blocked?.value || blocked?.invalid !== undefined) {
    throw blockedDraft('Draft blocked: ' + String(blocked.value || 'author refused').slice(0, 360));
  }
  rejectVeto(fields, reviewer);
  return reviewer || !allowed ? content : withoutNotes(content, fields, allowed, onIgnore);
}

function readFields(content, allowed) {
  const fields = jsonFields(content);
  if (!fields || [...fields.keys()].some(key => !allowed.includes(key))) return null;
  return fields;
}

const keyed = new Set(['cases', 'operations']);
const arrays = new Set([...keyed, 'testMatrix', 'steps']);

// An unkeyed sequence can only be aligned by position when its retained
// actions still match. IDs allow a case list to be echoed in another order.
function replacements(key, items, bad, rows, onIgnore, rowIds) {
  if (!Array.isArray(rows)) throw new Error('Missing or extra replacement rows for ' + key);
  const good = items.flatMap((part, i) => part.invalid === undefined ? [i] : []);
  if (keyed.has(key) && rowIds) {
    const locked = new Set(good.map(i => items[i].value?.id));
    const wanted = rowIds.filter(id => !locked.has(id));
    if (locked.size !== good.length || wanted.length !== bad.length) throw new Error('Ambiguous original draft rows');
    const selected = projectChanges(rows.map(row => [row?.id, row]), wanted, locked, onIgnore);
    rows = wanted.map(id => selected.get(id));
  } else if (rows.length === items.length) {
    if (!good.every(i => same(items[i].value, rows[i]))) throw new Error('Ambiguous reordered or changed draft rows');
    onIgnore?.(good);
    rows = bad.map(i => rows[i]);
  }
  if (rows.length !== bad.length) throw new Error('Missing or extra replacement rows for ' + key);
  const result = items.map(row => row.value);
  bad.forEach((index, i) => { result[index] = rows[i]; });
  return result;
}

function arrayPatch(key, items, rowIds) {
  if (!items?.length || items.some(part => part.invalid === '')) return null;
  const bad = items.flatMap((part, i) => part.invalid === undefined ? [] : [i]);
  if (!bad.length || bad.length === items.length) return null;
  return {
    input: { field: key, replaceIndexes: bad, damaged: bad.map(i => items[i].invalid) },
    instruction: 'Return a JSON object with only the requested field. Its array contains ONLY replacements for the damaged rows, in replaceIndexes order, starting at index zero. Do not add or omit rows.',
    apply(changes, onIgnore) {
      return { [key]: replacements(key, items, bad, changes.get(key).value, onIgnore, rowIds) };
    },
  };
}

function fieldPatch(broken) {
  return {
    input: { fields: Object.fromEntries(broken.map(([key, part]) => [key, part.invalid])) },
    instruction: 'Return one JSON object containing only the keys in fields, with their complete corrected values. The controller retains every other field.',
    apply(changes) {
      return Object.fromEntries([...changes].map(([key, part]) => {
        if (part.invalid !== undefined) throw new Error('Invalid replacement field ' + key);
        return [key, part.value];
      }));
    },
  };
}

function jsonPatch(keep, keys, patch) {
  const retained = Object.keys(keep);
  return {
    instruction: patch.instruction, controls: { jsonMode: true },
    summary: '只修正 ' + keys.join(', ') + (patch.input.replaceIndexes ? ' 下标 ' + patch.input.replaceIndexes.join(', ') : ''),
    input: { ...patch.input, retained },
    merge(answer, onIgnore) {
      const fields = readFields(answer, [...keys, ...retained]);
      if (!fields) throw new Error('Ambiguous or blocked draft correction.');
      const changes = projectChanges(fields, keys, retained, onIgnore);
      return JSON.stringify({ ...keep, ...patch.apply(changes, onIgnore) });
    },
  };
}

// The same projection handles well-formed drafts with invalid individual
// actions and drafts in which one row is not even parseable JSON.
export function repairRows(error, draft, key, validate) {
  const rows = draft[key];
  if (!Array.isArray(rows) || rows.length < 2) return error;
  const items = rows.map((value, i) => {
    try { validate(value, i); return { value }; }
    catch (cause) { return { invalid: { value, diagnostic: cause.message } }; }
  });
  const patch = arrayPatch(key, items, keyed.has(key) ? rows.map(row => row.id) : undefined);
  if (patch) {
    const keep = { ...draft };
    delete keep[key];
    error.patch = jsonPatch(keep, [key], patch);
  }
  return error;
}

export function draftFieldPatch(content, allowed, rowIds) {
  if (!allowed?.length) return null;
  const fields = readFields(content, allowed);
  if (!fields) return null;
  const keep = {}, broken = [];
  for (const [key, part] of fields) {
    if (part.invalid !== undefined) broken.push([key, part]);
    else keep[key] = part.value;
  }
  if (!broken.length) return null;
  const [key, part] = broken[0];
  const rows = broken.length === 1 && arrays.has(key)
    ? arrayPatch(key, members(part.invalid, '[', ']')?.map(readValue), rowIds) : null;
  const patch = rows ?? (Object.keys(keep).length && fieldPatch(broken));
  return patch ? jsonPatch(keep, broken.map(([name]) => name), patch) : null;
}
