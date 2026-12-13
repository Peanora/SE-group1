import { parse } from 'acorn';

// Treat this as an index into trusted line numbers, never as runtime proof.
// Include identifiers and static field names only. Do not inline sample values.
function fields(node) {
  const names = [];
  for (const prop of node.properties) {
    if (prop.type !== 'Property' || prop.computed) continue;
    const key = prop.key.name ?? prop.key.value;
    if (typeof key === 'string' && /^[a-z_$][\w$]{0,48}$/iu.test(key)) names.push(key);
  }
  return names.slice(0, 24);
}

function functionContext(node, parent, current) {
  if (node.type === 'FunctionDeclaration') return node.id?.name ?? current;
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
    return node.id?.name ?? parent?.id?.name ?? parent?.key?.name ?? current;
  }
  return current;
}

function isOutput(node, parent, output) {
  if (node.type === 'ReturnStatement') return true;
  if (parent?.type === 'ArrowFunctionExpression' && parent.body === node) return true;
  if (parent?.type === 'CallExpression' && /^(?:json|respond|sendJson|jsonResponse)$/iu.test(parent.callee?.name)) return true;
  return output && !/^(?:BlockStatement|FunctionExpression|ArrowFunctionExpression)$/u.test(node.type);
}

function collectFields(file, records) {
  const parsed = parse(file.content, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const pending = [{ node: parsed, label: 'module' }];
  const unique = new Set();
  while (pending.length && records.length < 96) {
    const { node, parent, label, output } = pending.pop();
    const name = functionContext(node, parent, label);
    const result = isOutput(node, parent, output);
    if (result && node.type === 'ObjectExpression') {
      const keys = fields(node).join(', ');
      const text = name + ' → {' + keys + '}';
      if (keys && !unique.has(text)) {
        records.push(file.path + ':' + node.loc.start.line + ' ' + text);
        unique.add(text);
      }
    }
    const children = Object.values(node).flat().filter(item => item?.type);
    for (const child of children.reverse()) pending.push({ node: child, parent: node, label: name, output: result });
  }
}

export function implementedReturnIndex(files) {
  const records = [];
  for (const file of files) {
    if (!/^src\/.+\.[cm]?js$/u.test(file.path)) continue;
    try { collectFields(file, records); }
    catch (error) {
      // A failed increment can contain an incomplete module. Keep the rest.
      if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    }
  }
  // Put successful responses before generic error wrappers.
  records.sort((a, b) => Number(a.includes('{error')) - Number(b.includes('{error')));
  const text = records.join('\n');
  return text.length > 3200 ? text.slice(0, 3200).split('\n').slice(0, -1).join('\n') : text;
}
