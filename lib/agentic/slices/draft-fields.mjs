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

// Only draft authors opt in. Approvals, blockers and unknown or duplicate
// fields cannot participate in a partial merge.
function readFields(content, allowed) {
  const body = String(content).trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/iu, '$1').trim();
  const fields = members(body, '{', '}');
  if (!fields) return null;
  const found = new Map();
  for (const field of fields) {
    const match = /^"([a-zA-Z]\w*)"\s*:\s*([\s\S]*)$/u.exec(field);
    if (match?.[1] === 'blocked') throw new Error('Correction blocked by draft author.');
    if (!match || !allowed.includes(match[1]) || found.has(match[1])) return null;
    found.set(match[1], readValue(match[2]));
  }
  return found;
}

function arrayPatch(key, source) {
  const items = members(source, '[', ']')?.map(readValue);
  if (!items?.length || items.some(part => part.invalid === '')) return null;
  const bad = items.flatMap((part, i) => part.invalid === undefined ? [] : [i]);
  if (!bad.length || bad.length === items.length) return null;
  return {
    input: { field: key, replaceIndexes: bad, damaged: bad.map(i => items[i].invalid) },
    instruction: 'Return a JSON object with only the requested field. Its array contains ONLY replacements for the damaged rows, in replaceIndexes order, starting at index zero. Do not add or omit rows.',
    apply(changes) {
      const rows = changes.get(key)?.value;
      if (!Array.isArray(rows) || rows.length !== bad.length) throw new Error('Missing or extra replacement rows for ' + key);
      const result = items.map(row => row.value);
      bad.forEach((index, i) => { result[index] = rows[i]; });
      return { [key]: result };
    },
  };
}

function fieldPatch(broken) {
  return {
    input: { fields: Object.fromEntries(broken.map(([key, part]) => [key, part.invalid])) },
    instruction: 'Return one JSON object containing only the keys in fields, with their complete corrected values. The controller retains every other field.',
    apply(changes) {
      return Object.fromEntries(broken.map(([key]) => {
        const replacement = changes.get(key);
        if (!replacement || replacement.invalid !== undefined) throw new Error('Invalid replacement field ' + key);
        return [key, replacement.value];
      }));
    },
  };
}

export function draftFieldPatch(content, allowed) {
  if (!allowed?.length) return null;
  const fields = readFields(content, allowed);
  if (!fields) return null;
  const keep = {}, broken = [];
  for (const [key, part] of fields) {
    if (part.invalid !== undefined) broken.push([key, part]);
    else keep[key] = part.value;
  }
  if (!broken.length) return null;
  // Keep action order and case membership even when a sibling fixtures
  // section is present. The entire reconstructed plan is still validated.
  const [key, part] = broken[0];
  const rows = broken.length === 1 && ['steps', 'testMatrix', 'cases', 'operations'].includes(key)
    ? arrayPatch(key, part.invalid) : null;
  const patch = rows ?? (Object.keys(keep).length && fieldPatch(broken));
  if (!patch) return null;
  return {
    instruction: patch.instruction, controls: { jsonMode: true },
    summary: rows ? '只修正 ' + key + ' 下标 ' + rows.input.replaceIndexes.join(', ')
      : '只修正 ' + Object.keys(patch.input.fields).join(', ') + ' · 保留 ' + Object.keys(keep).join(', '),
    input: { ...patch.input, retained: Object.keys(keep) },
    merge(answer) {
      const changes = readFields(answer, allowed);
      if (!changes) throw new Error('Ambiguous or blocked draft correction.');
      // An echoed section is never a write to an already retained section.
      return JSON.stringify({ ...keep, ...patch.apply(changes) });
    },
  };
}
