import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';

const digest = text => createHash('sha256').update(text).digest('hex');
const one = values => values.length === 1 ? values[0] : null;
const unwrap = value => value?.type === 'AwaitExpression' ? value.argument : value;
const name = node => node?.type === 'Identifier' ? node.name : null;
const field = (object, key) => object?.type === 'ObjectExpression' && object.properties.every(p => p.type === 'Property' && !p.computed && p.kind === 'init')
  ? one(object.properties.filter(p => (name(p.key) ?? p.key.value) === key))?.value : null;

function nodes(root, type) {
  const found = [], pending = [root];
  for (let count = 0; pending.length; count++) {
    if (count >= 80000) throw new Error('AST exceeds inspection budget');
    const node = pending.pop();
    if (!node || typeof node.type !== 'string') continue;
    if (node.type === type) found.push(node);
    if (node !== root && ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) continue;
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) pending.push(...child);
      else if (child?.type) pending.push(child);
    }
  }
  return found;
}

function declared(module, id, exported = false) {
  return one(module.body.map(node => node.type === 'ExportNamedDeclaration' ? node.declaration : exported ? null : node)
    .filter(node => node?.type === 'FunctionDeclaration' && name(node.id) === id));
}

function imported(module, local, file) {
  const imports = module.body.filter(node => node.type === 'ImportDeclaration' && typeof node.source.value === 'string' && node.source.value.startsWith('./'));
  return one(imports.flatMap(node => node.specifiers.filter(specifier => specifier.type === 'ImportSpecifier' && name(specifier.local) === local)
    .map(specifier => ({ path: path.posix.join(path.posix.dirname(file), node.source.value), id: name(specifier.imported) }))));
}

// Recognize the transparent JSON response adapter in the fixed candidate. No target code is evaluated.
function jsonAdapter(module, id) {
  const fn = declared(module, id, true), returned = fn?.body.body;
  if (!returned || returned.length !== 1 || returned[0].type !== 'ReturnStatement' || fn.params.length !== 2) return false;
  if (nodes(module, 'VariableDeclarator').some(node => name(node.id) === 'JSON') || module.body.some(node =>
    node.type === 'ImportDeclaration' && node.specifiers.some(specifier => name(specifier.local) === 'JSON')) || declared(module, 'JSON')) return false;
  const status = field(returned[0].argument, 'status'), body = field(returned[0].argument, 'body');
  return name(status) === name(fn.params[0]) && !!name(status) && body?.type === 'CallExpression' && !body.callee.computed
    && name(body.callee.object) === 'JSON' && name(body.callee.property) === 'stringify' && body.arguments.length === 1
    && !!name(fn.params[1]) && name(body.arguments[0]) === name(fn.params[1]);
}

function routeHandler(entry, route) {
  const createApp = declared(entry, 'createApp', true);
  const handle = one((createApp?.body.body ?? []).filter(node => node.type === 'FunctionDeclaration' && name(node.id) === 'handle'));
  if (!handle || !createApp.body.body.some(node => node.type === 'ReturnStatement' && name(field(node.argument, 'handle')) === 'handle')) return null;
  if (nodes(handle, 'Literal').filter(node => node.value === route).length !== 1) return null;
  const direct = handle.body.body.flatMap(node => node.type === 'TryStatement' ? node.block.body : [node]);
  const branch = one(direct.filter(node => node.type === 'IfStatement').filter(({ test }) => test.type === 'BinaryExpression' && test.operator === '==='
    && ((['path', 'pathname'].includes(name(test.left)) && test.right.value === route) || (['path', 'pathname'].includes(name(test.right)) && test.left.value === route))));
  const body = branch?.consequent.type === 'BlockStatement' ? branch.consequent.body : [branch?.consequent];
  const call = body.length === 1 && body[0]?.type === 'ReturnStatement' && unwrap(body[0].argument);
  const local = call?.type === 'CallExpression' && name(call.callee);
  if (local && (handle.params.some(node => name(node) === local) || nodes(handle, 'VariableDeclarator').some(node => name(node.id) === local)
    || nodes(handle, 'FunctionDeclaration').some(node => name(node.id) === local))) return null;
  return local;
}

function outputField(mod, handlerId, key, matchAdapter) {
  const fn = declared(mod, handlerId, true);
  if (!fn) return null;
  const successes = [];
  for (const returned of nodes(fn, 'ReturnStatement')) {
    const call = unwrap(returned.argument);
    if (call?.type !== 'CallExpression' || !name(call.callee) || !Number.isInteger(call.arguments[0]?.value)) return null;
    const status = call.arguments[0].value;
    if (status >= 400 && status <= 599) continue;
    if (status !== 200 || !matchAdapter(name(call.callee)) || call.arguments.length !== 2) return null;
    successes.push(call.arguments[1]);
  }
  const value = one(successes);
  const producer = value?.type === 'CallExpression' ? declared(mod, name(value.callee)) : fn;
  const object = producer === fn ? value : producer && one(nodes(producer, 'ReturnStatement'))?.argument;
  const output = field(object, key);
  if (!output) return null;
  const variable = name(output);
  const expr = variable ? one(nodes(producer, 'VariableDeclaration').filter(decl => decl.kind === 'const')
    .flatMap(decl => decl.declarations.filter(item => name(item.id) === variable)))?.init : output;
  if (!expr || !(expr.type === 'Literal' && Number.isFinite(expr.value)
    || nodes(expr, 'BinaryExpression').some(op => ['/', '*', '+', '-', '%'].includes(op.operator)))) return null;
  return expr.loc.start.line;
}

export function numericHttpOwner({ definition, tasks, integration, routes, checks, files }) {
  try {
    const failed = one(checks.filter(check => !check.passed));
    if (failed?.actual !== '响应未满足固定断言' || !checks.some(c => c.id === 'SYS_FINAL' && c.passed)) return null;
    const step = one(definition.steps.filter(s => s.type === 'request' && s.request.assertions.some(a => a.id === failed.id)));
    const rule = step?.request.assertions.find(a => a.id === failed.id), request = step?.request;
    const key = /^\$\.([A-Za-z_$][\w$]*)$/u.exec(rule?.path)?.[1];
    if (!key || rule.op !== 'jsonEquals' || !Number.isFinite(rule.value) || request.method !== 'GET' || !/^\/[a-zA-Z0-9/_-]+$/u.test(request.path)
      || !request.assertions.some(a => a.op === 'status' && a.value === 200 && checks.some(c => c.id === a.id && c.passed === true && c.actual === 'HTTP 200'))) return null;
    const route = one((routes ?? []).filter(item => item.method === 'GET' && item.path === request.path));
    if (!route?.requirementIds?.length || !route.requirementIds.every(id => step.requirementIds.includes(id))) return null;
    const ancestors = new Set(), parents = [...integration.dependsOn];
    while (parents.length) {
      const id = parents.pop(); if (ancestors.has(id)) continue;
      ancestors.add(id); parents.push(...tasks.find(task => task.id === id).dependsOn);
    }
    const owner = one(tasks.filter(t => ancestors.has(t.id) && route.requirementIds.every(id => t.requirementIds.includes(id))));
    if (!owner) return null;
    const read = file => {
      const text = files.find(item => item.path === file)?.content;
      if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024) throw new Error('Source unavailable');
      return parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    };
    const entryPath = 'src/app.mjs', entry = read(entryPath), local = routeHandler(entry, request.path);
    const target = local && imported(entry, local, entryPath);
    const writes = t => t.writePaths ?? t.suggestedFiles;
    if (!target || !/^src\/[A-Za-z0-9_./-]+\.mjs$/u.test(target.path) || !writes(owner).includes(target.path)
      || tasks.some(t => t.id !== owner.id && writes(t).includes(target.path))) return null;
    const module = read(target.path);
    const line = outputField(module, target.id, key, helper => {
      const ref = imported(module, helper, target.path);
      return ref && jsonAdapter(read(ref.path), ref.id);
    });
    if (!line) return null;
    return { taskId: owner.id, stepId: step.id, assertionId: rule.id, route: request.path, jsonPath: rule.path, expected: rule.value,
      file: target.path, line, fileHash: digest(files.find(f => f.path === target.path).content) };
  } catch { return null; }
}
