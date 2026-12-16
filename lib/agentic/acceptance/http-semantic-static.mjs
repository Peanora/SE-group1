import {
  classifyPathKind,
  classifyStaticValue,
  normalizeRoutePath,
} from './http-intent-policy.mjs';

const ALL_STATUS_CODES = Array.from({ length: 500 }, (_, i) => i + 100);
export const ALL_STATUS_SET = new Set(ALL_STATUS_CODES);
export const OK_STATUS_SET = new Set(ALL_STATUS_CODES.filter(s => s >= 200 && s < 300));
export const UNKNOWN = Symbol('unknown');

export function isStatusSubset(nextSet, prevSet) {
  for (const s of nextSet) if (!prevSet.has(s)) return false;
  return nextSet.size > 0;
}

export function statusWitness(nextSet, prevSet) {
  for (const preferred of [201, 200, 204, 404, 500, 400]) {
    if (nextSet.has(preferred) && !prevSet.has(preferred)) return preferred;
  }
  for (const s of nextSet) if (!prevSet.has(s)) return s;
  return null;
}

export function formatStatusSet(set) {
  const arr = [...set].sort((a, b) => a - b);
  if (arr.length <= 6) return '[' + arr.join(', ') + ']';
  return `[${arr[0]}..${arr[arr.length - 1]} (${arr.length} codes)]`;
}

export function statusSetOf(fn) {
  const out = new Set();
  for (const s of ALL_STATUS_CODES) if (fn(s)) out.add(s);
  return out;
}

export function intersectStatus(a, b) {
  if (!a) return new Set(b);
  if (!b) return new Set(a);
  const out = new Set();
  for (const s of a) if (b.has(s)) out.add(s);
  return out;
}

export function complementStatus(a) {
  return statusSetOf(s => !a.has(s));
}

export function propName(prop, computed = false) {
  if (!prop) return null;
  if (!computed && prop.type === 'Identifier') return prop.name;
  if (prop.type === 'Literal' && (typeof prop.value === 'string' || typeof prop.value === 'number')) {
    return String(prop.value);
  }
  return null;
}

export function memberAccess(node) {
  if (node?.type !== 'MemberExpression' || node.object?.type !== 'Identifier') return null;
  const property = propName(node.property, node.computed);
  return property ? { object: node.object.name, property } : null;
}

export function isFunctionNode(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function evalBinaryConst(op, left, right) {
  const ops = {
    '+': () => left + right, '-': () => left - right, '*': () => left * right,
    '/': () => left / right, '%': () => left % right,
    '===': () => left === right, '!==': () => left !== right,
    '==': () => left == right, '!=': () => left != right,
    '<': () => left < right, '<=': () => left <= right,
    '>': () => left > right, '>=': () => left >= right,
  };
  return ops[op] ? ops[op]() : UNKNOWN;
}

function evalTemplateConst(node, consts) {
  let out = node.quasis[0]?.value?.cooked ?? '';
  for (let i = 0; i < node.expressions.length; i += 1) {
    const val = evalConst(node.expressions[i], consts);
    if (val === UNKNOWN) return UNKNOWN;
    out += String(val) + (node.quasis[i + 1]?.value?.cooked ?? '');
  }
  return out;
}

function evalArrayConst(node, consts) {
  const items = [];
  for (const el of node.elements) {
    const val = el ? evalConst(el, consts) : undefined;
    if (val === UNKNOWN) return UNKNOWN;
    items.push(val);
  }
  return items;
}

function evalObjectConst(node, consts) {
  const obj = {};
  for (const p of node.properties) {
    if (p.type !== 'Property' || p.computed) return UNKNOWN;
    const key = propName(p.key, false);
    const val = evalConst(p.value, consts);
    if (!key || val === UNKNOWN) return UNKNOWN;
    obj[key] = val;
  }
  return obj;
}

function evalNewConst(node, consts) {
  if (node.callee?.name === 'Set' && node.arguments.length === 1) {
    const arr = evalConst(node.arguments[0], consts);
    return Array.isArray(arr) ? new Set(arr) : UNKNOWN;
  }
  if (node.callee?.name === 'RegExp' && node.arguments.length >= 1) {
    const pat = evalConst(node.arguments[0], consts);
    const fl = node.arguments[1] ? evalConst(node.arguments[1], consts) : '';
    if (typeof pat === 'string' && typeof fl === 'string') {
      try { return new RegExp(pat, fl); } catch { return UNKNOWN; }
    }
  }
  return UNKNOWN;
}

function evalUnaryConst(node, consts) {
  const arg = evalConst(node.argument, consts);
  if (arg === UNKNOWN) return UNKNOWN;
  const ops = { '!': () => !arg, '-': () => -arg, '+': () => +arg, typeof: () => typeof arg };
  return ops[node.operator] ? ops[node.operator]() : UNKNOWN;
}

const CONST_EVAL = {
  Literal: node => (node.regex ? new RegExp(node.regex.pattern, node.regex.flags) : node.value),
  Identifier: (node, consts) => {
    if (node.name === 'undefined') return undefined;
    if (node.name === 'NaN') return Number.NaN;
    if (node.name === 'Infinity') return Number.POSITIVE_INFINITY;
    return consts.has(node.name) ? consts.get(node.name) : UNKNOWN;
  },
  TemplateLiteral: evalTemplateConst,
  UnaryExpression: evalUnaryConst,
  BinaryExpression: (node, consts) => {
    const left = evalConst(node.left, consts);
    const right = evalConst(node.right, consts);
    return (left === UNKNOWN || right === UNKNOWN) ? UNKNOWN : evalBinaryConst(node.operator, left, right);
  },
  ArrayExpression: evalArrayConst,
  ObjectExpression: evalObjectConst,
  NewExpression: evalNewConst,
};

export function evalConst(node, consts) {
  if (!node) return UNKNOWN;
  const fn = CONST_EVAL[node.type];
  return fn ? fn(node, consts) : UNKNOWN;
}

export function collectScopeConsts(stmts, inherited = new Map()) {
  const consts = new Map(inherited);
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type !== 'Identifier') continue;
      const val = evalConst(decl.init, consts);
      if (val !== UNKNOWN) consts.set(decl.id.name, val);
    }
  }
  return consts;
}

export function isAlwaysFalse(node, consts) {
  const val = evalConst(node, consts);
  return val !== UNKNOWN && !val;
}

function evalTemplatePath(node, env) {
  let out = node.quasis[0]?.value?.cooked ?? '';
  for (let i = 0; i < node.expressions.length; i += 1) {
    const part = evalPathSegment(node.expressions[i], env);
    out += (part ?? ':param') + (node.quasis[i + 1]?.value?.cooked ?? '');
  }
  return out;
}

function evalBinaryPath(node, env) {
  const left = evalPathSegment(node.left, env);
  const right = evalPathSegment(node.right, env);
  return (left !== null || right !== null) ? (left ?? ':param') + (right ?? ':param') : null;
}

function evalPathSegment(argNode, env) {
  if (!argNode) return null;
  const cval = evalConst(argNode, env.consts);
  if (typeof cval === 'string' || typeof cval === 'number') return String(cval);
  if (argNode.type === 'Identifier' && env.pathPatterns?.has(argNode.name)) {
    return env.pathPatterns.get(argNode.name);
  }
  if (argNode.type === 'TemplateLiteral') return evalTemplatePath(argNode, env);
  if (argNode.type === 'BinaryExpression' && argNode.operator === '+') return evalBinaryPath(argNode, env);
  return null;
}

function extractPathPattern(argNode, env) {
  if (!argNode) return { pattern: '', canonicalPath: '', pathKind: 'unknown' };
  const raw = evalPathSegment(argNode, env);
  if (raw === null) return { pattern: ':dynamic', canonicalPath: ':dynamic', pathKind: 'api' };
  const clean = raw.split(/[?#]/u, 1)[0].trim();
  const canonicalPath = normalizeRoutePath(raw);
  return { pattern: clean, canonicalPath, pathKind: classifyPathKind(canonicalPath) };
}

function extractRepeatProfile(node, env) {
  if (node.callee?.type !== 'MemberExpression' || node.arguments.length !== 1) return null;
  if (propName(node.callee.property, node.callee.computed) !== 'repeat') return null;
  const str = evalConst(node.callee.object, env.consts);
  const count = evalConst(node.arguments[0], env.consts);
  if (typeof str !== 'string' || typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null;
  if (!str.trim().length || count === 0) return { kind: 'empty_string' };
  return { kind: str.length * count >= 200 ? 'overlong_string' : 'non_empty_string' };
}

function extractObjectProfile(node, env) {
  const keys = {};
  let hasOpaqueSpread = false;
  for (const prop of node.properties || []) {
    if (prop.type === 'SpreadElement') {
      const spreadProfile = extractValueProfile(prop.argument, env);
      if (spreadProfile?.kind === 'object' && spreadProfile.keys) Object.assign(keys, spreadProfile.keys);
      else hasOpaqueSpread = true;
      continue;
    }
    if (prop.type !== 'Property' || prop.computed) { hasOpaqueSpread = true; continue; }
    const key = propName(prop.key, false);
    if (key) keys[key] = extractValueProfile(prop.value, env);
  }
  if (!Object.keys(keys).length) return hasOpaqueSpread ? { kind: 'dynamic' } : { kind: 'empty_object', keys: {} };
  return { kind: 'object', keys };
}

function extractCallProfile(node, env) {
  const rep = extractRepeatProfile(node, env);
  if (rep) return rep;
  const access = memberAccess(node.callee);
  if (access?.object === 'JSON' && access.property === 'stringify' && node.arguments.length >= 1) {
    return extractValueProfile(node.arguments[0], env);
  }
  return { kind: 'dynamic' };
}

function extractValueProfile(node, env) {
  if (!node) return null;
  const cval = evalConst(node, env.consts);
  if (cval !== UNKNOWN) return classifyStaticValue(cval);
  if (node.type === 'Identifier' && env.profiles?.has(node.name)) return env.profiles.get(node.name);
  if (node.type === 'TemplateLiteral') {
    const hasStaticText = node.quasis.some(q => (q.value?.cooked ?? '').trim().length > 0);
    return { kind: hasStaticText ? 'non_empty_string' : 'dynamic' };
  }
  if (node.type === 'CallExpression') return extractCallProfile(node, env);
  if (node.type === 'ArrayExpression') {
    return { kind: node.elements.length === 0 ? 'empty_array' : 'non_empty_array' };
  }
  if (node.type === 'ObjectExpression') return extractObjectProfile(node, env);
  return { kind: 'dynamic' };
}

function hasAuthHeaderInObject(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return Object.entries(obj).some(([k, v]) => /^(?:authorization|cookie)$/iu.test(k) && v !== undefined && v !== null && v !== '');
}

function hasAuthHeaderNode(node, env) {
  if (!node) return false;
  const cval = evalConst(node, env.consts);
  if (cval !== UNKNOWN) return hasAuthHeaderInObject(cval);
  if (node.type === 'ObjectExpression') {
    return node.properties.some(prop => {
      if (prop.type === 'SpreadElement') return hasAuthHeaderNode(prop.argument, env);
      const key = propName(prop.key, prop.computed);
      return Boolean(key && /^(?:authorization|cookie)$/iu.test(key) && evalConst(prop.value, env.consts) !== undefined);
    });
  }
  if (node.type === 'Identifier' && env.profiles?.has(node.name)) {
    const p = env.profiles.get(node.name);
    return p?.kind === 'object' && Object.keys(p.keys || {}).some(k => /^(?:authorization|cookie)$/iu.test(k));
  }
  return false;
}

function readObjectOptions(optNode, env) {
  let method = 'GET';
  let hasBody = false;
  let bodyProfile = null;
  let hasAuthHeader = false;
  let sqliteFault;
  for (const prop of optNode.properties) {
    if (prop.type === 'SpreadElement') {
      const spreadMeta = extractOptMeta(prop.argument, env);
      if (spreadMeta) {
        method = spreadMeta.method;
        sqliteFault = spreadMeta.sqliteFault ?? sqliteFault;
        hasBody = spreadMeta.hasBody;
        bodyProfile = spreadMeta.bodyProfile;
        hasAuthHeader = hasAuthHeader || spreadMeta.hasAuthHeader;
      } else {
        method = 'UNKNOWN';
      }
      continue;
    }
    const key = propName(prop.key, prop.computed);
    if (key === 'method') {
      const mv = evalConst(prop.value, env.consts);
      method = typeof mv === 'string' ? mv.toUpperCase() : 'UNKNOWN';
    } else if (key === 'body' && evalConst(prop.value, env.consts) !== undefined) {
      hasBody = true;
      bodyProfile = extractValueProfile(prop.value, env);
    } else if (key === 'sqliteFault') {
      sqliteFault = evalConst(prop.value, env.consts) ?? 'UNKNOWN';
    } else if (key === 'headers' && hasAuthHeaderNode(prop.value, env)) {
      hasAuthHeader = true;
    }
  }
  return { method, hasBody, bodyProfile, hasAuthHeader, sqliteFault };
}

function extractOptMeta(optNode, env) {
  if (!optNode) return null;
  const cOpt = evalConst(optNode, env.consts);
  if (cOpt && typeof cOpt === 'object') {
    const method = typeof cOpt.method === 'string' ? cOpt.method.toUpperCase() : 'GET';
    const hasBody = Object.hasOwn(cOpt, 'body') && cOpt.body !== undefined;
    const bodyProfile = hasBody ? classifyStaticValue(cOpt.body) : null;
    const hasAuthHeader = hasAuthHeaderInObject(cOpt.headers);
    return { method, hasBody, bodyProfile, hasAuthHeader, sqliteFault: cOpt.sqliteFault };
  }
  if (optNode.type === 'ObjectExpression') return readObjectOptions(optNode, env);
  if (optNode.type === 'Identifier' && env.optMeta?.has(optNode.name)) return env.optMeta.get(optNode.name);
  return null;
}

export function extractRequestMeta(callNode, env) {
  const pathInfo = extractPathPattern(callNode.arguments?.[0], env);
  const optNode = callNode.arguments?.[1];
  const base = {
    pathPattern: pathInfo.pattern,
    canonicalPath: pathInfo.canonicalPath,
    pathKind: pathInfo.pathKind,
  };
  if (!optNode) return { method: 'GET', hasBody: false, bodyProfile: null, hasAuthHeader: false, ...base };
  const opts = extractOptMeta(optNode, env) ?? { method: 'UNKNOWN', hasBody: false, bodyProfile: null, hasAuthHeader: false };
  return { ...opts, ...base };
}

export function bindIntentMeta(pattern, sourceNode, sourceEnv, targetEnv) {
  if (pattern?.type !== 'Identifier') return;
  const name = pattern.name;
  const profile = extractValueProfile(sourceNode, sourceEnv);
  if (profile) targetEnv.profiles.set(name, profile);
  else targetEnv.profiles.delete(name);
  const pathSeg = evalPathSegment(sourceNode, sourceEnv);
  if (pathSeg !== null) targetEnv.pathPatterns.set(name, pathSeg);
  else targetEnv.pathPatterns.delete(name);
  const opt = extractOptMeta(sourceNode, sourceEnv);
  if (opt) targetEnv.optMeta.set(name, opt);
  else targetEnv.optMeta.delete(name);
}

export function updateMutatedMemberIntent(left, right, env) {
  if (left?.type !== 'MemberExpression' || left.object?.type !== 'Identifier') return;
  const objName = left.object.name;
  const key = propName(left.property, left.computed);
  env.consts.delete(objName);
  env.optMeta.delete(objName);
  if (!key) return;
  const prev = env.profiles.get(objName);
  const nextKeys = (prev?.kind === 'object' || prev?.kind === 'empty_object') ? { ...(prev.keys || {}) } : {};
  nextKeys[key] = extractValueProfile(right, env);
  env.profiles.set(objName, { kind: 'object', keys: nextKeys });
}

export function collectScopeIntent(stmts, scopeConsts) {
  const env = { consts: scopeConsts, profiles: new Map(), pathPatterns: new Map(), optMeta: new Map() };
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) bindIntentMeta(decl.id, decl.init, env, env);
  }
  return { profiles: env.profiles, pathPatterns: env.pathPatterns, optMeta: env.optMeta };
}
