import { extractJsonObject } from '../llm.mjs';
import { blockedDraft, projectChanges } from './draft-projection.mjs';

export const detailFormat = [
  'Fill a plain-text form in Chinese. One record per line. No Markdown, no JSON envelope. Quotation marks and examples in descriptions are plain text. Do not escape them.',
  'Repeat RULE for each design rule (at least one). Repeat USE once per consumed existing EP, omit USE if none. Each owned EP needs exactly one INPUT and one RESPONSE per status scenario. Delimit columns with | and put the description last.',
  'Example records showing syntax only:',
  'RULE|用户登录后才能查询自己的资料',
  'USE|EP-001',
  'INPUT|EP-002|按会话读取，无请求体',
  'RESPONSE|EP-002|200|json_object|id,name,?note|成功返回用户资料',
  'RESPONSE|EP-002|401|json_object|code,message|会话无效',
  'Use the actual owned EP IDs. No INPUT or RESPONSE lines for UI-only slices. Each response needs a numeric status, a body kind and a condition. For json_object list exact top-level keys separated by commas, prefix optional keys with ?. For json_array list keys required on each item. For text, html or none use - for keys. No body for 204. Use BLOCKED|reason if impossible.',
].join('\n');

function bodyFor(kind, keys) {
  const fields = keys === '-' ? [] : keys.split(',').map(value => value.trim());
  if (fields.some(key => !/^\??[^\s?,|]+$/u.test(key))) throw new Error('Invalid field list ' + keys);
  const required = fields.filter(key => !key.startsWith('?'));
  const optional = fields.filter(key => key.startsWith('?')).map(key => key.slice(1));
  if (kind === 'json_object') {
    return { kind, requiredKeys: required, ...(optional.length && { optionalKeys: optional }), additionalKeys: false };
  }
  if (optional.length) throw new Error('Optional keys require json_object');
  if (kind === 'json_array') return { kind, itemRequiredKeys: required };
  if (fields.length || !['none', 'html', 'text'].includes(kind)) throw new Error('Invalid body kind or unexpected keys');
  return { kind };
}

function responseRow(text) {
  const parts = text.split('|');
  const [status, kind, keys] = parts.splice(0, 3).map(value => value.trim());
  const condition = parts.join('|').trim();
  if (!/^\d{3}$/u.test(status) || !keys || !condition) throw new Error('Incomplete RESPONSE');
  return { status: Number(status), body: bodyFor(kind, keys), condition };
}

function unwrap(text) {
  return String(text ?? '').trim().replace(/^```\w*\s*\n([\s\S]*?)\n```$/u, '$1').trim();
}

function groupRecords(text, allowed) {
  const groups = new Map();
  const lines = text.split(/\r?\n/u).map(row => row.trim()).filter(Boolean);
  const blocker = lines.find(line => /^BLOCKED\s*\|/u.test(line));
  if (blocker) throw blockedDraft(blocker.slice(blocker.indexOf('|') + 1));
  for (const line of lines) {
    const fields = line.split('|');
    const name = fields.shift().trim();
    const slot = name === 'RULE' ? 'rules' : name === 'USE' ? 'consumes' : fields.shift()?.trim();
    const operation = ['INPUT', 'RESPONSE'].includes(name) && /^EP-\d+$/u.test(slot);
    if ((!operation && name !== 'RULE' && name !== 'USE') || !allowed.includes(slot)) {
      throw new Error('Unexpected or unassigned record ' + line.slice(0, 100));
    }
    if (!groups.has(slot)) groups.set(slot, []);
    groups.get(slot).push({ name, value: fields.join('|').trim() });
  }
  return groups;
}

function compileGroup(slot, records, input, checkRoute) {
  const values = records.map(row => row.value);
  if (slot === 'rules') {
    if (!values.length || values.some(value => !value)) throw new Error('At least one nonempty RULE required');
    return values;
  }
  if (slot === 'consumes') {
    if (values.length === 1 && values[0] === '-') return [];
    if (values.some(id => !input.existing.some(route => route.id === id))) throw new Error('USE must name a frozen upstream route');
    return [...new Set(values)];
  }
  const requests = records.filter(row => row.name === 'INPUT');
  if (requests.length !== 1) throw new Error('Expected one INPUT');
  const responses = records.filter(row => row.name === 'RESPONSE').map(row => responseRow(row.value));
  const operation = { id: slot, input: requests[0].value, responses };
  checkRoute(input.ownedRoutes.find(route => route.id === slot), operation);
  return operation;
}

function assemble(groups, routes) {
  return { rules: groups.get('rules'), consumes: groups.get('consumes'), operations: routes.map(route => groups.get(route.id)) };
}

// One request for the whole slice. Each owned operation is a separate unit
// of validation. Corrections have no write access to the accepted records.
export function compileDetailForm(content, input, checkRoute) {
  const text = unwrap(content);
  if (text.startsWith('{')) return extractJsonObject(text);
  const slots = ['rules', 'consumes', ...input.ownedRoutes.map(route => route.id)];
  const accepted = new Map(), errors = new Map();
  const groups = groupRecords(text, slots);
  for (const slot of slots) {
    const rows = groups.get(slot) ?? [];
    try { accepted.set(slot, compileGroup(slot, rows, input, checkRoute)); }
    catch (error) { errors.set(slot, { rows, diagnostic: error.message }); }
  }
  if (!errors.size) return assemble(accepted, input.ownedRoutes);
  const patch = {
    summary: '只修正 ' + [...errors.keys()].join(', ') + ' · 保留 ' + [...accepted.keys()].join(', '),
    input: { fields: Object.fromEntries(errors), retained: [...accepted.keys()] },
    instruction: 'Return plain text lines for ONLY the failed fields. For each requested EP return its INPUT and all RESPONSE lines. For rules return RULE lines, for consumes return USE lines (USE|- if none). Do not repeat retained records. Use BLOCKED|reason if impossible.',
    merge(answer, onIgnore) {
      const reply = groupRecords(unwrap(answer), slots);
      // Replacing damaged records has an original anchor. Inserting an entirely
      // absent section still requires an explicit, isolated addition.
      const anchored = [...errors.values()].every(error => error.rows.length);
      const updates = projectChanges(reply, errors.keys(), anchored ? accepted.keys() : [], onIgnore);
      const result = new Map(accepted);
      for (const [slot, rows] of updates) result.set(slot, compileGroup(slot, rows, input, checkRoute));
      return JSON.stringify(assemble(result, input.ownedRoutes));
    },
  };
  throw Object.assign(new Error([...errors].map(([slot, issue]) => slot + ' ' + issue.diagnostic).join(', ')), { patch });
}
