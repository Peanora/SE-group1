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

// Static counts are a regression guard, not evidence that the checks ran.
// Walk the parsed module so that comments and example strings cannot add cases.
export function testInventory(code, { playwright = false } = {}) {
  const tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const names = [];
  let assertCount = 0;
  const todo = [tree];
  while (todo.length) {
    const node = todo.pop();
    if (node.type === 'CallExpression') {
      const fn = node.callee;
      if (fn.type === 'Identifier' && fn.name === 'test') names.push(stringArgument(node.arguments[0]));
      if (assertionCall(fn, playwright)) assertCount++;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) todo.push(child);
      } else if (value?.type) todo.push(value);
    }
  }
  const tags = names.flatMap(name => name?.match(/\[(?:REQ|TM|NFR|TC)-[\w-]+\]/gu) ?? []);
  return { names: names.reverse(), tags, testCount: names.length, assertCount };
}

export function droppedChecks(before, after) {
  if (after.testCount < before.testCount) return 'lost test cases (' + before.testCount + ' -> ' + after.testCount + ')';
  if (after.assertCount < before.assertCount) return 'lost assertions (' + before.assertCount + ' -> ' + after.assertCount + ')';
  const missing = [...new Set(before.tags)].filter(tag => !after.tags.includes(tag));
  return missing.length ? 'lost coverage tags ' + missing.join(', ') : null;
}
