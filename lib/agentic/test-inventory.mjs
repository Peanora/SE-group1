import { parse } from 'acorn';
import { extractHttpSemantics } from './acceptance/http-semantic-freeze.mjs';

const ASSERT_MODULES = new Set(['node:assert', 'node:assert/strict']);

function stringArgument(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
}

function collectAssertBindings(tree) {
  const objs = new Set(['assert']);
  const fns = new Set();
  let imported = false;
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration' || !ASSERT_MODULES.has(node.source?.value)) continue;
    imported = true;
    for (const spec of node.specifiers || []) {
      const local = spec.local?.name;
      if (!local) continue;
      if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') objs.add(local);
      else fns.add(local);
    }
  }
  return { objs, fns, imported };
}

function assertionCall(fn, playwright, bindings) {
  if (playwright && fn.type === 'Identifier' && fn.name === 'expect') return true;
  if (fn.type === 'MemberExpression' && fn.object?.type === 'Identifier') {
    return bindings.objs.has(fn.object.name);
  }
  if (fn.type === 'Identifier') {
    return bindings.objs.has(fn.name) || bindings.fns.has(fn.name);
  }
  return false;
}

const booleanChecks = new Map([
  ['toBeEnabled', ['enabled', true]], ['toBeDisabled', ['enabled', false]],
  ['toBeVisible', ['visible', true]], ['toBeHidden', ['visible', false]],
  ['toBeChecked', ['checked', true]], ['toBeEditable', ['editable', true]],
]);

function controlOption(node, key) {
  return node.arguments[0]?.properties?.find(p => p.key?.name === key)?.value?.value;
}

function rememberControlState(node, source, states) {
  const fn = node.callee;
  const check = booleanChecks.get(fn.property?.name);
  if (!check) return;
  const negate = fn.object?.property?.name === 'not';
  const expect = negate ? fn.object.object : fn.object;
  if (expect?.callee?.name !== 'expect' || !expect.arguments.length) return;
  const [key, defaultValue] = check;
  const option = controlOption(node, key);
  const value = (typeof option === 'boolean' ? option : defaultValue) !== negate;
  const target = expect.arguments[0];
  const label = key + ' ' + source.slice(target.start, target.end);
  const row = states.get(label) ?? [0, 0];
  row[Number(value)]++;
  states.set(label, row);
}

function inspectCall(node, code, playwright, bindings, names, states) {
  const fn = node.callee;
  if (fn.type === 'Identifier' && fn.name === 'test') names.push(stringArgument(node.arguments[0]));
  if (playwright) rememberControlState(node, code, states);
  return Number(assertionCall(fn, playwright, bindings));
}

function pushChildren(node, todo) {
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) todo.push(child);
    } else if (value?.type) todo.push(value);
  }
}

function effectiveHttpAsserts(code, fallback) {
  const sem = extractHttpSemantics(code);
  if (!sem.ok || !sem.tests.length) return fallback;
  return sem.tests.reduce((sum, item) => sum + item.assertCount, 0);
}

// Static counts are a regression guard, not evidence that the checks ran.
// Walk the parsed module so that comments and example strings cannot add cases.
export function testInventory(code, { playwright = false } = {}) {
  const tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const bindings = collectAssertBindings(tree);
  const names = [];
  const states = new Map();
  let assertCount = 0;
  const todo = [tree];
  while (todo.length) {
    const node = todo.pop();
    if (node.type === 'CallExpression') assertCount += inspectCall(node, code, playwright, bindings, names, states);
    pushChildren(node, todo);
  }
  if (!playwright && bindings.imported && names.length > 0) {
    assertCount = effectiveHttpAsserts(code, assertCount);
  }
  const tags = names.flatMap(name => name?.match(/\[(?:REQ|TM|NFR|TC)-[\w-]+\]/gu) ?? []);
  return { names: names.reverse(), tags, testCount: names.length, assertCount, ...(playwright ? { states } : {}) };
}

export function droppedChecks(before, after) {
  if (after.testCount < before.testCount) return 'lost test cases (' + before.testCount + ' -> ' + after.testCount + ')';
  if (after.assertCount < before.assertCount) return 'lost assertions (' + before.assertCount + ' -> ' + after.assertCount + ')';
  for (const [target, prior] of before.states ?? []) {
    const next = after.states?.get(target);
    if (next && (prior[0] - next[0]) * (prior[1] - next[1]) < 0) return 'reversed control state: ' + target.slice(0, 130);
  }
  const missing = [...new Set(before.tags)].filter(tag => !after.tags.includes(tag));
  return missing.length ? 'lost coverage tags ' + missing.join(', ') : null;
}
