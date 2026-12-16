import { parse } from 'acorn';

const host = new Set(['process', 'require', 'globalThis', 'global', 'fetch', 'Function', 'eval', 'module', 'WebSocket']);
const overrides = new Set(['configure', 'setTimeout', 'setViewportSize', 'route', 'unroute', 'routeWebSocket',
  'addInitScript', 'setContent', 'setInputFiles', 'screenshot', 'extend', 'use']);

function overridesRuntime({ object, property, computed }) {
  if (object.name === 'expect') return false;
  return overrides.has(property.name ?? property.value) || (computed && object.name === 'test');
}

// This is only the boundary for code loaded by MCP and the CLI. Test discovery,
// assertion syntax, expected values and outcomes belong to Playwright.
function checkIsolation(node) {
  if (node.type === 'ImportExpression' || node.type === 'ImportDeclaration' || node.type.startsWith('Export')) {
    throw new Error('Only the isolated Playwright fixture can be imported.');
  }
  if (node.type === 'Identifier' && host.has(node.name)) throw new Error('Forbidden host access: ' + node.name);
  if (node.type === 'MemberExpression' && overridesRuntime(node)) {
    const method = String(node.property.name ?? node.property.value ?? 'computed property').slice(0, 64);
    throw new Error('Cannot override the isolated Playwright environment. Remove ' + method + ' at line ' + node.loc.start.line + '.');
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.filter(Boolean).forEach(checkIsolation);
    else if (child?.type) checkIsolation(child);
  }
}

export function browserModule(code) {
  if (typeof code !== 'string' || !code.trim() || Buffer.byteLength(code) > 128 * 1024) {
    throw new Error('Expected a non-empty Playwright module up to 128 KiB.');
  }
  const tree = parse(code, { sourceType: 'module', ecmaVersion: 'latest', locations: true });
  const [fixture, ...statements] = tree.body;
  if (fixture?.type !== 'ImportDeclaration' || fixture.source.value !== './fixtures.mjs'
      || !fixture.specifiers.some(s => s.imported?.name === 'test')
      || fixture.specifiers.some(s => s.imported?.name !== s.local.name || !['test', 'expect'].includes(s.local.name))) {
    throw new Error('Use test and expect from "./fixtures.mjs" for the isolated desktop Playwright project.');
  }
  statements.forEach(checkIsolation);
  return { body: code.slice(fixture.end).trim(), statements };
}

// Black-box cases keep prerequisites separate from one final, unconditional
// business expectation. Only Playwright can establish if this statement ran.
export function terminalExpectation(statements) {
  const tests = statements.filter(s => s.expression?.callee?.name === 'test');
  if (tests.length !== 1) return null;
  const last = tests[0].expression.arguments.at(-1)?.body?.body?.at(-1);
  if (last?.type !== 'ExpressionStatement') return null;
  return expectationSpan(last.expression);
}

function expectationSpan(expr) {
  const call = expr.type === 'AwaitExpression' ? expr.argument : expr;
  if (call.type !== 'CallExpression' || !call.callee?.property?.name?.startsWith('to')) return null;
  const base = call.callee.object;
  const assertion = base?.property?.name === 'not' ? base.object : base;
  return assertion?.callee?.name === 'expect' ? call.loc : null;
}

// Each case-N.spec.mjs is frozen into its own top-level block in plan order.
// Match Playwright's original source lines, never its traversal order or a model title.
export function plannedCases(code, titles) {
  if (!titles?.length) return null;
  const { statements } = browserModule(code);
  if (!statements.length || !statements.every(s => s.type === 'BlockStatement')) return null;
  return titles.map((title, i) => ({
    caseId: 'case-' + (i + 1), title,
    from: statements[i]?.loc.start.line, to: statements[i]?.loc.end.line,
  }));
}

export function caseAtLine(plan, line) {
  return plan?.find(c => c.from <= line && line <= c.to);
}

// New bundles scope each independently authored module in one lexical block.
// Playwright's reported source line identifies the block, including local helpers.
// Older checkpoints have no line number and used literal test titles.
export function caseRange(statements, item) {
  if (item.line) {
    const block = statements.find(n => n.type === 'BlockStatement' && n.loc.start.line <= item.line && n.loc.end.line >= item.line);
    if (block) return block;
  }
  return legacyRange(statements, item.title);
}

function legacyRange(statements, title) {
  for (const node of statements) {
    const call = node.expression;
    if (call?.type !== 'CallExpression') continue;
    if (call.callee.name === 'test' && call.arguments[0]?.value === title) return node;
    if (call.callee.object?.name === 'test' && call.callee.property?.name === 'describe') {
      const found = legacyRange(call.arguments.at(-1)?.body?.body ?? [], title);
      if (found) return found;
    }
  }
}
