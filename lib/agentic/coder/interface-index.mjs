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
  /** @type {Array<{ node: any, parent?: any, label: string, output?: boolean }>} */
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

function isFunctionNode(node) {
  return Boolean(node && /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/u.test(node.type));
}

function collectDirectReturnObjects(fnNode) {
  const objects = [];
  if (!fnNode?.body) return objects;
  if (fnNode.body.type === 'ObjectExpression') return [fnNode.body];
  const stack = [fnNode.body];
  while (stack.length && objects.length < 4) {
    const cur = stack.pop();
    if (!cur || isFunctionNode(cur)) continue;
    if (cur.type === 'ReturnStatement' && cur.argument?.type === 'ObjectExpression') {
      objects.push(cur.argument);
      continue;
    }
    for (const val of Object.values(cur)) {
      if (Array.isArray(val)) val.forEach(item => { if (item?.type) stack.push(item); });
      else if (val?.type) stack.push(val);
    }
  }
  return objects;
}

function pushExportShape(out, name, objNode) {
  const keys = fields(objNode);
  if (keys.length) out.push({ line: objNode.loc?.start?.line ?? 1, name, keys });
}

function collectExportDeclarationShapes(decl, out) {
  if (!decl) return;
  if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
    for (const obj of collectDirectReturnObjects(decl)) pushExportShape(out, decl.id.name, obj);
    return;
  }
  if (decl.type !== 'VariableDeclaration') return;
  for (const item of decl.declarations ?? []) {
    const name = item.id?.name;
    if (!name || !item.init) continue;
    if (item.init.type === 'ObjectExpression') pushExportShape(out, name, item.init);
    else if (isFunctionNode(item.init)) {
      for (const obj of collectDirectReturnObjects(item.init)) pushExportShape(out, name, obj);
    }
  }
}

function extractExportedShapes(file) {
  let ast;
  try {
    ast = parse(file.content, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return [];
    throw error;
  }
  const shapes = [];
  for (const node of ast.body ?? []) {
    if (node.type === 'ExportNamedDeclaration') collectExportDeclarationShapes(node.declaration, shapes);
    else if (node.type === 'ExportDefaultDeclaration') {
      const target = node.declaration;
      if (target?.type === 'ObjectExpression') pushExportShape(shapes, 'default', target);
      else if (isFunctionNode(target)) {
        for (const obj of collectDirectReturnObjects(target)) pushExportShape(shapes, target.id?.name || 'default', obj);
      }
    }
  }
  return shapes;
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
  for (const file of files) {
    if (!/^public\/.+\.[cm]?js$/u.test(file.path)) continue;
    for (const shape of extractExportedShapes(file)) {
      records.push(`${file.path}:${shape.line} ${shape.name} → {${shape.keys.join(', ')}}`);
    }
  }
  const text = records.join('\n');
  return text.length > 4000 ? text.slice(0, 4000).split('\n').slice(0, -1).join('\n') : text;
}

function collectPatternMatches(content, regex, groupIndex = 1, limit = 16) {
  const seen = new Set();
  for (const match of String(content || '').matchAll(regex)) {
    const val = String(match[groupIndex] || '').trim();
    if (val) seen.add(val);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

function pushIfAny(parts, label, items) {
  if (items.length) parts.push(`${label}:[${items.join(',')}]`);
}

function summarizeTsFile(content, parts) {
  pushIfAny(parts, 'exports', collectPatternMatches(content, /\bexport\s+(?:async\s+)?(?:function|class|const|let|var|interface|type)\s+(\w+)/gu, 1, 10));
  pushIfAny(parts, 'routes', collectPatternMatches(content, /["'`](\/api\/[\w./:-]*)["'`]/gu, 1, 12));
}

function summarizePyFile(content, parts) {
  pushIfAny(parts, 'defs', collectPatternMatches(content, /^(?:async\s+def|def|class)\s+([A-Za-z_]\w*)/gmu, 1, 12));
  pushIfAny(parts, 'routes', collectPatternMatches(content, /@\w+\.(?:get|post|put|patch|delete|route)\s*\(\s*["']([^"']+)["']/giu, 1, 12));
}

function summarizeGoFile(content, parts) {
  pushIfAny(parts, 'exports', collectPatternMatches(content, /^func\s+(?:\([^)]+\)\s+)?([A-Z]\w*)/gmu, 1, 12));
  pushIfAny(parts, 'routes', collectPatternMatches(content, /["'](\/api\/[\w./:{}-]*)["']/gu, 1, 10));
}

function summarizeJavaFile(content, parts) {
  pushIfAny(parts, 'types', collectPatternMatches(content, /\bpublic\s+(?:class|interface|enum|record)\s+(\w+)/gu, 1, 8));
  pushIfAny(parts, 'routes', collectPatternMatches(content, /@(?:Get|Post|Put|Patch|Delete|Request)Mapping\s*\(\s*["']([^"']+)["']/gu, 1, 10));
}

function appendNonJsSummary(file, content, parts) {
  if (/\.tsx?$/u.test(file.path)) return summarizeTsFile(content, parts);
  if (/\.py$/u.test(file.path)) return summarizePyFile(content, parts);
  if (/\.go$/u.test(file.path)) return summarizeGoFile(content, parts);
  if (/\.rs$/u.test(file.path)) return pushIfAny(parts, 'pub', collectPatternMatches(content, /\bpub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+(\w+)/gu, 1, 12));
  if (/\.java$/u.test(file.path)) return summarizeJavaFile(content, parts);
}

function summarizeFileForRepoMap(file) {
  const content = String(file?.content || '');
  const lineCount = content ? content.split('\n').length : 0;
  const parts = [`${file.path} (${lineCount}L)`];
  if (/\.[cm]?js$/u.test(file.path)) {
    const exports = collectPatternMatches(content, /\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+(\w+)/gu, 1, 10);
    if (exports.length) parts.push(`exports:[${exports.join(',')}]`);
    const routes = collectPatternMatches(content, /["'`](\/api\/[\w./:-]*)["'`]/gu, 1, 12);
    if (routes.length) parts.push(`routes:[${routes.join(',')}]`);
    const tables = collectPatternMatches(content, /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z_][\w]*)[`"']?/giu, 1, 8);
    if (tables.length) parts.push(`tables:[${tables.join(',')}]`);
  } else {
    appendNonJsSummary(file, content, parts);
  }
  if (/^public\//u.test(file.path) || /\.html$/u.test(file.path)) {
    if (/\.[cm]?js$/u.test(file.path)) {
      const shapes = extractExportedShapes(file).slice(0, 4)
        .map(s => `${s.name}:{${s.keys.slice(0, 8).join(',')}}`);
      if (shapes.length) parts.push(`returns:[${shapes.join(';')}]`);
    }
    const testIds = collectPatternMatches(content, /data-testid=["']([^"']+)["']/gu, 1, 14);
    if (testIds.length) parts.push(`testids:[${testIds.join(',')}]`);
    const fetches = collectPatternMatches(content, /fetch\s*\(\s*[`'"]([^`'"]+)[`'"]/gu, 1, 10);
    if (fetches.length) parts.push(`fetch:[${fetches.join(',')}]`);
  }
  return parts.join(' ');
}

/**
 * Build a compact structural Repo Map (exports, HTTP routes, SQLite tables, UI testids/fetches)
 * so Coder, Acceptance, and Review share an accurate codebase outline without inlining every file.
 * @param {Array<{ path: string, content: string }>} files
 * @param {{ maxChars?: number }} [options]
 */
export function buildRepoMap(files = [], { maxChars = 4800 } = {}) {
  const list = Array.isArray(files) ? files.filter(f => f?.path) : [];
  if (!list.length) return '';
  const lines = [];
  let used = 0;
  let omitted = 0;
  for (const file of list) {
    const line = summarizeFileForRepoMap(file);
    if (used + line.length + 1 > maxChars) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted > 0) lines.push(`... (${omitted} more file(s) omitted from repo map)`);
  return lines.join('\n');
}
