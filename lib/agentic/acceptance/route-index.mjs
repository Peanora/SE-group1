import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';

const cache = new Map();
const cacheSize = 4;
const functionTypes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const methods = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)$/u;
const identifier = node => node?.type === 'Identifier' ? node.name : null;
const literal = node => node?.type === 'Literal' ? node.value : undefined;
const propertyKey = node => (!node.computed && identifier(node.key)) || literal(node.key);
const member = node => node?.type === 'MemberExpression' && ((!node.computed && identifier(node.property)) || literal(node.property));
const property = (node, key) => node?.type === 'ObjectExpression' ? node.properties.find(item => propertyKey(item) === key)?.value : undefined;
const children = node => Object.values(node).flatMap(value => Array.isArray(value) ? value : [value]).filter(value => value?.type);

function scopeFor(node, parent) {
  if (!parent || functionTypes.has(node.type) || node.type === 'BlockStatement') return { bindings: new Map(), parent };
  return parent;
}

function registerBinding(node, scope, enclosing, module) {
  if (node.type === 'FunctionDeclaration' && node.id) enclosing.bindings.set(node.id.name, node);
  if (node.type === 'VariableDeclaration' && node.kind === 'const') {
    for (const binding of node.declarations) {
      if (identifier(binding.id)) scope.bindings.set(binding.id.name, binding.init);
    }
  }
  if (node.type === 'ImportDeclaration') {
    for (const item of node.specifiers) {
      module.imports.set(item.local.name, { source: node.source.value, name: item.imported?.name ?? literal(item.imported)
        ?? (item.type === 'ImportNamespaceSpecifier' ? '*' : 'default') });
    }
  }
}

function registerExports(node, module) {
  if (node.type === 'ExportDefaultDeclaration') module.exports.set('default', node.declaration);
  if (node.type !== 'ExportNamedDeclaration') return;
  for (const specifier of node.specifiers) {
    if (!node.source) module.exports.set(specifier.exported.name ?? literal(specifier.exported), specifier.local);
  }
  const declaration = node.declaration;
  if (declaration?.id) module.exports.set(declaration.id.name, declaration);
  for (const item of declaration?.declarations ?? []) {
    if (identifier(item.id)) module.exports.set(item.id.name, item.init);
  }
}

function readModule(file, metadata) {
  const ast = parse(file.content, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const module = { file: file.path, ast, imports: new Map(), exports: new Map() };
  function visit(node, enclosing, enclosingFunction) {
    const scope = scopeFor(node, enclosing);
    const owner = functionTypes.has(node.type) ? node : enclosingFunction;
    metadata.set(node, { scope, module, owner });
    registerBinding(node, scope, enclosing, module);
    registerExports(node, module);
    for (const child of children(node)) visit(child, scope, owner);
  }
  visit(ast, null, null);
  return module;
}

function mutationTarget(node) {
  if (node.type === 'AssignmentExpression') return node.left;
  if (node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete')) return node.argument;
  if (node.type === 'CallExpression' && ['push', 'unshift', 'splice', 'pop', 'shift'].includes(member(node.callee))) return node.callee.object;
  return null;
}

function markMutations(node, context) {
  let target = mutationTarget(node);
  while (target?.type === 'MemberExpression') target = target.object;
  if (identifier(target)) {
    const value = resolve(target, [], context).node;
    if (value) context.mutable.add(value);
  }
  for (const child of children(node)) markMutations(child, context);
}

function importModule(module, target, modules) {
  if (!target?.source.startsWith('.')) return null;
  return modules.get(posix.normalize(posix.join(posix.dirname(module.file), target.source)));
}

function findBinding(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name);
  }
  return undefined;
}

function resolveReference(node, env, context) {
  const info = context.metadata.get(node);
  if (node.type === 'Identifier') {
    for (const frame of env) {
      if (frame.owner === info.owner && frame.args.has(node.name)) return frame.args.get(node.name);
    }
    const local = findBinding(info.scope, node.name);
    if (local) return { node: local, env };
    const target = info.module.imports.get(node.name);
    return { node: importModule(info.module, target, context.modules)?.exports.get(target?.name), env };
  }
  const target = info.module.imports.get(identifier(node.object));
  if (target?.name === '*') return { node: importModule(info.module, target, context.modules)?.exports.get(member(node)), env };
  const object = resolve(node.object, env, context);
  return { node: property(object.node, member(node)), env: object.env };
}

function resolve(node, env, context, seen = new Set()) {
  if (!node || seen.has(node) || context.mutable.has(node)) return { node: undefined, env };
  if (!['Identifier', 'MemberExpression'].includes(node.type)) return { node, env };
  seen.add(node);
  const next = resolveReference(node, env, context);
  return next ? resolve(next.node, next.env, context, seen) : { node: undefined, env };
}

function unknown(status) {
  return { status: status ?? null, bodyKind: 'unknown', topLevelKeys: [], uncertain: true };
}

function jsonShape(node, env, context, status) {
  const value = resolve(node, env, context).node;
  const base = unknown(status);
  if (value?.type === 'ArrayExpression') return { ...base, bodyKind: 'json_array', uncertain: status == null };
  if (value?.type !== 'ObjectExpression') return base;
  const keys = value.properties.map(item => item.computed ? undefined : propertyKey(item));
  if (keys.some(key => key === undefined)) return base;
  return { ...base, bodyKind: 'json_object', topLevelKeys: [...new Set(keys.map(String))].sort(), uncertain: status == null };
}

function statusOf(node, env, context, fallback) {
  if (!node) return fallback;
  const value = literal(resolve(node, env, context).node);
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

const withBodyKind = (status, bodyKind) => ({ ...unknown(status), bodyKind, uncertain: status == null });

function serializedShape(body, env, context, status, media) {
  const resolved = resolve(body, env, context);
  const value = resolved.node;
  if (literal(value) === null) return withBodyKind(status, 'none');
  if ([204, 205, 304].includes(status) && literal(value) === '') return withBodyKind(status, 'none');
  if (value?.type === 'CallExpression' && identifier(value.callee.object) === 'JSON' && member(value.callee) === 'stringify') {
    return jsonShape(value.arguments[0], resolved.env, context, status);
  }
  if (typeof literal(value) === 'string' || value?.type === 'TemplateLiteral') {
    if (media.includes('json')) return typeof literal(value) === 'string' ? literalJsonShape(literal(value), status) : unknown(status);
    return withBodyKind(status, media.startsWith('text/html') ? 'html' : 'text');
  }
  return null;
}

function bodyShape(body, env, context, status, media) {
  if (!body || identifier(body) === 'undefined') return withBodyKind(status, 'none');
  return serializedShape(body, env, context, status, media) ?? unknown(status);
}

function literalJsonShape(value, status) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return { ...unknown(status), bodyKind: 'json_array', uncertain: status == null };
    if (parsed && typeof parsed === 'object') return { ...unknown(status), bodyKind: 'json_object', topLevelKeys: Object.keys(parsed).sort(), uncertain: status == null };
  } catch {
    return unknown(status);
  }
  return unknown(status);
}

function headerMedia(node, env, context) {
  const headers = resolve(node, env, context);
  const contentType = headers.node?.properties?.find(item => String(propertyKey(item)).toLowerCase() === 'content-type')?.value;
  const value = literal(resolve(contentType, headers.env, context).node);
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function platformShape(node, env, context) {
  const native = node.type === 'NewExpression';
  const init = native ? resolve(node.arguments[1], env, context) : { node, env };
  if (native && node.arguments[1] && !init.node) return unknown(null);
  const status = statusOf(property(init.node, 'status'), init.env, context, native ? 200 : null);
  const media = headerMedia(property(init.node, 'headers'), init.env, context);
  const body = native ? node.arguments[0] : property(node, 'body');
  if (init.node && (init.node.type !== 'ObjectExpression' || init.node.properties.some(item => item.computed || item.type === 'SpreadElement'))) {
    return unknown(null);
  }
  if (!native && !property(node, 'status') && !body) return unknown(null);
  return bodyShape(body, env, context, status, media);
}

function* returnNodes(node) {
  if (node.type === 'ReturnStatement') yield node;
  for (const child of children(node)) {
    if (!functionTypes.has(child.type)) yield* returnNodes(child);
  }
}

function fallbackHelper(call, env, context) {
  const name = identifier(call.callee) || member(call.callee);
  const [first, second, third] = call.arguments;
  if (name === 'json') return jsonShape(first, env, context, statusOf(second, env, context, 200));
  if (name === 'sendJson') return jsonShape(third, env, context, statusOf(second, env, context, null));
  return unknown(null);
}

function functionFrame(fn, args, env) {
  return { owner: fn, args: new Map(fn.params.map((param, i) => [
    identifier(param.type === 'AssignmentPattern' ? param.left : param),
    { node: args[i] ?? param.right, env },
  ])) };
}

function responseCall(call, env, context, trail) {
  const resolved = resolve(call.callee, env, context);
  const fn = resolved.node;
  if (!functionTypes.has(fn?.type)) return [{ shape: { ...fallbackHelper(call, env, context), uncertain: true }, trail }];
  if (trail.includes(fn)) return [{ shape: unknown(null), trail }];
  const calleeEnv = [functionFrame(fn, call.arguments, env), ...resolved.env];
  const targets = fn.body.type === 'BlockStatement' ? [...returnNodes(fn.body)] : [fn.body];
  if (!targets.length) return nodeJsonResponse(fn, calleeEnv, context, trail);
  return targets.flatMap(target => responseShapes(target.type === 'ReturnStatement' ? target.argument : target, calleeEnv, context, [...trail, fn, target]));
}

function nodeJsonResponse(fn, env, context, trail) {
  const statements = fn.body.body;
  const writes = statements.filter(node => member(node.expression?.callee) === 'writeHead');
  const ends = statements.filter(node => member(node.expression?.callee) === 'end');
  if (writes.length !== 1 || ends.length !== 1 || writes[0].start > ends[0].start) return [{ shape: unknown(null), trail: [...trail, fn] }];
  const { expression: write } = writes[0];
  const { expression: end } = ends[0];
  if (identifier(write.callee.object) !== identifier(end.callee.object)) return [{ shape: unknown(null), trail: [...trail, fn] }];
  const status = statusOf(write.arguments[0], env, context, null);
  const media = headerMedia(write.arguments[1], env, context);
  const shape = bodyShape(end.arguments[0], env, context, status, media);
  return [{ shape, trail: [...trail, fn, ends[0]] }];
}

function nativeJsonResponse(node, env, context, trail) {
  const [data, options] = node.arguments;
  const init = resolve(options, env, context);
  const status = statusOf(property(init.node, 'status'), init.env, context, options && !init.node ? null : 200);
  return [{ shape: jsonShape(data, env, context, status), trail }];
}

function responseShapes(expression, env, context, trail) {
  const resolved = resolve(expression, env, context);
  const node = resolved.node;
  if (node?.type === 'AwaitExpression') return responseShapes(node.argument, resolved.env, context, trail);
  if (node?.type === 'ConditionalExpression') {
    return [node.consequent, node.alternate].flatMap(branch => responseShapes(branch, resolved.env, context, [...trail, branch]));
  }
  if (node?.type === 'CallExpression') {
    if (identifier(node.callee.object) === 'Response' && member(node.callee) === 'json') return nativeJsonResponse(node, resolved.env, context, trail);
    return responseCall(node, resolved.env, context, trail);
  }
  const platform = node?.type === 'ObjectExpression' || (node?.type === 'NewExpression' && identifier(node.callee) === 'Response');
  return [{ shape: platform ? platformShape(node, resolved.env, context) : unknown(null), trail }];
}

function isPath(node, context) {
  return identifier(node) === 'pathname' || member(node) === 'pathname'
    || member(resolve(node, [], context).node) === 'pathname';
}

function isMethod(node, context) {
  return identifier(node) === 'method' || member(node) === 'method'
    || member(resolve(node, [], context).node) === 'method';
}

function regexFacts(node) {
  if (!node?.regex) return {};
  const { pattern, flags } = node.regex;
  return { path: '/' + pattern + '/' + flags, pathUncertain: true };
}

function pathTest(node, context) {
  if (node.type !== 'CallExpression') return {};
  const { callee, arguments: [arg] } = node;
  const name = member(callee);
  const path = literal(arg);
  if (name === 'startsWith' && isPath(callee.object, context) && typeof path === 'string') return { path: path + '*', pathUncertain: true };
  if (name === 'match' && isPath(callee.object, context)) return regexFacts(resolve(arg, [], context).node);
  if (name === 'test' && isPath(arg, context)) return regexFacts(resolve(callee.object, [], context).node);
  return {};
}

function guardFacts(node, context, positive = true) {
  if (!node) return {};
  if (node.type === 'UnaryExpression' && node.operator === '!') return guardFacts(node.argument, context, !positive);
  if (node.type === 'LogicalExpression' && node.operator === (positive ? '&&' : '||')) {
    return { ...guardFacts(node.left, context, positive), ...guardFacts(node.right, context, positive) };
  }
  if (node.type !== 'BinaryExpression') return positive ? positivePathTest(node, context) : {};
  if (!(positive ? ['===', '=='] : ['!==', '!=']).includes(node.operator)) return {};
  return equalityFacts(node.left, node.right, context) ?? equalityFacts(node.right, node.left, context) ?? {};
}

function positivePathTest(node, context) {
  const expression = node.type === 'Identifier' ? findBinding(context.metadata.get(node).scope, node.name) ?? node : node;
  return pathTest(expression, context);
}

function equalityFacts(left, right, context) {
  if (!right) return null;
  const value = literal(resolve(right, [], context).node);
  if (isMethod(left, context) && typeof value === 'string' && methods.test(value)) return { method: value };
  if (isPath(left, context)) {
    const path = typeof value === 'string' && value.startsWith('/') ? value : 'unknown';
    return { path, pathUncertain: path === 'unknown' };
  }
  return null;
}

function span(node, context) {
  const { module } = context.metadata.get(node);
  return { file: module.file, start: node.start, end: node.end, line: node.loc.start.line };
}

function responseOrigin(trail, fallback) {
  // Point through a shared serializer to the call that supplied concrete status or data.
  return trail.toReversed().find(node => {
    const expression = node.type === 'ReturnStatement' ? node.argument : node;
    return expression?.type === 'CallExpression'
      && expression.arguments.some(arg => ['Literal', 'ObjectExpression', 'ArrayExpression'].includes(arg.type));
  }) ?? trail.at(-1) ?? fallback;
}

function emitResponses(route, node, context, responses, initialSpans = [node]) {
  for (const { shape, trail } of responses) {
    const origin = responseOrigin(trail, node);
    const { file, line } = span(origin, context);
    const row = { method: route.method ?? 'unknown', path: route.path ?? 'unknown', ...shape, file, line,
      uncertain: shape.uncertain || !route.method || !route.path || Boolean(route.pathUncertain) };
    const spans = [...initialSpans, ...trail].map(item => span(item, context));
    const key = JSON.stringify(row);
    const previous = context.found.get(key);
    if (previous) previous.spans.push(...spans);
    else context.found.set(key, { row, spans });
  }
}

function emitDispatch(route, owner, handler, context) {
  const call = handler && { callee: handler, arguments: [] };
  const responses = call ? responseCall(call, [], context, [owner]) : [{ shape: unknown(null), trail: [] }];
  emitResponses(route, owner, context, responses);
}

function collectObjectRoute(node, context) {
  const handler = property(node, 'handler') ?? property(node, 'handle');
  const pathNode = property(node, 'path') ?? property(node, 'pathname') ?? property(node, 'pattern');
  const methodNode = property(node, 'method');
  if (!handler || (!pathNode && !methodNode)) return;
  const resolvedPath = resolve(pathNode, [], context).node;
  const path = literal(resolvedPath);
  const method = literal(resolve(methodNode, [], context).node);
  emitDispatch({ ...regexFacts(resolvedPath), ...(typeof path === 'string' ? { path } : {}),
    method: methods.test(method) ? method : undefined }, node, handler, context);
}

function collectDispatchProperty(node, context) {
  const key = propertyKey(node);
  const entry = typeof key === 'string' && key.match(/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)\s+(\/\S*)$/u);
  if (entry) emitDispatch({ method: entry[1], path: entry[2] }, node, node.value, context);
  if (typeof key === 'string' && key.startsWith('/') && node.value.type === 'ObjectExpression') {
    for (const item of node.value.properties) {
      const method = propertyKey(item);
      if (methods.test(method)) emitDispatch({ method, path: key }, item, item.value, context);
    }
  }
}

function collectDispatch(node, context) {
  if (node.type === 'ObjectExpression') return collectObjectRoute(node, context);
  if (node.type === 'Property') return collectDispatchProperty(node, context);
  if (node.type === 'ArrayExpression') {
    const [method, path, handler] = node.elements;
    if (methods.test(literal(method)) && typeof literal(path) === 'string' && literal(path).startsWith('/')) {
      emitDispatch({ method: literal(method), path: literal(path) }, node, handler, context);
    }
  }
  if (node.type === 'CallExpression') collectRegistration(node, context);
}

function collectRegistration(node, context) {
  const name = identifier(node.callee) || member(node.callee);
  if (['addRoute', 'registerRoute'].includes(name)) {
    const [method, path, handler] = node.arguments;
    emitDispatch({ method: methods.test(literal(method)) ? literal(method) : undefined,
      path: typeof literal(path) === 'string' ? literal(path) : undefined }, node, handler, context);
    return;
  }
  const router = identifier(node.callee.object);
  const method = typeof name === 'string' ? name.toUpperCase() : '';
  if (!/^(?:router|app|routes)$/iu.test(router) || !methods.test(method)) return;
  const [path, handler] = node.arguments;
  const value = literal(path);
  emitDispatch({ method, path: typeof value === 'string' && value.startsWith('/') ? value : undefined }, node, handler, context);
}

function collectSwitch(node, route, context) {
  for (const option of node.cases) {
    const facts = equalityFacts(node.discriminant, option.test, context);
    visitBlock(option.consequent, { ...route, ...facts, source: route.source ?? node }, context);
  }
}

function alwaysExits(node) {
  return ['ReturnStatement', 'ThrowStatement'].includes(node?.type)
    || (node?.type === 'BlockStatement' && alwaysExits(node.body.at(-1)));
}

function visitBlock(body, route, context) {
  let active = route;
  for (const child of body) {
    collectRoutes(child, active, context);
    if (child.type === 'IfStatement' && alwaysExits(child.consequent) && !child.alternate) {
      active = { ...active, ...guardFacts(child.test, context, false), source: active.source ?? child.test };
    }
  }
}

function collectRoutes(node, route, context) {
  collectDispatch(node, context);
  if (node.type === 'IfStatement') {
    collectRoutes(node.consequent, { ...route, ...guardFacts(node.test, context), source: route.source ?? node }, context);
    if (node.alternate) collectRoutes(node.alternate, { ...route, ...guardFacts(node.test, context, false), source: route.source ?? node }, context);
    return;
  }
  if (node.type === 'BlockStatement') return visitBlock(node.body, route, context);
  if (node.type === 'SwitchStatement') return collectSwitch(node, route, context);
  if (functionTypes.has(node.type)) route = {};
  if (node.type === 'ReturnStatement' && route.path) {
    const owner = context.metadata.get(node).owner;
    emitResponses(route, node, context, responseShapes(node.argument, [], context, [node]), [route.source, owner ?? node].filter(Boolean));
  }
  for (const child of children(node)) collectRoutes(child, route, context);
}

export function candidateRouteAnalysis(files) {
  const sources = files.filter(file => /^src\/.+\.mjs$/u.test(file.path)).sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
  const key = createHash('sha256').update(JSON.stringify(sources.map(({ path, content }) => [path, content]))).digest('hex');
  if (cache.has(key)) return cache.get(key);
  const context = { modules: new Map(), metadata: new WeakMap(), found: new Map(), mutable: new WeakSet() };
  for (const file of sources) {
    try {
      context.modules.set(file.path, readModule(file, context.metadata));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      const row = { method: 'unknown', path: 'unknown', ...unknown(null), file: file.path, line: error.loc?.line ?? 1 };
      context.found.set(file.path, { row, spans: [], diagnostic: 'Acorn parse error: ' + error.message });
    }
  }
  for (const { ast } of context.modules.values()) markMutations(ast, context);
  for (const { ast } of context.modules.values()) collectRoutes(ast, {}, context);
  const analysis = [...context.found.values()];
  cache.set(key, analysis);
  if (cache.size > cacheSize) cache.delete(cache.keys().next().value);
  return analysis;
}
