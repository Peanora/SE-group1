import { parse } from 'acorn';

function stringArgument(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  return null;
}

function assertionCall(fn, playwright) {
  if (fn.type === 'MemberExpression') return fn.object?.name === 'assert';
  return playwright && fn.type === 'Identifier' && fn.name === 'expect';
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

function inspectCall(node, code, playwright, names, states) {
  const fn = node.callee;
  if (fn.type === 'Identifier' && fn.name === 'test') names.push(stringArgument(node.arguments[0]));
  if (playwright) rememberControlState(node, code, states);
  return Number(assertionCall(fn, playwright));
}

// Static counts are a regression guard, not evidence that the checks ran.
// Walk the parsed module so that comments and example strings cannot add cases.
export function testInventory(code, { playwright = false } = {}) {
  const tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const names = [];
  const states = new Map();
  let assertCount = 0;
  const todo = [tree];
  while (todo.length) {
    const node = todo.pop();
    if (node.type === 'CallExpression') assertCount += inspectCall(node, code, playwright, names, states);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) todo.push(child);
      } else if (value?.type) todo.push(value);
    }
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
