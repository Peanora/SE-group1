import { parse } from 'acorn';
import { handleAssertionCall } from './http-semantic-asserts.mjs';
import {
  UNKNOWN,
  bindIntentMeta,
  collectScopeConsts,
  collectScopeIntent,
  evalConst,
  extractRequestMeta,
  formatStatusSet,
  isAlwaysFalse,
  isFunctionNode,
  isStatusSubset,
  memberAccess,
  propName,
  statusWitness,
  updateMutatedMemberIntent,
} from './http-semantic-static.mjs';

export { formatStatusSet, isStatusSubset, statusWitness };

const ASSERT_MODULES = new Set(['node:assert', 'node:assert/strict']);
const MAX_HELPER_DEPTH = 8;
const LOOP_TYPES = new Set(['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement']);
const HARNESS_KEYS = { requestJson: 'requestIds', restartApp: 'restartIds', resetApp: 'resetIds' };

function recordHarnessImport(spec, local, state) {
  if (spec.type === 'ImportNamespaceSpecifier') { state.harnessNs.add(local); return; }
  const setKey = HARNESS_KEYS[spec.imported?.name];
  if (setKey) state[setKey].add(local);
}

function recordAssertImport(spec, local, state) {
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
    harnessNs: new Set(), assertNs: new Set(),
    requestIds: new Set(), restartIds: new Set(), resetIds: new Set(),
    assertObjs: new Set(), assertFns: new Map(),
  };
  for (const node of tree.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const mod = node.source?.value;
    for (const spec of node.specifiers || []) {
      const local = spec.local?.name;
      if (!local) continue;
      if (mod === './harness.mjs') recordHarnessImport(spec, local, state);
      else if (ASSERT_MODULES.has(mod)) recordAssertImport(spec, local, state);
    }
  }
  return state;
}

function bindAliasKey(initId, key, local, target) {
  if (target.harnessNs.has(initId) && HARNESS_KEYS[key]) target[HARNESS_KEYS[key]].add(local);
  if (target.assertNs.has(initId) || target.assertObjs.has(initId)) {
    if (key === 'default') target.assertObjs.add(local);
    else target.assertFns.set(local, key);
  }
}

function recordBlockDeclAlias(decl, target) {
  if (decl.id?.type === 'ObjectPattern' && decl.init?.type === 'Identifier') {
    for (const prop of decl.id.properties || []) {
      if (prop.type !== 'Property' || prop.value?.type !== 'Identifier') continue;
      const key = propName(prop.key, prop.computed);
      if (key) bindAliasKey(decl.init.name, key, prop.value.name, target);
    }
    return;
  }
  if (decl.id?.type !== 'Identifier') return;
  const access = memberAccess(decl.init);
  if (access) bindAliasKey(access.object, access.property, decl.id.name, target);
}

function collectBlockAliases(stmts, base) {
  const next = {
    harnessNs: new Set(base.harnessNs), assertNs: new Set(base.assertNs),
    requestIds: new Set(base.requestIds), restartIds: new Set(base.restartIds), resetIds: new Set(base.resetIds),
    assertObjs: new Set(base.assertObjs), assertFns: new Map(base.assertFns),
  };
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) recordBlockDeclAlias(decl, next);
  }
  return next;
}

function extractScopedBlocks(tree) {
  const blocks = [];
  const topStmts = [];
  for (const node of tree.body) {
    const expr = node.type === 'ExpressionStatement' ? node.expression : null;
    const awaitArg = expr?.type === 'AwaitExpression' ? expr.argument : expr;
    if (awaitArg?.type === 'CallExpression'
      && isFunctionNode(awaitArg.callee)
      && awaitArg.callee.body?.type === 'BlockStatement') {
      blocks.push(awaitArg.callee.body.body);
    } else {
      topStmts.push(node);
    }
  }
  if (topStmts.length) blocks.unshift(topStmts);
  return blocks;
}

function registerDeclaredFn(stmt, map) {
  if (stmt?.type === 'FunctionDeclaration' && stmt.id?.name) {
    map.set(stmt.id.name, { params: stmt.params || [], body: stmt.body });
    return;
  }
  if (stmt?.type !== 'VariableDeclaration') return;
  for (const decl of stmt.declarations || []) {
    if (decl.id?.type !== 'Identifier') continue;
    if (isFunctionNode(decl.init)) {
      map.set(decl.id.name, { params: decl.init.params || [], body: decl.init.body });
    } else {
      map.delete(decl.id.name);
    }
  }
}

function collectDeclaredFunctions(stmts, inherited = new Map()) {
  const map = new Map(inherited);
  for (const stmt of stmts || []) registerDeclaredFn(stmt, map);
  return map;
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

function isHarnessCall(callNode, bindings, setKey, expectedProp) {
  const callee = callNode.callee;
  if (callee?.type === 'Identifier' && bindings[setKey].has(callee.name)) return true;
  const access = memberAccess(callee);
  return Boolean(access && bindings.harnessNs.has(access.object) && access.property === expectedProp);
}

function resolveCallRef(node, env, ctx) {
  if (ctx.callRefs.has(node)) return ctx.callRefs.get(node);
  const res = inspectExpression(node, env, ctx);
  if (res) return res;
  if (node.callee?.type === 'MemberExpression') {
    const m = propName(node.callee.property, node.callee.computed);
    if (m === 'json' || m === 'text') {
      const obj = resolveRef(node.callee.object, env, ctx);
      if (obj?.kind === 'resp') return { kind: 'prop', respId: obj.respId, path: [m] };
    }
  }
  return { kind: 'expr', path: [] };
}

function resolveMemberRef(node, env, ctx) {
  const obj = resolveRef(node.object, env, ctx);
  const key = propName(node.property, node.computed) ?? '*';
  if (!obj) return null;
  if (obj.kind === 'resp') return { kind: 'prop', respId: obj.respId, path: [key] };
  if (obj.kind === 'prop') return { kind: 'prop', respId: obj.respId, path: [...obj.path, key] };
  if (obj.kind === 'local') return { kind: 'local', path: [...obj.path, key] };
  if (obj.kind === 'const' && obj.value && typeof obj.value === 'object' && key in obj.value) {
    return { kind: 'const', value: obj.value[key] };
  }
  return { kind: 'expr', path: [...(obj.path || []), key] };
}

function resolveRef(node, env, ctx) {
  if (!node) return null;
  if (node.type === 'AwaitExpression') return resolveRef(node.argument, env, ctx);
  if (node.type === 'ChainExpression') return resolveRef(node.expression, env, ctx);
  if (node.type === 'Identifier') {
    if (env.refs.has(node.name)) return env.refs.get(node.name);
    const val = evalConst(node, env.consts);
    return val !== UNKNOWN ? { kind: 'const', value: val } : { kind: 'local', path: [] };
  }
  if (node.type === 'CallExpression') return resolveCallRef(node, env, ctx);
  if (node.type === 'MemberExpression') return resolveMemberRef(node, env, ctx);
  const cval = evalConst(node, env.consts);
  return cval !== UNKNOWN ? { kind: 'const', value: cval } : { kind: 'expr', path: [] };
}

function childPropertyRef(ref, key) {
  if (ref?.kind === 'resp') return { kind: 'prop', respId: ref.respId, path: [key] };
  if (ref?.kind === 'prop') return { kind: 'prop', respId: ref.respId, path: [...ref.path, key] };
  return null;
}

function bindPattern(pattern, ref, val, env) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') {
    if (ref) env.refs.set(pattern.name, ref);
    if (val !== UNKNOWN) env.consts.set(pattern.name, val);
    return;
  }
  if (pattern.type !== 'ObjectPattern') return;
  for (const prop of pattern.properties || []) {
    if (prop.type !== 'Property') continue;
    const key = propName(prop.key, prop.computed);
    if (!key) continue;
    const childVal = val !== UNKNOWN && val && typeof val === 'object' && key in val ? val[key] : UNKNOWN;
    bindPattern(prop.value, childPropertyRef(ref, key), childVal, env);
  }
}

function invokeFn(fn, argNodes, env, ctx) {
  if (!fn || ctx.depth >= MAX_HELPER_DEPTH) return null;
  const childEnv = {
    bindings: env.bindings,
    fnMap: new Map(env.fnMap),
    consts: new Map(env.consts),
    refs: new Map(env.refs),
    profiles: new Map(env.profiles),
    pathPatterns: new Map(env.pathPatterns),
    optMeta: new Map(env.optMeta),
  };
  for (let i = 0; i < fn.params.length; i += 1) {
    const p = fn.params[i];
    const target = p.type === 'AssignmentPattern' ? p.left : p;
    const argNode = i < argNodes.length ? argNodes[i] : (p.type === 'AssignmentPattern' ? p.right : null);
    const ref = i < argNodes.length ? resolveRef(argNodes[i], env, ctx) : null;
    const val = i < argNodes.length ? evalConst(argNodes[i], env.consts)
      : (p.type === 'AssignmentPattern' ? evalConst(p.right, env.consts) : UNKNOWN);
    if (target?.type === 'Identifier') {
      childEnv.consts.delete(target.name);
      childEnv.refs.delete(target.name);
      childEnv.fnMap.delete(target.name);
    }
    bindPattern(target, ref, val, childEnv);
    bindIntentMeta(target, argNode, env, childEnv);
  }
  const prevDepth = ctx.depth;
  const prevCalls = ctx.callRefs;
  ctx.depth += 1;
  ctx.callRefs = new WeakMap();
  const ret = fn.body?.type === 'BlockStatement'
    ? walkBlock(fn.body.body, childEnv, ctx)
    : (inspectExpression(fn.body, childEnv, ctx) ?? resolveRef(fn.body, childEnv, ctx));
  ctx.depth = prevDepth;
  ctx.callRefs = prevCalls;
  return ret;
}

function invokeHelper(fnName, argNodes, env, ctx) {
  return invokeFn(env.fnMap.get(fnName), argNodes, env, ctx);
}

function inspectUserCall(node, env, ctx) {
  const args = node.arguments || [];
  if (isFunctionNode(node.callee)) {
    return invokeFn({ params: node.callee.params || [], body: node.callee.body }, args, env, ctx);
  }
  if (node.callee?.type === 'Identifier' && env.fnMap.has(node.callee.name)) {
    return invokeHelper(node.callee.name, args, env, ctx);
  }
  return null;
}

function inspectCall(node, env, ctx) {
  if (ctx.callRefs.has(node)) return ctx.callRefs.get(node);
  ctx.callRefs.set(node, null);
  for (const arg of node.arguments || []) inspectExpression(arg, env, ctx);
  if (node.callee?.type === 'MemberExpression') inspectExpression(node.callee.object, env, ctx);
  if (isHarnessCall(node, env.bindings, 'requestIds', 'requestJson')) {
    const id = ctx.requests.length + 1;
    ctx.requests.push({
      id, ...extractRequestMeta(node, env),
      restartEpoch: ctx.lifecycle.restartApp, statusSet: null, hasStatusCheck: false,
    });
    const ref = { kind: 'resp', respId: id };
    ctx.callRefs.set(node, ref);
    return ref;
  }
  if (isHarnessCall(node, env.bindings, 'restartIds', 'restartApp')) { ctx.lifecycle.restartApp += 1; return null; }
  if (isHarnessCall(node, env.bindings, 'resetIds', 'resetApp')) { ctx.lifecycle.resetApp += 1; return null; }
  const assertMethod = resolveAssertionCall(node, env.bindings);
  if (assertMethod) { handleAssertionCall(assertMethod, node.arguments || [], env, ctx); return null; }
  const ret = inspectUserCall(node, env, ctx);
  if (ret) ctx.callRefs.set(node, ret);
  return ret;
}

function walkExprChildren(node, env, ctx) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item?.type) inspectExpression(item, env, ctx);
    } else if (value?.type) inspectExpression(value, env, ctx);
  }
}

function inspectExpression(node, env, ctx) {
  if (!node || typeof node !== 'object' || isFunctionNode(node)) return null;
  if (node.type === 'AwaitExpression') return inspectExpression(node.argument, env, ctx);
  if (node.type === 'ChainExpression') return inspectExpression(node.expression, env, ctx);
  if (node.type === 'CallExpression') return inspectCall(node, env, ctx);
  if (node.type === 'AssignmentExpression') {
    const ref = inspectExpression(node.right, env, ctx) ?? resolveRef(node.right, env, ctx);
    bindPattern(node.left, ref, evalConst(node.right, env.consts), env);
    bindIntentMeta(node.left, node.right, env, env);
    updateMutatedMemberIntent(node.left, node.right, env);
    return ref;
  }
  walkExprChildren(node, env, ctx);
  return null;
}

function walkVarDecl(stmt, env, ctx) {
  for (const decl of stmt.declarations || []) {
    const ref = inspectExpression(decl.init, env, ctx) ?? resolveRef(decl.init, env, ctx);
    const val = stmt.kind === 'const' ? evalConst(decl.init, env.consts) : UNKNOWN;
    bindPattern(decl.id, ref, val, env);
    bindIntentMeta(decl.id, decl.init, env, env);
  }
  return null;
}

function walkIfStmt(stmt, env, ctx) {
  inspectExpression(stmt.test, env, ctx);
  let ret = null;
  if (!isAlwaysFalse(stmt.test, env.consts)) ret = walkStmt(stmt.consequent, env, ctx) ?? ret;
  if (stmt.alternate) ret = walkStmt(stmt.alternate, env, ctx) ?? ret;
  return ret;
}

function walkLoopStmt(stmt, env, ctx) {
  if (stmt.init) walkStmt(stmt.init, env, ctx);
  if (stmt.right) inspectExpression(stmt.right, env, ctx);
  if (stmt.test) inspectExpression(stmt.test, env, ctx);
  return walkStmt(stmt.body, env, ctx);
}

function walkStmt(stmt, env, ctx) {
  if (!stmt) return null;
  if (stmt.type === 'VariableDeclaration') return walkVarDecl(stmt, env, ctx);
  if (stmt.type === 'ExpressionStatement') { inspectExpression(stmt.expression, env, ctx); return null; }
  if (stmt.type === 'ReturnStatement') return inspectExpression(stmt.argument, env, ctx) ?? resolveRef(stmt.argument, env, ctx);
  if (stmt.type === 'BlockStatement') return walkBlock(stmt.body, env, ctx);
  if (stmt.type === 'IfStatement') return walkIfStmt(stmt, env, ctx);
  if (LOOP_TYPES.has(stmt.type)) return walkLoopStmt(stmt, env, ctx);
  if (stmt.type === 'TryStatement') {
    const ret = walkBlock(stmt.block?.body, env, ctx);
    if (stmt.finalizer) walkBlock(stmt.finalizer.body, env, ctx);
    return ret;
  }
  return null;
}

function walkBlock(stmts, env, ctx) {
  const blockEnv = {
    ...env,
    bindings: collectBlockAliases(stmts, env.bindings),
    fnMap: collectDeclaredFunctions(stmts, env.fnMap),
  };
  let ret = null;
  for (const stmt of stmts || []) {
    const r = walkStmt(stmt, blockEnv, ctx);
    if (r) ret = r;
  }
  return ret;
}

function testNameOf(callNode) {
  const arg = callNode.arguments?.[0];
  if (arg?.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  if (arg?.type === 'TemplateLiteral' && !arg.expressions.length) return arg.quasis[0]?.value?.cooked ?? '<test>';
  return '<test>';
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

function analyzeTestCase(callNode, bindings, fnMap, scopeConsts, scopeIntent, code) {
  const name = testNameOf(callNode);
  const tags = name.match(/\[(?:REQ|TM|NFR|TC)-[\w-]+\]/gu) ?? [];
  const callback = callNode.arguments?.slice(1).find(isFunctionNode);
  const ctx = {
    code, requests: [], checks: [], lifecycle: { restartApp: 0, resetApp: 0 },
    assertCount: 0, hasTautology: false, depth: 0, callRefs: new WeakMap(),
    resolveRef,
  };
  if (!callback) return { name, tags, requests: [], checks: [], lifecycle: ctx.lifecycle, assertCount: 0, valid: false };
  const env = {
    bindings,
    fnMap: new Map(fnMap),
    consts: new Map(scopeConsts),
    refs: new Map(),
    profiles: new Map(scopeIntent.profiles),
    pathPatterns: new Map(scopeIntent.pathPatterns),
    optMeta: new Map(scopeIntent.optMeta),
  };
  if (callback.body?.type === 'BlockStatement') walkBlock(callback.body.body, env, ctx);
  else inspectExpression(callback.body, env, ctx);
  const valid = ctx.requests.length > 0 && ctx.assertCount > 0 && !ctx.hasTautology;
  return { name, tags, requests: ctx.requests, checks: ctx.checks, lifecycle: ctx.lifecycle, assertCount: ctx.assertCount, valid };
}

export function extractHttpSemantics(code) {
  let tree;
  try {
    tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    return { ok: false, error: error.message, tests: [] };
  }
  const baseBindings = collectModuleImports(tree);
  const tests = [];
  for (const stmts of extractScopedBlocks(tree)) {
    const bindings = collectBlockAliases(stmts, baseBindings);
    const scopeConsts = collectScopeConsts(stmts);
    const scopeIntent = collectScopeIntent(stmts, scopeConsts);
    const fnMap = collectDeclaredFunctions(stmts);
    for (const callNode of findTestCallsInBlock(stmts)) {
      tests.push(analyzeTestCase(callNode, bindings, fnMap, scopeConsts, scopeIntent, code));
    }
  }
  return { ok: true, tests };
}
