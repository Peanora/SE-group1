import { parse } from 'acorn';

const ASSERT_MODULES = new Set(['node:assert', 'node:assert/strict']);
const UNARY_ASSERT_METHODS = new Set(['ok']);
const BINARY_ASSERT_METHODS = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual',
  'notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
  'match', 'doesNotMatch',
]);
const SKIP_NESTED_FN_PARENTS = new Set(['FunctionDeclaration']);

function propKeyName(prop) {
  if (!prop) return null;
  if (prop.type === 'Identifier') return prop.name;
  if (prop.type === 'Literal' && typeof prop.value === 'string') return prop.value;
  return null;
}

function memberAccess(node) {
  if (node?.type !== 'MemberExpression' || node.object?.type !== 'Identifier') return null;
  const prop = node.computed ? propKeyName(node.property) : propKeyName(node.property);
  return prop ? { object: node.object.name, property: prop } : null;
}

function recordImportSpecifier(mod, spec, state) {
  const local = spec.local?.name;
  if (!local) return;
  if (mod === './harness.mjs') {
    if (spec.type === 'ImportNamespaceSpecifier') state.harnessNs.add(local);
    else if (spec.imported?.name === 'requestJson') state.requestIds.add(local);
    return;
  }
  if (!ASSERT_MODULES.has(mod)) return;
  if (spec.type === 'ImportNamespaceSpecifier') {
    state.assertNs.add(local);
    state.assertObjs.add(local);
  } else if (spec.type === 'ImportDefaultSpecifier') {
    state.assertObjs.add(local);
  } else if (spec.imported?.name) {
    state.assertFns.set(local, spec.imported.name);
  }
}

function collectModuleImports(tree) {
  const state = {
    harnessNs: new Set(),
    assertNs: new Set(),
    requestIds: new Set(),
    assertObjs: new Set(),
    assertFns: new Map(),
  };
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration') continue;
    for (const spec of node.specifiers || []) recordImportSpecifier(node.source?.value, spec, state);
  }
  return state;
}

function collectBlockAliases(stmts, base) {
  const requestIds = new Set(base.requestIds);
  const assertObjs = new Set(base.assertObjs);
  const assertFns = new Map(base.assertFns);
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type !== 'Identifier') continue;
      const local = decl.id.name;
      const access = memberAccess(decl.init);
      if (!access) continue;
      if (base.harnessNs.has(access.object) && access.property === 'requestJson') requestIds.add(local);
      if (base.assertNs.has(access.object)) {
        if (access.property === 'default') assertObjs.add(local);
        else assertFns.set(local, access.property);
      }
    }
  }
  return { ...base, requestIds, assertObjs, assertFns };
}

function isStaticConstant(node, constNames) {
  if (!node) return false;
  if (node.type === 'Literal') return true;
  if (node.type === 'Identifier') return node.name === 'undefined' || constNames.has(node.name);
  if (node.type === 'TemplateLiteral') return node.expressions.every(e => isStaticConstant(e, constNames));
  if (node.type === 'UnaryExpression') return isStaticConstant(node.argument, constNames);
  if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
    return isStaticConstant(node.left, constNames) && isStaticConstant(node.right, constNames);
  }
  if (node.type === 'ArrayExpression') return node.elements.every(e => !e || isStaticConstant(e, constNames));
  if (node.type === 'ObjectExpression') {
    return node.properties.every(p => p.type === 'Property' && !p.computed && isStaticConstant(p.value, constNames));
  }
  return false;
}

function collectConstBindings(stmts, inherited = new Set()) {
  const consts = new Set(inherited);
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type === 'Identifier' && isStaticConstant(decl.init, consts)) {
        consts.add(decl.id.name);
      }
    }
  }
  return consts;
}

function isAlwaysFalse(testNode, constNames) {
  if (!testNode) return false;
  if (testNode.type === 'Literal') return !testNode.value;
  if (testNode.type === 'UnaryExpression' && testNode.operator === '!' && testNode.argument?.type === 'Literal') {
    return Boolean(testNode.argument.value);
  }
  if (testNode.type === 'Identifier' && constNames.has(testNode.name)) return false;
  return false;
}

function pushChildNodes(node, stack) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item?.type) stack.push(item);
      continue;
    }
    if (!value?.type) continue;
    const isDeferredFn = value.type === 'FunctionExpression' || value.type === 'ArrowFunctionExpression';
    if (isDeferredFn && node.type !== 'CallExpression') continue;
    stack.push(value);
  }
}

function walkReachable(root, visit, constNames) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (SKIP_NESTED_FN_PARENTS.has(node.type) && node !== root) continue;
    if (node.type === 'IfStatement') {
      visit(node.test);
      if (!isAlwaysFalse(node.test, constNames)) stack.push(node.consequent);
      if (node.alternate) stack.push(node.alternate);
      continue;
    }
    visit(node);
    pushChildNodes(node, stack);
  }
}

function resolveAssertionCall(callNode, bindings) {
  const callee = callNode.callee;
  if (callee?.type === 'Identifier') {
    if (bindings.assertObjs.has(callee.name)) return 'ok';
    if (bindings.assertFns.has(callee.name)) return bindings.assertFns.get(callee.name);
  }
  const access = memberAccess(callee);
  if (access && bindings.assertObjs.has(access.object)) return access.property;
  return null;
}

function isDirectRequestCall(callNode, bindings) {
  const callee = callNode.callee;
  if (callee?.type === 'Identifier' && bindings.requestIds.has(callee.name)) return true;
  const access = memberAccess(callee);
  return Boolean(access && bindings.harnessNs.has(access.object) && access.property === 'requestJson');
}

function normalizedSlice(node, code) {
  return code.slice(node.start, node.end).replace(/\s+/gu, '');
}

function checkAssertionTautology(method, args, constNames, code) {
  if (UNARY_ASSERT_METHODS.has(method)) {
    if (args.length >= 1 && isStaticConstant(args[0], constNames)) {
      return `Tautological assertion assert.${method}(${code.slice(args[0].start, args[0].end)}) is forbidden.`;
    }
    return null;
  }
  if (BINARY_ASSERT_METHODS.has(method) && args.length >= 2) {
    const [left, right] = args;
    if (isStaticConstant(left, constNames) && isStaticConstant(right, constNames)) {
      return `Constant assertion assert.${method}(${code.slice(left.start, left.end)}, ${code.slice(right.start, right.end)}) is forbidden.`;
    }
    if (normalizedSlice(left, code) === normalizedSlice(right, code)) {
      return `Reflexive assertion assert.${method}(${code.slice(left.start, left.end)}, ${code.slice(right.start, right.end)}) is forbidden.`;
    }
  }
  return null;
}

function isFunctionExpr(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function collectDeclaredFunctions(stmts) {
  const map = new Map();
  for (const stmt of stmts || []) {
    if (stmt?.type === 'FunctionDeclaration' && stmt.id?.name) {
      map.set(stmt.id.name, stmt.body);
      continue;
    }
    if (stmt?.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type === 'Identifier' && isFunctionExpr(decl.init)) {
        map.set(decl.id.name, decl.init.body);
      }
    }
  }
  return map;
}

function resolveHelperCapabilities(stmts, bindings, scopeConsts, code) {
  const fnMap = collectDeclaredFunctions(stmts);
  const requestHelpers = new Set();
  const assertHelpers = new Set();
  const helperTautologies = new Map();

  for (let pass = 0; pass <= fnMap.size; pass += 1) {
    let changed = false;
    for (const [name, body] of fnMap.entries()) {
      const localConsts = body?.type === 'BlockStatement' ? collectConstBindings(body.body, scopeConsts) : scopeConsts;
      walkReachable(body, node => {
        if (node.type !== 'CallExpression') return;
        const calleeName = node.callee?.type === 'Identifier' ? node.callee.name : null;
        if (isDirectRequestCall(node, bindings) || (calleeName && requestHelpers.has(calleeName))) {
          if (!requestHelpers.has(name)) { requestHelpers.add(name); changed = true; }
        }
        const assertMethod = resolveAssertionCall(node, bindings);
        if (assertMethod) {
          const bad = checkAssertionTautology(assertMethod, node.arguments || [], localConsts, code);
          if (bad) helperTautologies.set(name, bad);
          else if (!assertHelpers.has(name)) { assertHelpers.add(name); changed = true; }
        } else if (calleeName && assertHelpers.has(calleeName) && !assertHelpers.has(name)) {
          assertHelpers.add(name);
          changed = true;
        }
      }, localConsts);
    }
    if (!changed) break;
  }
  return { requestHelpers, assertHelpers, helperTautologies };
}

function testNameOf(callNode) {
  const arg = callNode.arguments?.[0];
  if (arg?.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  if (arg?.type === 'TemplateLiteral' && !arg.expressions.length) return arg.quasis[0]?.value?.cooked ?? '<test>';
  return '<test>';
}

function findTestCallback(callNode) {
  for (let i = 1; i < (callNode.arguments?.length ?? 0); i += 1) {
    const arg = callNode.arguments[i];
    if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') return arg;
  }
  return null;
}

function inspectTestCase(callNode, bindings, helpers, scopeConsts, code, errors) {
  const callback = findTestCallback(callNode);
  if (!callback) return;
  const label = testNameOf(callNode);
  const localConsts = callback.body?.type === 'BlockStatement'
    ? collectConstBindings(callback.body.body, scopeConsts)
    : scopeConsts;
  let hasRequest = false;
  let hasValidAssertion = false;

  walkReachable(callback.body, node => {
    if (node.type !== 'CallExpression') return;
    const calleeName = node.callee?.type === 'Identifier' ? node.callee.name : null;
    if (isDirectRequestCall(node, bindings) || (calleeName && helpers.requestHelpers.has(calleeName))) {
      hasRequest = true;
    }
    if (calleeName && helpers.helperTautologies.has(calleeName)) {
      errors.push(`Test "${label}" invokes helper with invalid assertion: ${helpers.helperTautologies.get(calleeName)}`);
    }
    const assertMethod = resolveAssertionCall(node, bindings);
    if (assertMethod) {
      const bad = checkAssertionTautology(assertMethod, node.arguments || [], localConsts, code);
      if (bad) errors.push(`Test "${label}": ${bad}`);
      else hasValidAssertion = true;
    } else if (calleeName && helpers.assertHelpers.has(calleeName)) {
      hasValidAssertion = true;
    }
  }, localConsts);

  if (!hasRequest) {
    errors.push(`HTTP test "${label}" must issue at least one reachable requestJson(...) call.`);
  }
  if (!hasValidAssertion) {
    errors.push(`HTTP test "${label}" must contain at least one non-tautological assert.* check.`);
  }
}

function extractScopedBlocks(tree) {
  const blocks = [];
  const topStmts = [];
  for (const node of tree.body) {
    const expr = node.type === 'ExpressionStatement' ? node.expression : null;
    const awaitArg = expr?.type === 'AwaitExpression' ? expr.argument : expr;
    if (awaitArg?.type === 'CallExpression'
      && (awaitArg.callee?.type === 'ArrowFunctionExpression' || awaitArg.callee?.type === 'FunctionExpression')
      && awaitArg.callee.body?.type === 'BlockStatement') {
      blocks.push(awaitArg.callee.body.body);
    } else {
      topStmts.push(node);
    }
  }
  if (topStmts.length) blocks.unshift(topStmts);
  return blocks;
}

function findTestCallsInBlock(stmts) {
  const found = [];
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'ExpressionStatement') continue;
    const expr = stmt.expression?.type === 'AwaitExpression' ? stmt.expression.argument : stmt.expression;
    if (expr?.type === 'CallExpression' && expr.callee?.type === 'Identifier' && expr.callee.name === 'test') {
      found.push(expr);
    }
  }
  return found;
}

/**
 * Static AST guard for independent HTTP acceptance scripts:
 * - Rejects tautological/constant/reflexive assertions.
 * - Requires every HTTP `test(...)` to perform a reachable `requestJson` call
 *   and at least one non-constant assertion.
 */
export function validateHttpTestSemantics(code) {
  let tree;
  try {
    tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    return { ok: false, errors: [`Invalid JavaScript syntax: ${error.message}`] };
  }
  const baseBindings = collectModuleImports(tree);
  const errors = [];
  for (const stmts of extractScopedBlocks(tree)) {
    const bindings = collectBlockAliases(stmts, baseBindings);
    const scopeConsts = collectConstBindings(stmts);
    const helpers = resolveHelperCapabilities(stmts, bindings, scopeConsts, code);
    for (const testCall of findTestCallsInBlock(stmts)) {
      inspectTestCase(testCall, bindings, helpers, scopeConsts, code, errors);
    }
  }
  return { ok: errors.length === 0, errors };
}
