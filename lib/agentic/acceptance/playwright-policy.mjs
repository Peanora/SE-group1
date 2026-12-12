import { parse } from 'acorn';

const fixture = './fixtures.mjs';
const forbidden = new Set(['skip', 'fixme', 'only', 'fail', 'slow', 'soft', 'configure', 'setTimeout', 'setViewportSize',
  'route', 'unroute', 'routeWebSocket', 'addInitScript', 'setContent', 'setInputFiles', 'screenshot', 'extend', 'use']);
const restricted = new Set(['process', 'require', 'globalThis', 'global', 'fetch', 'Function', 'eval', 'module', 'WebSocket']);

// A spec is real Playwright Test JavaScript. Keep its imports and top-level
// side effects constrained before either the MCP worker or the CLI loads it.
function checkImport(node) {
  const bindings = node?.specifiers?.map(item => item.imported?.name === item.local.name ? item.local.name : '').sort();
  if (node?.type !== 'ImportDeclaration' || node.source.value !== fixture || bindings?.join(',') !== 'expect,test') {
    throw new Error('Use native Playwright import { test, expect } from "./fixtures.mjs". The desktop and mobile projects supply page.');
  }
}

function assertion(node, parent, code) {
  const matcher = node.callee;
  const negate = matcher.object?.property?.name === 'not';
  const subject = negate ? matcher.object.object : matcher.object;
  if (subject?.callee?.name !== 'expect') return null;
  const name = matcher.property.name;
  if (!/^to(?:Be|Have|Contain|Match|Equal|StrictEqual|Start|End|Throw|Pass)/u.test(name)
    || parent?.type !== 'AwaitExpression' || subject.arguments[0]?.type === 'Literal') {
    throw new Error('Use an awaited Playwright expectation on live page state.');
  }
  // Timing/selector repairs must not rewrite the expected business value.
  const values = node.arguments.filter(arg => arg.type !== 'ObjectExpression').map(arg =>
    arg.type === 'Literal' && !arg.regex ? arg.value : code.slice(arg.start, arg.end));
  return JSON.stringify([negate, name, values]);
}

function rejectUnsafeNode(node, parent) {
  const earlyReturn = node.type === 'ReturnStatement' && parent?.type === 'BlockStatement' && parent.body.at(-1) !== node;
  if (node.type === 'ImportExpression' || node.type === 'TryStatement' || earlyReturn) {
    throw new Error('Dynamic imports, suppressing failures or bypassing checks are forbidden.');
  }
  if (node.type === 'Identifier' && restricted.has(node.name)) throw new Error('Forbidden host access: ' + node.name);
  if (node.type !== 'MemberExpression') return;
  if (forbidden.has(node.property.name ?? node.property.value) || node.computed && ['test', 'expect'].includes(node.object.name)) {
    throw new Error('Playwright test overrides and skips are forbidden.');
  }
}

function inspect(node, parent, code, checks) {
  if (!node?.type) return;
  rejectUnsafeNode(node, parent);
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
    const signature = assertion(node, parent, code);
    if (signature) checks.push(signature);
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) inspect(child, node, code, checks);
    else if (value?.type) inspect(value, node, code, checks);
  }
}

function declaration(node) {
  const call = node.expression;
  const [name, body] = call?.arguments ?? [];
  if (call?.type !== 'CallExpression' || typeof name?.value !== 'string' || !name.value.trim() || !body?.body) {
    throw new Error('Expected a named Playwright test with a self-contained callback.');
  }
  return { call, title: name.value, body };
}

function readDeclaration(node, code, tests, locations) {
  const { call, title, body } = declaration(node);
  if (call.callee.object?.name === 'test' && call.callee.property.name === 'describe') {
    for (const child of body.body.body) readDeclaration(child, code, tests, locations);
    return;
  }
  if (call.callee.name !== 'test' || !body.async || body.params[0]?.properties?.some(p => p.key.name === 'page') !== true) {
    throw new Error('Use test("title", async ({ page }) => { ... }) without overrides.');
  }
  if (tests.has(title)) throw new Error('Duplicate Playwright case name: ' + title);
  const checks = [];
  inspect(call, node, code, checks);
  if (!checks.length) throw new Error('Each Playwright test needs a live await expect(...) assertion.');
  tests.set(title, checks);
  locations.set(title, { start: node.start, end: node.end });
}

export function nativeSpec(code) {
  const tree = parse(code, { sourceType: 'module', ecmaVersion: 'latest' });
  const [imports, ...body] = tree.body;
  checkImport(imports);
  const tests = new Map();
  const locations = new Map();
  for (const declaration of body) readDeclaration(declaration, code, tests, locations);
  if (!tests.size) throw new Error('No Playwright tests found.');
  return { tests, locations, body: code.slice(imports.end).trim() };
}

export function protectNativeAssertions(previous, next) {
  const revised = nativeSpec(next).tests;
  for (const [title, checks] of nativeSpec(previous).tests) {
    if (!revised.has(title)) throw new Error('Missing or renamed Playwright case: ' + title);
    const remaining = [...revised.get(title)];
    for (const signature of checks) {
      const index = remaining.indexOf(signature);
      if (index === -1) throw new Error('Cannot remove an assertion or change an expected business value: ' + title);
      remaining.splice(index, 1);
    }
  }
}
