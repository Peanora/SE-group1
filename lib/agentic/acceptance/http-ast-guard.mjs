import { parse } from 'acorn';

const ASSERT_MODULES = new Set(['node:assert', 'node:assert/strict']);
const UNARY_ASSERT_METHODS = new Set(['ok']);
const BINARY_ASSERT_METHODS = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual',
  'notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
  'match', 'doesNotMatch',
]);
const MAX_HELPER_DEPTH = 12;

function propKeyName(prop) {
  if (!prop) return null;
  if (prop.type === 'Identifier') return prop.name;
  if (prop.type === 'Literal' && typeof prop.value === 'string') return prop.value;
  return null;
}

function memberAccess(node) {
  if (node?.type !== 'MemberExpression' || node.object?.type !== 'Identifier') return null;
  const prop = propKeyName(node.property);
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

function recordDestructuredAliases(pattern, initId, state) {
  for (const prop of pattern.properties || []) {
    if (prop.type !== 'Property' || prop.value?.type !== 'Identifier') continue;
    const key = propKeyName(prop.key);
    const local = prop.value.name;
    if (!key) continue;
    if (state.harnessNs.has(initId) && key === 'requestJson') state.requestIds.add(local);
    if (state.assertNs.has(initId) || state.assertObjs.has(initId)) {
      if (key === 'default') state.assertObjs.add(local);
      else state.assertFns.set(local, key);
    }
  }
}

function recordMemberAlias(decl, state) {
  if (decl.id?.type === 'ObjectPattern' && decl.init?.type === 'Identifier') {
    recordDestructuredAliases(decl.id, decl.init.name, state);
    return;
  }
  if (decl.id?.type !== 'Identifier') return;
  const access = memberAccess(decl.init);
  if (!access) return;
  if (state.harnessNs.has(access.object) && access.property === 'requestJson') state.requestIds.add(decl.id.name);
  if (state.assertNs.has(access.object) || state.assertObjs.has(access.object)) {
    if (access.property === 'default') state.assertObjs.add(decl.id.name);
    else state.assertFns.set(decl.id.name, access.property);
  }
}

function collectBlockAliases(stmts, base) {
  const next = {
    harnessNs: new Set(base.harnessNs),
    assertNs: new Set(base.assertNs),
    requestIds: new Set(base.requestIds),
    assertObjs: new Set(base.assertObjs),
    assertFns: new Map(base.assertFns),
  };
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) recordMemberAlias(decl, next);
  }
  return next;
}

function isFunctionExpr(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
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

function isAlwaysFalse(testNode, falseConsts) {
  if (!testNode) return false;
  if (testNode.type === 'Literal') return !testNode.value;
  if (testNode.type === 'UnaryExpression' && testNode.operator === '!' && testNode.argument?.type === 'Literal') {
    return Boolean(testNode.argument.value);
  }
  if (testNode.type === 'Identifier') return falseConsts.has(testNode.name);
  return false;
}

function collectPatternNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') { out.push(pattern.name); return out; }
  if (pattern.type === 'AssignmentPattern') return collectPatternNames(pattern.left, out);
  if (pattern.type === 'RestElement') return collectPatternNames(pattern.argument, out);
  if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) collectPatternNames(el, out);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties || []) {
      collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
    }
  }
  return out;
}

function updateScopeForVarDecl(stmt, scope) {
  for (const decl of stmt.declarations || []) {
    if (decl.id?.type !== 'Identifier') {
      for (const name of collectPatternNames(decl.id)) {
        scope.consts.delete(name);
        scope.falseConsts.delete(name);
        scope.fns.delete(name);
      }
      continue;
    }
    const name = decl.id.name;
    if (isFunctionExpr(decl.init)) {
      scope.fns.set(name, { params: decl.init.params || [], body: decl.init.body, defScope: scope });
      scope.consts.delete(name);
      scope.falseConsts.delete(name);
      continue;
    }
    scope.fns.delete(name);
    if (stmt.kind === 'const' && isStaticConstant(decl.init, scope.consts)) {
      scope.consts.add(name);
      if (isAlwaysFalse(decl.init, scope.falseConsts)) scope.falseConsts.add(name);
      else scope.falseConsts.delete(name);
    } else {
      scope.consts.delete(name);
      scope.falseConsts.delete(name);
    }
  }
}

function enterBlockScope(stmts, parent) {
  const scope = {
    bindings: collectBlockAliases(stmts, parent.bindings),
    consts: new Set(parent.consts),
    falseConsts: new Set(parent.falseConsts),
    fns: new Map(parent.fns),
  };
  for (const stmt of stmts || []) {
    if (stmt?.type === 'FunctionDeclaration' && stmt.id?.name) {
      scope.fns.set(stmt.id.name, { params: stmt.params || [], body: stmt.body, defScope: scope });
      scope.consts.delete(stmt.id.name);
      scope.falseConsts.delete(stmt.id.name);
    } else if (stmt?.type === 'VariableDeclaration') {
      updateScopeForVarDecl(stmt, scope);
    }
  }
  return scope;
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

function isTruthyStaticLiteral(node) {
  return node?.type === 'Literal' && Boolean(node.value);
}

function checkUnaryAssertionTautology(arg, method, constNames, code) {
  if (isStaticConstant(arg, constNames)) {
    return `Tautological assertion assert.${method}(${code.slice(arg.start, arg.end)}) is forbidden.`;
  }
  if (arg.type === 'BinaryExpression' && ['===', '==', '<=', '>='].includes(arg.operator)
    && normalizedSlice(arg.left, code) === normalizedSlice(arg.right, code)) {
    return `Reflexive assertion assert.${method}(${code.slice(arg.start, arg.end)}) is forbidden.`;
  }
  if (arg.type === 'LogicalExpression' && arg.operator === '||'
    && (isTruthyStaticLiteral(arg.left) || isTruthyStaticLiteral(arg.right))) {
    return `Tautological assertion assert.${method}(${code.slice(arg.start, arg.end)}) is forbidden.`;
  }
  return null;
}

function checkAssertionTautology(method, args, constNames, code) {
  if (UNARY_ASSERT_METHODS.has(method)) {
    return args.length >= 1 ? checkUnaryAssertionTautology(args[0], method, constNames, code) : null;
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

function buildCallScope(fn, argNodes, callerScope) {
  const base = fn.defScope ?? callerScope;
  const scope = {
    bindings: base.bindings,
    consts: new Set(base.consts),
    falseConsts: new Set(base.falseConsts),
    fns: new Map(base.fns),
  };
  for (let i = 0; i < (fn.params?.length ?? 0); i += 1) {
    const p = fn.params[i];
    for (const name of collectPatternNames(p)) {
      scope.fns.delete(name);
      scope.consts.delete(name);
      scope.falseConsts.delete(name);
    }
    const target = p.type === 'AssignmentPattern' ? p.left : p;
    if (target?.type !== 'Identifier') continue;
    const arg = i < argNodes.length ? argNodes[i] : (p.type === 'AssignmentPattern' ? p.right : null);
    const argScope = i < argNodes.length ? callerScope : base;
    if (arg && isStaticConstant(arg, argScope.consts)) {
      scope.consts.add(target.name);
      if (isAlwaysFalse(arg, argScope.falseConsts)) scope.falseConsts.add(target.name);
    }
  }
  return scope;
}

function invokeFnBody(fn, argNodes, callerScope, state) {
  if (!fn?.body || state.depth >= MAX_HELPER_DEPTH || state.visiting.has(fn.body)) return;
  const callScope = buildCallScope(fn, argNodes, callerScope);
  state.visiting.add(fn.body);
  state.depth += 1;
  try {
    if (fn.body.type === 'BlockStatement') walkBlock(fn.body.body, callScope, state);
    else walkNode(fn.body, callScope, state);
  } finally {
    state.depth -= 1;
    state.visiting.delete(fn.body);
  }
}

function walkCallExpression(node, scope, state) {
  const args = node.arguments || [];
  for (const arg of args) {
    if (isFunctionExpr(arg)) {
      invokeFnBody({ params: arg.params || [], body: arg.body, defScope: scope }, [], scope, state);
    } else {
      walkNode(arg, scope, state);
    }
  }
  if (isFunctionExpr(node.callee)) {
    invokeFnBody({ params: node.callee.params || [], body: node.callee.body, defScope: scope }, args, scope, state);
  } else {
    walkNode(node.callee, scope, state);
  }
  if (isDirectRequestCall(node, scope.bindings)) state.hasRequest = true;
  const assertMethod = resolveAssertionCall(node, scope.bindings);
  if (assertMethod) {
    const bad = checkAssertionTautology(assertMethod, args, scope.consts, state.code);
    if (bad) state.errors.push(`Test "${state.label}": ${bad}`);
    else state.hasValidAssertion = true;
    return;
  }
  if (node.callee?.type === 'Identifier' && scope.fns.has(node.callee.name)) {
    invokeFnBody(scope.fns.get(node.callee.name), args, scope, state);
  }
}

function walkChildren(node, scope, state) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item?.type) walkNode(item, scope, state);
    } else if (value?.type) {
      walkNode(value, scope, state);
    }
  }
}

function walkNode(node, scope, state) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'FunctionDeclaration' || isFunctionExpr(node)) return;
  if (node.type === 'BlockStatement') {
    walkBlock(node.body, scope, state);
    return;
  }
  if (node.type === 'IfStatement') {
    walkNode(node.test, scope, state);
    if (!isAlwaysFalse(node.test, scope.falseConsts)) walkNode(node.consequent, scope, state);
    if (node.alternate) walkNode(node.alternate, scope, state);
    return;
  }
  if (node.type === 'CallExpression') {
    walkCallExpression(node, scope, state);
    return;
  }
  walkChildren(node, scope, state);
}

function walkBlock(stmts, parentScope, state) {
  const scope = enterBlockScope(stmts, parentScope);
  for (const stmt of stmts || []) walkNode(stmt, scope, state);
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
    if (isFunctionExpr(arg)) return arg;
  }
  return null;
}

function inspectTestCase(callNode, blockScope, code, errors) {
  const callback = findTestCallback(callNode);
  if (!callback) return;
  const label = testNameOf(callNode);
  const state = {
    label,
    code,
    errors,
    hasRequest: false,
    hasValidAssertion: false,
    visiting: new Set(),
    depth: 0,
  };
  invokeFnBody({ params: callback.params || [], body: callback.body, defScope: blockScope }, [], blockScope, state);
  if (!state.hasRequest) {
    errors.push(`HTTP test "${label}" must issue at least one reachable requestJson(...) call.`);
  }
  if (!state.hasValidAssertion) {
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
      && isFunctionExpr(awaitArg.callee)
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
 *   and at least one non-constant assertion (including through nested reachable helpers).
 */
export function validateHttpTestSemantics(code) {
  let tree;
  try {
    tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    return { ok: false, errors: [`Invalid JavaScript syntax: ${error.message}`] };
  }
  const baseScope = {
    bindings: collectModuleImports(tree),
    consts: new Set(),
    falseConsts: new Set(),
    fns: new Map(),
  };
  const errors = [];
  for (const stmts of extractScopedBlocks(tree)) {
    const blockScope = enterBlockScope(stmts, baseScope);
    for (const testCall of findTestCallsInBlock(stmts)) {
      inspectTestCase(testCall, blockScope, code, errors);
    }
  }
  return { ok: errors.length === 0, errors };
}
