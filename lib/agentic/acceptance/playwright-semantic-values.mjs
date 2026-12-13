export const UNKNOWN = Symbol('unknown');
export const ANY_PRESENT = Symbol('any_present');

const MAX_REPEAT_LENGTH = 10_000;
const ESCAPE_SPECIALS = new Set(['.', '-', '/', '(', ')', '$', '+', '[', ']', '?', '*', '\\', '^', '{', '}', '|']);

export function propName(prop, computed = false) {
  if (!prop) return null;
  if (!computed && prop.type === 'Identifier') return prop.name;
  if (prop.type === 'Literal' && (typeof prop.value === 'string' || typeof prop.value === 'number')) {
    return String(prop.value);
  }
  return null;
}

export function normalizeText(value) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ');
}

export function normalizeUrlExpectation(value) {
  if (value instanceof RegExp) return value;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/';
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function isVacuousRegex(re) {
  const src = re.source.replace(/^\^|\$$/gu, '');
  return src === '' || /^(?:\.|\[\\s\\S\]|\\s|\\S|\(\?:[^)]*\))\*$/u.test(src);
}

export function isWeakWildcardRegex(re) {
  const src = re.source.replace(/^\^|\$$/gu, '');
  return /^(?:\.|\[\\s\\S\]|\\S)\+$/u.test(src);
}

export function isNonEmptyPattern(val) {
  if (typeof val === 'string') return val.trim().length > 0;
  return val instanceof RegExp && !isVacuousRegex(val) && !isWeakWildcardRegex(val);
}

export function formatKey(val) {
  if (val === UNKNOWN) return '*';
  if (val === ANY_PRESENT) return '<present>';
  if (val instanceof RegExp) return `/${val.source}/${val.flags}`;
  if (Array.isArray(val) || (val && typeof val === 'object')) {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val ?? '');
}

export function deepEqualValues(a, b) {
  if (Object.is(a, b)) return true;
  if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags;
  if (typeof a !== typeof b || !a || !b || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqualValues(v, b[i]));
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqualValues(a[k], b[k]));
}

export function isObjectSubset(subset, superset) {
  if (!subset || !superset || typeof subset !== 'object' || typeof superset !== 'object') return false;
  if (Array.isArray(subset) || Array.isArray(superset)) return deepEqualValues(subset, superset);
  for (const [k, v] of Object.entries(subset)) {
    if (!Object.hasOwn(superset, k)) return false;
    const target = superset[k];
    if (v && typeof v === 'object' && !(v instanceof RegExp) && !Array.isArray(v)) {
      if (!isObjectSubset(v, target)) return false;
    } else if (!deepEqualValues(v, target)) {
      return false;
    }
  }
  return true;
}

function stripRegexAnchors(src) {
  let out = src;
  if (out.startsWith('^')) out = out.slice(1);
  if (out.endsWith('$') && !out.endsWith('\\$')) out = out.slice(0, -1);
  out = out.replace(/^(?:\\s\*|\\b)+/u, '').replace(/(?:\\s\*|\\b)+$/u, '');
  return out;
}

function consumeEscapedToken(src, index) {
  if (index + 1 >= src.length) return null;
  const next = src[index + 1];
  if (next === 's') {
    const quant = src[index + 2];
    if (quant === '+' || quant === '*') return { text: ' ', nextIndex: index + 3 };
    return { text: ' ', nextIndex: index + 2 };
  }
  if (next === 'b') return { text: '', nextIndex: index + 2 };
  if (ESCAPE_SPECIALS.has(next)) return { text: next, nextIndex: index + 2 };
  return null;
}

export function extractLiteralFromRegex(re) {
  if (!(re instanceof RegExp) || isVacuousRegex(re) || isWeakWildcardRegex(re)) return null;
  const src = stripRegexAnchors(re.source);
  let out = '';
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (ch === '\\') {
      const token = consumeEscapedToken(src, i);
      if (!token) return null;
      out += token.text;
      i = token.nextIndex;
      continue;
    }
    if ('|.*+?[](){}^$'.includes(ch)) return null;
    out += ch;
    i += 1;
  }
  return normalizeText(out);
}

function sameNormalizedString(a, b, ignoreCase = false) {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  return ignoreCase ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function regexSatisfiesPositive(prevPat, nextPat) {
  if (isVacuousRegex(nextPat) || isWeakWildcardRegex(nextPat)) return false;
  if (prevPat.source === nextPat.source && (prevPat.ignoreCase || !nextPat.ignoreCase)) return true;
  const nextLit = extractLiteralFromRegex(nextPat);
  return nextLit !== null && prevPat.test(nextLit);
}

export function patternSatisfiesPositive(prevPat, nextPat, ignoreCase = false) {
  if (typeof prevPat === 'string' && typeof nextPat === 'string') {
    return sameNormalizedString(prevPat, nextPat, ignoreCase);
  }
  if (typeof prevPat === 'string' && nextPat instanceof RegExp) {
    const lit = extractLiteralFromRegex(nextPat);
    return lit !== null && sameNormalizedString(prevPat, lit, ignoreCase || nextPat.ignoreCase);
  }
  if (prevPat instanceof RegExp && typeof nextPat === 'string') return prevPat.test(nextPat);
  if (prevPat instanceof RegExp && nextPat instanceof RegExp) return regexSatisfiesPositive(prevPat, nextPat);
  return false;
}

function regexSatisfiesNegative(prevPat, nextPat) {
  if (isVacuousRegex(nextPat)) return false;
  if (prevPat.source === nextPat.source && (!prevPat.ignoreCase || nextPat.ignoreCase)) return true;
  const prevLit = extractLiteralFromRegex(prevPat);
  return prevLit !== null && nextPat.test(prevLit);
}

export function patternSatisfiesNegative(prevPat, nextPat, ignoreCase = false) {
  if (typeof prevPat === 'string' && typeof nextPat === 'string') {
    return sameNormalizedString(prevPat, nextPat, ignoreCase);
  }
  if (typeof prevPat === 'string' && nextPat instanceof RegExp) {
    return !isVacuousRegex(nextPat) && nextPat.test(prevPat);
  }
  if (prevPat instanceof RegExp && typeof nextPat === 'string') {
    const prevLit = extractLiteralFromRegex(prevPat);
    return prevLit !== null && sameNormalizedString(prevLit, nextPat, ignoreCase || prevPat.ignoreCase);
  }
  if (prevPat instanceof RegExp && nextPat instanceof RegExp) return regexSatisfiesNegative(prevPat, nextPat);
  return false;
}

export function classPatternSatisfies(prevPat, nextPat, negated = false) {
  if (!negated && typeof prevPat === 'string' && typeof nextPat === 'string') {
    const prevTokens = normalizeText(prevPat).split(' ').filter(Boolean);
    const nextTokens = new Set(normalizeText(nextPat).split(' ').filter(Boolean));
    if (prevTokens.length > 0 && prevTokens.every(tok => nextTokens.has(tok))) return true;
  }
  return negated ? patternSatisfiesNegative(prevPat, nextPat) : patternSatisfiesPositive(prevPat, nextPat);
}

function evalUnaryConst(node, consts) {
  const arg = evalConst(node.argument, consts);
  if (arg === UNKNOWN) return UNKNOWN;
  if (node.operator === '!') return !arg;
  if (node.operator === '-') return -arg;
  if (node.operator === '+') return +arg;
  return UNKNOWN;
}

function evalBinaryConst(node, consts) {
  const left = evalConst(node.left, consts);
  const right = evalConst(node.right, consts);
  if (left === UNKNOWN || right === UNKNOWN) return UNKNOWN;
  const ops = {
    '+': () => left + right,
    '-': () => left - right,
    '*': () => left * right,
    '/': () => left / right,
    '%': () => left % right,
    '===': () => left === right,
    '!==': () => left !== right,
    '==': () => left == right,
    '!=': () => left != right,
    '<': () => left < right,
    '<=': () => left <= right,
    '>': () => left > right,
    '>=': () => left >= right,
  };
  return ops[node.operator] ? ops[node.operator]() : UNKNOWN;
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
  for (const el of node.elements || []) {
    if (!el) {
      items.push(undefined);
      continue;
    }
    if (el.type === 'SpreadElement') {
      const spread = evalConst(el.argument, consts);
      if (!Array.isArray(spread)) return UNKNOWN;
      items.push(...spread);
      continue;
    }
    const val = evalConst(el, consts);
    if (val === UNKNOWN) return UNKNOWN;
    items.push(val);
  }
  return items;
}

function evalObjectConst(node, consts) {
  const obj = {};
  for (const prop of node.properties || []) {
    if (prop.type === 'SpreadElement') {
      const spread = evalConst(prop.argument, consts);
      if (!spread || typeof spread !== 'object' || Array.isArray(spread) || spread instanceof RegExp) return UNKNOWN;
      Object.assign(obj, spread);
      continue;
    }
    if (prop.type !== 'Property') return UNKNOWN;
    const key = propName(prop.key, prop.computed);
    const val = evalConst(prop.value, consts);
    if (!key || val === UNKNOWN) return UNKNOWN;
    obj[key] = val;
  }
  return obj;
}

function evalMemberConst(node, consts) {
  const obj = evalConst(node.object, consts);
  if (obj === UNKNOWN || obj == null) return UNKNOWN;
  const key = node.computed ? evalConst(node.property, consts) : propName(node.property, false);
  if (key === UNKNOWN || key === null) return UNKNOWN;
  if (key === 'length' && (typeof obj === 'string' || Array.isArray(obj))) return obj.length;
  if (Array.isArray(obj)) return typeof key === 'number' && key >= 0 && key < obj.length ? obj[key] : UNKNOWN;
  return typeof obj === 'object' && Object.hasOwn(obj, String(key)) ? obj[String(key)] : UNKNOWN;
}

const PRIMITIVE_CASTS = { String, Number, Boolean };

function evalStringMethodConst(receiver, method, argNodes, consts) {
  if (method === 'trim') return receiver.trim();
  if (method === 'toLowerCase') return receiver.toLowerCase();
  if (method === 'toUpperCase') return receiver.toUpperCase();
  if (method !== 'repeat') return UNKNOWN;
  const count = evalConst(argNodes?.[0], consts);
  const validCount = typeof count === 'number' && Number.isInteger(count) && count >= 0;
  return validCount && receiver.length * count <= MAX_REPEAT_LENGTH ? receiver.repeat(count) : UNKNOWN;
}

function evalCallConst(node, consts) {
  if (node.callee?.type === 'Identifier' && Object.hasOwn(PRIMITIVE_CASTS, node.callee.name)) {
    const arg = evalConst(node.arguments?.[0], consts);
    return arg === UNKNOWN ? UNKNOWN : PRIMITIVE_CASTS[node.callee.name](arg);
  }
  if (node.callee?.type !== 'MemberExpression') return UNKNOWN;
  const receiver = evalConst(node.callee.object, consts);
  if (typeof receiver !== 'string') return UNKNOWN;
  const method = propName(node.callee.property, node.callee.computed);
  return evalStringMethodConst(receiver, method, node.arguments, consts);
}

function evalNewConst(node, consts) {
  if (node.callee?.type !== 'Identifier' || node.callee.name !== 'RegExp') return UNKNOWN;
  const pattern = evalConst(node.arguments?.[0], consts);
  const flags = node.arguments?.[1] ? evalConst(node.arguments[1], consts) : '';
  if (typeof pattern !== 'string' || typeof flags !== 'string') return UNKNOWN;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return UNKNOWN;
  }
}

export function evalConst(node, consts) {
  if (!node) return UNKNOWN;
  if (node.type === 'Literal') return node.regex ? new RegExp(node.regex.pattern, node.regex.flags) : node.value;
  if (node.type === 'Identifier') {
    return node.name === 'undefined' ? undefined : (consts.has(node.name) ? consts.get(node.name) : UNKNOWN);
  }
  if (node.type === 'TemplateLiteral') return evalTemplateConst(node, consts);
  if (node.type === 'UnaryExpression') return evalUnaryConst(node, consts);
  if (node.type === 'BinaryExpression') return evalBinaryConst(node, consts);
  if (node.type === 'ArrayExpression') return evalArrayConst(node, consts);
  if (node.type === 'ObjectExpression') return evalObjectConst(node, consts);
  if (node.type === 'MemberExpression') return evalMemberConst(node, consts);
  if (node.type === 'CallExpression') return evalCallConst(node, consts);
  if (node.type === 'NewExpression') return evalNewConst(node, consts);
  return UNKNOWN;
}

export function optionPropNode(objNode, key) {
  if (objNode?.type !== 'ObjectExpression') return null;
  for (const prop of objNode.properties || []) {
    if (prop.type === 'Property' && propName(prop.key, prop.computed) === key) return prop.value;
  }
  return null;
}

export function optionPropValue(objNode, key, consts) {
  const node = optionPropNode(objNode, key);
  return node ? evalConst(node, consts) : UNKNOWN;
}

export function extractSelectorTextPredicate(selector) {
  if (typeof selector !== 'string') return null;
  const quoted = selector.match(/(?::has-text|:text(?:-is)?)\(\s*(["'])((?:\\.|(?!\1).)+)\1\s*\)/iu);
  if (quoted?.[2]?.trim()) return quoted[2].replace(/\\(.)/gu, '$1');
  const engine = selector.match(/(?:^|>>\s*)text\s*=\s*(?:"([^"]+)"|'([^']+)'|([^>\n]+))/iu);
  const raw = engine?.[1] ?? engine?.[2] ?? engine?.[3];
  if (raw && raw.trim()) return raw.trim();
  return null;
}
