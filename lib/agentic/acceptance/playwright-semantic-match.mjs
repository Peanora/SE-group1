import {
  ANY_PRESENT,
  UNKNOWN,
  classPatternSatisfies,
  deepEqualValues,
  evalConst,
  formatKey,
  isNonEmptyPattern,
  isObjectSubset,
  normalizeText,
  normalizeUrlExpectation,
  optionPropValue,
  patternSatisfiesNegative,
  patternSatisfiesPositive,
  propName,
} from './playwright-semantic-values.mjs';

const FLIP_CMP = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '>': '<=', '>=': '<', '<': '>=', '<=': '>' };
const REVERSE_CMP = { '===': '===', '!==': '!==', '==': '==', '!=': '!=', '>': '<', '>=': '<=', '<': '>', '<=': '>=' };
const MATCHER_CMP = {
  toBeGreaterThan: '>',
  toBeGreaterThanOrEqual: '>=',
  toBeLessThan: '<',
  toBeLessThanOrEqual: '<=',
};
const SIMPLE_SOURCE_METHODS = new Map([
  ['count', 'count'],
  ['textContent', 'text'],
  ['innerText', 'text'],
  ['allTextContents', 'text_list'],
  ['allInnerTexts', 'text_list'],
  ['inputValue', 'input_value'],
  ['url', 'url'],
  ['title', 'title'],
]);
const PASSTHROUGH_VALUE_METHODS = new Set(['trim', 'toLowerCase', 'toUpperCase', 'map', 'filter']);
const BOOLEAN_STATE_METHODS = new Map([
  ['isChecked', ['checked', false]],
  ['isDisabled', ['enabled', true]],
  ['isEnabled', ['enabled', false]],
  ['isVisible', ['visible', false]],
  ['isHidden', ['visible', true]],
  ['isEditable', ['editable', false]],
]);
const BOOLEAN_MATCHER_STATES = new Map([
  ['toBeEnabled', ['enabled', true]],
  ['toBeDisabled', ['enabled', false]],
  ['toBeChecked', ['checked', true]],
  ['toBeEditable', ['editable', true]],
  ['toBeFocused', ['focused', true]],
  ['toBeEmpty', ['empty', true]],
]);
const SUBMIT_KEYS = new Set(['Enter', 'NumpadEnter']);
const DIRECT_PATTERN_MATCHERS = new Set(['toHaveId', 'toHaveRole', 'toHaveAccessibleName', 'toHaveAccessibleDescription']);
const VISIBILITY_MATCHER_SET = new Set(['toBeVisible', 'toBeAttached', 'toBeInViewport', 'toBeHidden']);

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (cur.type === 'AwaitExpression') cur = cur.argument;
    else if (cur.type === 'ChainExpression') cur = cur.expression;
    else break;
  }
  return cur;
}

function unwrapPollTarget(node) {
  const cur = unwrapExpr(node);
  if (!cur || (cur.type !== 'ArrowFunctionExpression' && cur.type !== 'FunctionExpression')) return cur;
  if (cur.body?.type !== 'BlockStatement') return unwrapExpr(cur.body);
  const stmts = cur.body.body || [];
  return stmts.length === 1 && stmts[0].type === 'ReturnStatement' ? unwrapExpr(stmts[0].argument) : cur;
}

function singleReturnExpr(body) {
  if (body?.type !== 'BlockStatement') return unwrapExpr(body);
  const stmts = body.body || [];
  return stmts.length === 1 && stmts[0].type === 'ReturnStatement' ? unwrapExpr(stmts[0].argument) : null;
}

function parseCallbackBinary(expr, paramName, consts) {
  if (!['===', '!==', '==', '!='].includes(expr.operator)) return null;
  const isLeft = expr.left?.type === 'Identifier' && expr.left.name === paramName;
  const isRight = expr.right?.type === 'Identifier' && expr.right.name === paramName;
  const valNode = isLeft ? expr.right : (isRight ? expr.left : null);
  const val = valNode ? evalConst(valNode, consts) : UNKNOWN;
  return val === UNKNOWN ? null : { negated: expr.operator === '!==' || expr.operator === '!=', value: val };
}

function parseCallbackIncludes(expr, paramName, consts) {
  if (expr.callee?.type !== 'MemberExpression') return null;
  if (expr.callee.object?.type !== 'Identifier' || expr.callee.object.name !== paramName) return null;
  if (propName(expr.callee.property, expr.callee.computed) !== 'includes') return null;
  const val = evalConst(expr.arguments?.[0], consts);
  return val === UNKNOWN ? null : { negated: false, value: val };
}

function parseCallbackExpr(expr, paramName, consts) {
  if (!expr) return null;
  if (expr.type === 'BinaryExpression') return parseCallbackBinary(expr, paramName, consts);
  if (expr.type === 'CallExpression') return parseCallbackIncludes(expr, paramName, consts);
  return null;
}

function parseCallbackPredicate(cbNode, consts) {
  if (!cbNode || (cbNode.type !== 'ArrowFunctionExpression' && cbNode.type !== 'FunctionExpression')) return null;
  const param = cbNode.params?.[0];
  if (param?.type !== 'Identifier') return null;
  const expr = singleReturnExpr(cbNode.body);
  if (!expr) return null;
  if (expr.type === 'UnaryExpression' && expr.operator === '!') {
    const inner = parseCallbackExpr(expr.argument, param.name, consts);
    return inner ? { negated: !inner.negated, value: inner.value } : null;
  }
  return parseCallbackExpr(expr, param.name, consts);
}

function describeCollectionMethod(method, node, env, describeLocator) {
  const objNode = node.callee.object;
  if (method === 'includes') {
    const needle = evalConst(node.arguments?.[0], env.consts);
    return needle === UNKNOWN
      ? { kind: 'unknown' }
      : { kind: 'includes', subject: describeValueSource(objNode, env, describeLocator), needle, inverted: false };
  }
  const pred = parseCallbackPredicate(node.arguments?.[0], env.consts);
  if (!pred) return { kind: 'unknown' };
  const valid = (method === 'some' && !pred.negated) || (method === 'every' && pred.negated);
  if (!valid) return { kind: 'unknown' };
  return { kind: 'includes', subject: describeValueSource(objNode, env, describeLocator), needle: pred.value, inverted: pred.negated };
}

function describeCallValueSource(node, env, describeLocator) {
  if (node.callee?.type !== 'MemberExpression') return { kind: 'unknown' };
  const method = propName(node.callee.property, node.callee.computed);
  const objNode = node.callee.object;
  if (SIMPLE_SOURCE_METHODS.has(method)) return { kind: SIMPLE_SOURCE_METHODS.get(method) };
  if (method === 'getAttribute') {
    const attr = evalConst(node.arguments?.[0], env.consts);
    return typeof attr === 'string' ? { kind: 'attribute', name: attr.toLowerCase() } : { kind: 'unknown' };
  }
  if (BOOLEAN_STATE_METHODS.has(method)) {
    const [state, invert] = BOOLEAN_STATE_METHODS.get(method);
    return { kind: 'state', state, invert, locator: describeLocator(objNode, env) };
  }
  if (PASSTHROUGH_VALUE_METHODS.has(method)) return describeValueSource(objNode, env, describeLocator);
  if (method === 'includes' || method === 'some' || method === 'every') {
    return describeCollectionMethod(method, node, env, describeLocator);
  }
  return { kind: 'unknown' };
}

function describeComparisonSource(node, env, describeLocator) {
  if (!Object.hasOwn(FLIP_CMP, node.operator)) return { kind: 'unknown' };
  const rightVal = evalConst(node.right, env.consts);
  if (rightVal !== UNKNOWN) {
    return { kind: 'comparison', op: node.operator, subject: describeValueSource(node.left, env, describeLocator), value: rightVal };
  }
  const leftVal = evalConst(node.left, env.consts);
  if (leftVal !== UNKNOWN) {
    return { kind: 'comparison', op: REVERSE_CMP[node.operator], subject: describeValueSource(node.right, env, describeLocator), value: leftVal };
  }
  return { kind: 'unknown' };
}

export function describeValueSource(node, env, describeLocator) {
  const cur = unwrapPollTarget(node);
  if (!cur) return { kind: 'unknown' };
  if (cur.type === 'Identifier') return env.values?.get(cur.name) ?? { kind: 'unknown' };
  if (cur.type === 'UnaryExpression' && cur.operator === '!') {
    const inner = describeValueSource(cur.argument, env, describeLocator);
    if (inner.kind === 'includes') return { ...inner, inverted: !inner.inverted };
    if (inner.kind === 'state') return { ...inner, invert: !inner.invert };
    if (inner.kind === 'comparison') return { ...inner, op: FLIP_CMP[inner.op] };
    return { kind: 'unknown' };
  }
  if (cur.type === 'BinaryExpression') return describeComparisonSource(cur, env, describeLocator);
  if (cur.type === 'MemberExpression' && propName(cur.property, cur.computed) === 'length') return { kind: 'count' };
  if (cur.type === 'CallExpression') return describeCallValueSource(cur, env, describeLocator);
  return { kind: 'unknown' };
}

function unwrapAsymmetricMatcher(argNode, consts) {
  if (argNode?.type !== 'CallExpression' || argNode.callee?.type !== 'MemberExpression') return null;
  if (argNode.callee.object?.name !== 'expect') return null;
  const name = propName(argNode.callee.property, argNode.callee.computed);
  const val = evalConst(argNode.arguments?.[0], consts);
  if (val === UNKNOWN) return null;
  const supported = ['arrayContaining', 'stringContaining', 'stringMatching', 'objectContaining'];
  return supported.includes(name) ? { name, value: val } : null;
}

function isDistinctSequence(items) {
  if (!Array.isArray(items) || items.length < 2) return false;
  const first = formatKey(items[0]);
  return items.some(item => formatKey(item) !== first);
}

function stamp(record, phase) {
  return { ...record, afterAction: phase.afterAction, afterReload: phase.afterReload, order: phase.order };
}

function emitTextArrayExpectations(arr, { matcher, negated, ignoreCase }, phase) {
  const out = [];
  if (negated) {
    if (arr.length === 1 && isNonEmptyPattern(arr[0])) {
      const matchMode = matcher === 'toContainText' ? 'absent' : 'exact';
      out.push(stamp({ kind: 'text', polarity: 'neg', value: arr[0], matchMode, ignoreCase }, phase));
    } else if (arr.length >= 2) {
      out.push(stamp({ kind: 'text_array_neg', values: arr, exact: matcher === 'toHaveText', ignoreCase }, phase));
    }
    return out;
  }
  if (matcher === 'toHaveText') out.push(stamp({ kind: 'count', op: '===', value: arr.length }, phase));
  const matchMode = matcher === 'toHaveText' ? 'exact' : 'contains';
  for (const item of arr) {
    if (isNonEmptyPattern(item)) out.push(stamp({ kind: 'text', polarity: 'pos', value: item, matchMode, ignoreCase }, phase));
  }
  if (matcher === 'toHaveText' && isDistinctSequence(arr)) out.push(stamp({ kind: 'sequence', values: arr, ignoreCase }, phase));
  return out;
}

function emitTextExpectations(arg, opts, phase) {
  if (arg === '') {
    return opts.matcher === 'toHaveText' ? [stamp({ kind: 'state', state: 'empty', value: !opts.negated }, phase)] : [];
  }
  if (typeof arg === 'string' || arg instanceof RegExp) {
    if (!isNonEmptyPattern(arg)) return [];
    const matchMode = opts.negated
      ? (opts.matcher === 'toContainText' ? 'absent' : 'exact')
      : (opts.matcher === 'toHaveText' ? 'exact' : 'contains');
    return [stamp({ kind: 'text', polarity: opts.negated ? 'neg' : 'pos', value: arg, matchMode, ignoreCase: opts.ignoreCase }, phase)];
  }
  return Array.isArray(arg) ? emitTextArrayExpectations(arg, opts, phase) : [];
}

function emitVisibilityExpectations(matcher, negated, locator, phase) {
  const isVisible = (matcher !== 'toBeHidden') !== negated;
  const preds = locator.textPredicates || [];
  if (preds.length > 0) {
    return preds.map(pred => stamp({
      kind: 'text',
      polarity: isVisible ? 'pos' : 'neg',
      value: pred,
      matchMode: isVisible ? 'contains' : 'absent',
      ignoreCase: false,
    }, phase));
  }
  return isVisible ? [] : [stamp({ kind: 'state', state: 'visible', value: false }, phase)];
}

function emitValueAttributeBridge(val, negated, phase) {
  if (val === '') return [stamp({ kind: 'state', state: 'empty', value: !negated }, phase)];
  return isNonEmptyPattern(val) ? [stamp({ kind: 'value', polarity: negated ? 'neg' : 'pos', value: val }, phase)] : null;
}

function emitSemanticBridgeAttribute(attr, hasValueArg, val, negated, phase) {
  if (attr === 'disabled' && (!hasValueArg || val === '' || val === 'disabled')) {
    return [stamp({ kind: 'state', state: 'enabled', value: negated }, phase)];
  }
  if (attr === 'aria-disabled' && (val === 'true' || val === 'false')) {
    return [stamp({ kind: 'state', state: 'enabled', value: (val === 'false') !== negated }, phase)];
  }
  if (attr === 'aria-checked' && (val === 'true' || val === 'false')) {
    return [stamp({ kind: 'state', state: 'checked', value: (val === 'true') !== negated }, phase)];
  }
  return attr === 'value' && hasValueArg && val !== UNKNOWN ? emitValueAttributeBridge(val, negated, phase) : null;
}

function emitAttributeExpectations(info, consts, phase) {
  const name = evalConst(info.matcherArgs[0], consts);
  if (typeof name !== 'string') return [];
  const attr = name.toLowerCase();
  const hasValueArg = info.matcherArgs.length >= 2;
  const val = hasValueArg ? evalConst(info.matcherArgs[1], consts) : ANY_PRESENT;
  const bridged = emitSemanticBridgeAttribute(attr, hasValueArg, val, info.negated, phase);
  if (bridged) return bridged;
  if (val === UNKNOWN) return [];
  if (val === ANY_PRESENT || typeof val === 'string' || isNonEmptyPattern(val)) {
    return [stamp({ kind: 'attribute', polarity: info.negated ? 'neg' : 'pos', name: attr, value: val }, phase)];
  }
  return [];
}

function resolveBooleanExpectation(matcher, negated, firstVal) {
  if (matcher === 'toBeTruthy') return !negated;
  if (matcher === 'toBeFalsy') return negated;
  if (['toBe', 'toEqual', 'toStrictEqual'].includes(matcher) && typeof firstVal === 'boolean') {
    return firstVal !== negated;
  }
  return null;
}

function emitIncludesExpectation(source, effBool, phase) {
  const polarity = (effBool !== source.inverted) ? 'pos' : 'neg';
  const needle = source.needle;
  if (typeof needle === 'string' && needle.trim().length > 0) {
    if (source.subject?.kind === 'url') {
      return [stamp({ kind: 'url', polarity, value: normalizeUrlExpectation(needle) }, phase)];
    }
    if (source.subject?.kind === 'title') return [stamp({ kind: 'title', polarity, value: needle }, phase)];
    const matchMode = polarity === 'neg' ? 'absent' : 'contains';
    return [stamp({ kind: 'text', polarity, value: needle, matchMode, ignoreCase: false }, phase)];
  }
  return [stamp({ kind: 'member', polarity, value: needle }, phase)];
}

function emitComparisonExpectation(source, effBool, phase) {
  const rawOp = effBool ? source.op : FLIP_CMP[source.op];
  const op = rawOp === '==' ? '===' : (rawOp === '!=' ? '!==' : rawOp);
  const val = source.value;
  if (source.subject?.kind === 'count' && typeof val === 'number') {
    return [stamp({ kind: 'count', op, value: val }, phase)];
  }
  if (typeof val === 'number' && ['>', '>=', '<', '<='].includes(op)) {
    return [stamp({ kind: 'number_cmp', op, value: val }, phase)];
  }
  return (op === '===' || op === '!==') ? emitTypedEquality(source.subject, val, op === '!==', phase) : [];
}

function emitTypedStringEquality(kind, source, val, negated, phase) {
  const polarity = negated ? 'neg' : 'pos';
  if (kind === 'text') return emitTextExpectations(val, { matcher: 'toHaveText', negated, ignoreCase: false }, phase);
  if (kind === 'input_value') {
    return val === ''
      ? [stamp({ kind: 'state', state: 'empty', value: !negated }, phase)]
      : [stamp({ kind: 'value', polarity, value: val }, phase)];
  }
  if (kind === 'url' && val.trim()) return [stamp({ kind: 'url', polarity, value: normalizeUrlExpectation(val) }, phase)];
  if (kind === 'title' && val.trim()) return [stamp({ kind: 'title', polarity, value: val }, phase)];
  if (kind === 'attribute') return [stamp({ kind: 'attribute', polarity, name: source.name, value: val }, phase)];
  return null;
}

function emitTypedEquality(source, val, negated, phase) {
  if (source?.kind === 'count' && typeof val === 'number') {
    return [stamp({ kind: 'count', op: negated ? '!==' : '===', value: val }, phase)];
  }
  if (typeof val === 'string') {
    const typed = emitTypedStringEquality(source?.kind, source, val, negated, phase);
    if (typed) return typed;
  }
  if (!negated && Array.isArray(val) && val.every(item => typeof item === 'string')) {
    return emitTextExpectations(val, { matcher: 'toHaveText', negated: false, ignoreCase: false }, phase);
  }
  return [stamp({ kind: 'scalar', polarity: negated ? 'neg' : 'pos', value: val }, phase)];
}

function emitAsymmetricExpectation(asym, negated, phase) {
  const polarity = negated ? 'neg' : 'pos';
  const matchMode = negated ? 'absent' : 'contains';
  if (asym.name === 'arrayContaining' && Array.isArray(asym.value)) {
    return asym.value.map(item => (typeof item === 'string' && item.trim()
      ? stamp({ kind: 'text', polarity, value: item, matchMode, ignoreCase: false }, phase)
      : stamp({ kind: 'member', polarity, value: item }, phase)));
  }
  if ((asym.name === 'stringContaining' || asym.name === 'stringMatching') && isNonEmptyPattern(asym.value)) {
    return [stamp({ kind: 'text', polarity, value: asym.value, matchMode, ignoreCase: false }, phase)];
  }
  if (asym.name === 'objectContaining' && asym.value && typeof asym.value === 'object') {
    return [stamp({ kind: 'object_subset', polarity, value: asym.value }, phase)];
  }
  return [];
}

function emitBoolSourceExpectation(valueSource, boolEff, phase) {
  if (valueSource.kind === 'includes') return emitIncludesExpectation(valueSource, boolEff, phase);
  if (valueSource.kind === 'comparison') return emitComparisonExpectation(valueSource, boolEff, phase);
  if (valueSource.kind !== 'state') return null;
  const stateVal = boolEff !== valueSource.invert;
  if (valueSource.state === 'visible' && valueSource.locator?.textPredicates?.length) {
    return emitVisibilityExpectations(stateVal ? 'toBeVisible' : 'toBeHidden', false, valueSource.locator, phase);
  }
  return (valueSource.state !== 'visible' || !stateVal)
    ? [stamp({ kind: 'state', state: valueSource.state, value: stateVal }, phase)]
    : [];
}

function emitMatchExpectation(valueSource, firstVal, negated, phase) {
  const polarity = negated ? 'neg' : 'pos';
  if (valueSource.kind === 'url') return [stamp({ kind: 'url', polarity, value: firstVal }, phase)];
  if (valueSource.kind === 'title') return [stamp({ kind: 'title', polarity, value: firstVal }, phase)];
  const matchMode = negated ? 'absent' : 'contains';
  return [stamp({ kind: 'text', polarity, value: firstVal, matchMode, ignoreCase: false }, phase)];
}

function emitNumericMatcher(info, valueSource, firstVal, consts, phase) {
  const { matcher, negated, matcherArgs } = info;
  if (typeof firstVal !== 'number') return [];
  if (MATCHER_CMP[matcher]) {
    const op = negated ? FLIP_CMP[MATCHER_CMP[matcher]] : MATCHER_CMP[matcher];
    return [stamp({ kind: valueSource.kind === 'count' ? 'count' : 'number_cmp', op, value: firstVal }, phase)];
  }
  if (matcher === 'toBeCloseTo') {
    const digits = evalConst(matcherArgs[1], consts);
    return [stamp({ kind: 'close_to', polarity: negated ? 'neg' : 'pos', value: firstVal, digits: typeof digits === 'number' ? digits : 2 }, phase)];
  }
  return [];
}

function emitObjectOrNumericMatcher(info, valueSource, firstVal, consts, phase) {
  const { matcher, negated, matcherArgs } = info;
  if (matcher === 'toMatchObject' && firstVal && typeof firstVal === 'object' && !Array.isArray(firstVal)) {
    return [stamp({ kind: 'object_subset', polarity: negated ? 'neg' : 'pos', value: firstVal }, phase)];
  }
  if (matcher === 'toHaveProperty' && typeof firstVal === 'string') {
    const propVal = matcherArgs.length >= 2 ? evalConst(matcherArgs[1], consts) : ANY_PRESENT;
    return propVal === UNKNOWN ? [] : [stamp({ kind: 'object_subset', polarity: negated ? 'neg' : 'pos', value: { [firstVal]: propVal } }, phase)];
  }
  return emitNumericMatcher(info, valueSource, firstVal, consts, phase);
}

function emitValueMatcherExpectations(info, valueSource, env, phase) {
  const { matcher, negated, matcherArgs } = info;
  const asym = unwrapAsymmetricMatcher(matcherArgs[0], env.consts);
  if (asym && ['toEqual', 'toStrictEqual', 'toMatchObject'].includes(matcher)) {
    return emitAsymmetricExpectation(asym, negated, phase);
  }
  const firstVal = evalConst(matcherArgs[0], env.consts);
  const boolEff = resolveBooleanExpectation(matcher, negated, firstVal);
  if (boolEff !== null) {
    const boolOut = emitBoolSourceExpectation(valueSource, boolEff, phase);
    if (boolOut) return boolOut;
  }
  if (['toBe', 'toEqual', 'toStrictEqual'].includes(matcher) && firstVal !== UNKNOWN) {
    return emitTypedEquality(valueSource, firstVal, negated, phase);
  }
  if ((matcher === 'toContain' || matcher === 'toContainEqual') && firstVal !== UNKNOWN) {
    return emitIncludesExpectation({ subject: valueSource, needle: firstVal, inverted: false }, !negated, phase);
  }
  if (matcher === 'toMatch' && isNonEmptyPattern(firstVal)) return emitMatchExpectation(valueSource, firstVal, negated, phase);
  return emitObjectOrNumericMatcher(info, valueSource, firstVal, env.consts, phase);
}

function emitCountMatcherExpectations(info, locator, firstVal, phase) {
  if (typeof firstVal !== 'number') return [];
  const preds = locator.textPredicates || [];
  if (info.matcher === 'toHaveCount' && !info.negated && firstVal === 0 && preds.length > 0) {
    return preds.map(pred => stamp({ kind: 'text', polarity: 'neg', value: pred, matchMode: 'absent', ignoreCase: false }, phase));
  }
  const out = [stamp({ kind: 'count', op: info.negated ? '!==' : '===', value: firstVal }, phase)];
  if (info.matcher === 'toHaveCount' && !info.negated && firstVal >= 1 && preds.length > 0) {
    for (const pred of preds) {
      out.push(stamp({ kind: 'text', polarity: 'pos', value: pred, matchMode: 'contains', ignoreCase: false }, phase));
    }
  }
  return out;
}

function emitFormValueExpectations(info, firstVal, phase) {
  if (info.matcher === 'toHaveValue') {
    if (firstVal === '') return [stamp({ kind: 'state', state: 'empty', value: !info.negated }, phase)];
    return isNonEmptyPattern(firstVal) ? [stamp({ kind: 'value', polarity: info.negated ? 'neg' : 'pos', value: firstVal }, phase)] : [];
  }
  if (!Array.isArray(firstVal)) return [];
  if (info.negated) return [stamp({ kind: 'scalar', polarity: 'neg', value: firstVal }, phase)];
  const out = [stamp({ kind: 'count', op: '===', value: firstVal.length }, phase)];
  for (const item of firstVal) {
    if (isNonEmptyPattern(item)) out.push(stamp({ kind: 'value', polarity: 'pos', value: item }, phase));
  }
  if (isDistinctSequence(firstVal)) out.push(stamp({ kind: 'sequence', values: firstVal, ignoreCase: false, valueDomain: true }, phase));
  return out;
}

function emitCssOrJsProp(info, firstVal, consts, phase) {
  const secondVal = evalConst(info.matcherArgs[1], consts);
  if (info.matcher === 'toHaveCSS' && firstVal === 'display' && secondVal === 'none') {
    return [stamp({ kind: 'state', state: 'visible', value: info.negated }, phase)];
  }
  if (typeof firstVal !== 'string' || secondVal === UNKNOWN) return [];
  const kind = info.matcher === 'toHaveCSS' ? 'css' : 'js_prop';
  return [stamp({ kind, polarity: info.negated ? 'neg' : 'pos', name: firstVal, value: secondVal }, phase)];
}

function emitDomPropMatcherExpectations(info, firstVal, env, phase) {
  const { matcher, negated } = info;
  const polarity = negated ? 'neg' : 'pos';
  if (matcher === 'toHaveURL') return isNonEmptyPattern(firstVal) ? [stamp({ kind: 'url', polarity, value: normalizeUrlExpectation(firstVal) }, phase)] : [];
  if (matcher === 'toHaveTitle') return isNonEmptyPattern(firstVal) ? [stamp({ kind: 'title', polarity, value: firstVal }, phase)] : [];
  if (matcher === 'toHaveAttribute') return emitAttributeExpectations(info, env.consts, phase);
  if (matcher === 'toHaveClass') {
    const items = Array.isArray(firstVal) ? firstVal : [firstVal];
    return items.filter(isNonEmptyPattern).map(v => stamp({ kind: 'class', polarity, value: v }, phase));
  }
  if (matcher === 'toHaveCSS' || matcher === 'toHaveJSProperty') return emitCssOrJsProp(info, firstVal, env.consts, phase);
  if (DIRECT_PATTERN_MATCHERS.has(matcher)) return isNonEmptyPattern(firstVal) ? [stamp({ kind: matcher, polarity, value: firstVal }, phase)] : [];
  return null;
}

export function extractExpectationRecords(info, locator, valueSource, env, phase) {
  const { matcher, negated, matcherArgs } = info;
  const firstVal = evalConst(matcherArgs[0], env.consts);
  if (matcher === 'toHaveCount' || matcher === 'toHaveLength') return emitCountMatcherExpectations(info, locator, firstVal, phase);
  if (matcher === 'toHaveText' || matcher === 'toContainText') {
    const ignoreCase = optionPropValue(matcherArgs[1], 'ignoreCase', env.consts) === true;
    return emitTextExpectations(firstVal, { matcher, negated, ignoreCase }, phase);
  }
  if (VISIBILITY_MATCHER_SET.has(matcher)) return emitVisibilityExpectations(matcher, negated, locator, phase);
  if (BOOLEAN_MATCHER_STATES.has(matcher)) {
    const [state, def] = BOOLEAN_MATCHER_STATES.get(matcher);
    const opt = optionPropValue(matcherArgs[0], state, env.consts);
    return [stamp({ kind: 'state', state, value: (typeof opt === 'boolean' ? opt : def) !== negated }, phase)];
  }
  if (matcher === 'toHaveValue' || matcher === 'toHaveValues') return emitFormValueExpectations(info, firstVal, phase);
  const domProp = emitDomPropMatcherExpectations(info, firstVal, env, phase);
  if (domProp !== null) return domProp;
  return emitValueMatcherExpectations(info, valueSource, env, phase);
}

function extractSelectValues(raw) {
  if (typeof raw === 'string' || typeof raw === 'number') return [String(raw)];
  if (Array.isArray(raw)) return raw.flatMap(extractSelectValues);
  if (!raw || typeof raw !== 'object') return [];
  if (typeof raw.value === 'string') return [raw.value];
  if (typeof raw.label === 'string') return [raw.label];
  return typeof raw.index === 'number' ? [`index:${raw.index}`] : [];
}

function isPageOrFrameReceiver(calleeObj) {
  const cur = unwrapExpr(calleeObj);
  return cur?.type === 'Identifier' && (cur.name === 'page' || cur.name === 'frame');
}

function extractTextInput(args, method, pageShifted, consts, afterReload) {
  const valNode = pageShifted && (method === 'fill' || method === 'type') ? args[1] : args[0];
  const val = evalConst(valNode, consts);
  if (typeof val !== 'string') return [];
  return val.trim() === '' ? [{ kind: 'input_empty', afterReload }] : [{ kind: 'input_text', value: val, afterReload }];
}

const TEXT_INPUT_METHODS = new Set(['fill', 'type', 'pressSequentially', 'insertText']);

function extractPressOrGotoInput(method, args, pageShifted, consts, afterReload) {
  if (method === 'press') {
    const key = evalConst(pageShifted ? args[1] : args[0], consts);
    return typeof key === 'string' && key.trim() ? [{ kind: 'press', key: key.trim(), afterReload }] : [];
  }
  const url = evalConst(args[0], consts);
  const norm = typeof url === 'string' ? normalizeUrlExpectation(url) : '';
  return norm && norm !== '/' ? [{ kind: 'goto', path: norm, afterReload }] : [];
}

export function extractActionInputs(node, method, env, afterReload) {
  const args = node.arguments || [];
  const pageShifted = isPageOrFrameReceiver(node.callee?.object) && args.length >= 2;
  if (TEXT_INPUT_METHODS.has(method)) return extractTextInput(args, method, pageShifted, env.consts, afterReload);
  if (method === 'selectOption') {
    const raw = evalConst(pageShifted ? args[1] : args[0], env.consts);
    return raw === UNKNOWN ? [] : extractSelectValues(raw).map(value => ({ kind: 'select_option', value, afterReload }));
  }
  if (method === 'press' || method === 'goto') return extractPressOrGotoInput(method, args, pageShifted, env.consts, afterReload);
  return [];
}

const CMP_RULES = {
  '===': (p, nOp, n) => nOp === '===' && n === p,
  '!==': (p, nOp, n) => (nOp === '!==' && n === p) || (nOp === '===' && n !== p)
    || (nOp === '>' && n >= p) || (nOp === '>=' && n > p) || (nOp === '<' && n <= p) || (nOp === '<=' && n < p),
  '>': (p, nOp, n) => (nOp === '>' && n >= p) || ((nOp === '>=' || nOp === '===') && n > p),
  '>=': (p, nOp, n) => (nOp === '>=' || nOp === '>' || nOp === '===') && n >= p,
  '<': (p, nOp, n) => (nOp === '<' && n <= p) || ((nOp === '<=' || nOp === '===') && n < p),
  '<=': (p, nOp, n) => (nOp === '<=' || nOp === '<' || nOp === '===') && n <= p,
};

function cmpSatisfies(prevOp, prevVal, nextOp, nextVal) {
  const fn = CMP_RULES[prevOp];
  return fn ? fn(prevVal, nextOp, nextVal) : false;
}

function isEmptyScalar(next) {
  return next.kind === 'scalar' && next.polarity === 'pos'
    && (next.value === '' || (Array.isArray(next.value) && next.value.length === 0));
}

function isPositiveCountCheck(prev) {
  return (prev.op === '>' && prev.value === 0)
    || (prev.op === '>=' && prev.value === 1)
    || (prev.op === '!==' && prev.value === 0);
}

function countSatisfies(prev, next) {
  if (next.kind === 'count') return cmpSatisfies(prev.op, prev.value, next.op, next.value);
  if (next.kind === 'scalar' && next.polarity === 'pos' && typeof next.value === 'number') {
    return cmpSatisfies(prev.op, prev.value, '===', next.value);
  }
  if (prev.op === '===' && prev.value === 0) {
    return (next.kind === 'state' && next.state === 'empty' && next.value === true) || isEmptyScalar(next);
  }
  if (isPositiveCountCheck(prev)) return next.kind === 'state' && next.state === 'empty' && next.value === false;
  return false;
}

function textSatisfies(prev, next) {
  if (next.kind === 'text') {
    if (next.polarity !== prev.polarity) return false;
    if (prev.polarity === 'pos') return patternSatisfiesPositive(prev.value, next.value, prev.ignoreCase || next.ignoreCase);
    if (prev.matchMode === 'absent' && next.matchMode === 'exact') return false;
    return patternSatisfiesNegative(prev.value, next.value, prev.ignoreCase || next.ignoreCase);
  }
  if (next.kind === 'scalar' && next.polarity === prev.polarity && typeof next.value === 'string') {
    if (prev.polarity === 'neg' && prev.matchMode === 'absent') return false;
    return prev.polarity === 'pos'
      ? patternSatisfiesPositive(prev.value, next.value, prev.ignoreCase)
      : patternSatisfiesNegative(prev.value, next.value, prev.ignoreCase);
  }
  return false;
}

function emptyStateSatisfies(expectedEmpty, next) {
  if (expectedEmpty) return (next.kind === 'count' && next.op === '===' && next.value === 0) || isEmptyScalar(next);
  return (next.kind === 'count' && cmpSatisfies('>', 0, next.op, next.value))
    || ((next.kind === 'text' || next.kind === 'value') && next.polarity === 'pos');
}

function stateSatisfies(prev, next) {
  if (next.kind === 'state') return next.state === prev.state && next.value === prev.value;
  if (prev.state === 'visible' && !prev.value) return next.kind === 'count' && next.op === '===' && next.value === 0;
  if (prev.state === 'empty') return emptyStateSatisfies(prev.value, next);
  return false;
}

function patternFieldSatisfies(prev, next) {
  if (next.kind !== prev.kind || next.polarity !== prev.polarity) return false;
  if (prev.name !== undefined && next.name !== prev.name) return false;
  if (prev.value === ANY_PRESENT) return true;
  if (next.value === ANY_PRESENT) return false;
  if (prev.kind === 'class') return classPatternSatisfies(prev.value, next.value, prev.polarity === 'neg');
  if (typeof prev.value === 'string' || prev.value instanceof RegExp) {
    return prev.polarity === 'pos'
      ? patternSatisfiesPositive(prev.value, next.value)
      : patternSatisfiesNegative(prev.value, next.value);
  }
  return deepEqualValues(prev.value, next.value);
}

function objectEntrySatisfies(val, target) {
  if (val === ANY_PRESENT) return true;
  if (val && typeof val === 'object' && !(val instanceof RegExp) && !Array.isArray(val)) return isObjectSubset(val, target);
  return deepEqualValues(val, target);
}

function objectSubsetSatisfies(prev, next) {
  if (next.polarity !== prev.polarity) return false;
  if ((next.kind !== 'object_subset' && next.kind !== 'scalar') || !next.value || typeof next.value !== 'object') return false;
  if (prev.polarity === 'neg') return deepEqualValues(prev.value, next.value);
  return Object.entries(prev.value).every(([key, val]) => Object.hasOwn(next.value, key) && objectEntrySatisfies(val, next.value[key]));
}

function scalarSatisfies(prev, next) {
  if (next.kind === 'scalar' && next.polarity === prev.polarity && deepEqualValues(prev.value, next.value)) return true;
  if (prev.polarity === 'pos' && typeof prev.value === 'string' && next.kind === 'text' && next.polarity === 'pos') {
    return patternSatisfiesPositive(prev.value, next.value, next.ignoreCase);
  }
  if (prev.polarity === 'pos' && typeof prev.value === 'number' && next.kind === 'count') {
    return next.op === '===' && next.value === prev.value;
  }
  return false;
}

function memberSatisfies(prev, next) {
  if (next.kind === 'member' && next.polarity === prev.polarity) return deepEqualValues(prev.value, next.value);
  if (prev.polarity === 'pos' && next.kind === 'scalar' && next.polarity === 'pos' && Array.isArray(next.value)) {
    return next.value.some(item => deepEqualValues(item, prev.value));
  }
  return false;
}

function numberCmpSatisfies(prev, next) {
  if (next.kind === 'number_cmp' || next.kind === 'count') return cmpSatisfies(prev.op, prev.value, next.op, next.value);
  if (next.kind === 'scalar' && next.polarity === 'pos' && typeof next.value === 'number') {
    return cmpSatisfies(prev.op, prev.value, '===', next.value);
  }
  return false;
}

function closeToSatisfies(prev, next) {
  if (next.kind === 'close_to') return next.polarity === prev.polarity && next.value === prev.value && next.digits >= prev.digits;
  return prev.polarity === 'pos' && next.kind === 'scalar' && next.polarity === 'pos' && next.value === prev.value;
}

function textArrayNegSatisfies(prev, next) {
  if (next.kind !== 'text_array_neg' || next.values.length !== prev.values.length) return false;
  return prev.values.every((v, idx) => patternSatisfiesNegative(v, next.values[idx], prev.ignoreCase || next.ignoreCase));
}

const EXPECTATION_SATISFIERS = {
  count: countSatisfies,
  text: textSatisfies,
  state: stateSatisfies,
  scalar: scalarSatisfies,
  member: memberSatisfies,
  number_cmp: numberCmpSatisfies,
  object_subset: objectSubsetSatisfies,
  close_to: closeToSatisfies,
  text_array_neg: textArrayNegSatisfies,
};

export function satisfiesExpectation(prev, next) {
  if (prev.afterAction && !next.afterAction) return false;
  if (prev.afterReload && !next.afterReload) return false;
  const handler = EXPECTATION_SATISFIERS[prev.kind];
  return handler ? handler(prev, next) : patternFieldSatisfies(prev, next);
}

function sequenceSatisfiesByOrderedItems(prevSeq, nextExpectations) {
  const candidates = nextExpectations
    .filter(e => (!prevSeq.afterAction || e.afterAction) && (!prevSeq.afterReload || e.afterReload))
    .filter(e => (prevSeq.valueDomain ? e.kind === 'value' : e.kind === 'text') && e.polarity === 'pos')
    .sort((a, b) => a.order - b.order);
  let cursor = 0;
  for (const expectedVal of prevSeq.values) {
    let found = -1;
    for (let i = cursor; i < candidates.length; i += 1) {
      if (patternSatisfiesPositive(expectedVal, candidates[i].value, prevSeq.ignoreCase || candidates[i].ignoreCase)) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    cursor = found + 1;
  }
  return true;
}

function sequenceSatisfied(prevSeq, nextExpectations) {
  for (const next of nextExpectations) {
    if (next.kind !== 'sequence') continue;
    if (prevSeq.afterAction && !next.afterAction) continue;
    if (prevSeq.afterReload && !next.afterReload) continue;
    if (next.values.length === prevSeq.values.length
      && prevSeq.values.every((v, i) => patternSatisfiesPositive(v, next.values[i], prevSeq.ignoreCase || next.ignoreCase))) {
      return true;
    }
  }
  return sequenceSatisfiesByOrderedItems(prevSeq, nextExpectations);
}

export function bipartiteMatch(leftItems, rightItems, edgeFn) {
  const rightOwner = new Array(rightItems.length).fill(-1);
  function augment(u, seen) {
    for (let v = 0; v < rightItems.length; v += 1) {
      if (seen[v] || !edgeFn(leftItems[u], rightItems[v])) continue;
      seen[v] = true;
      if (rightOwner[v] === -1 || augment(rightOwner[v], seen)) {
        rightOwner[v] = u;
        return true;
      }
    }
    return false;
  }
  const unmatched = [];
  for (let u = 0; u < leftItems.length; u += 1) {
    if (!augment(u, new Array(rightItems.length).fill(false))) unmatched.push(leftItems[u]);
  }
  return { unmatched };
}

const EXPECTATION_DESCRIPTORS = {
  count: e => `count expectation (${e.op} ${e.value})`,
  text: e => `${e.polarity === 'neg' ? 'negative ' : ''}text expectation (${e.polarity === 'neg' ? 'not ' : ''}${formatKey(e.value)})`,
  value: e => `${e.polarity === 'neg' ? 'negative ' : ''}value expectation (${formatKey(e.value)})`,
  state: e => `state expectation (${e.state}=${e.value})`,
  sequence: e => `ordered text expectation (${formatKey(e.values)})`,
  attribute: e => `attribute expectation (${e.name}=${formatKey(e.value)})`,
  url: e => `URL expectation (${formatKey(e.value)})`,
  title: e => `title expectation (${formatKey(e.value)})`,
  number_cmp: e => `numeric expectation (${e.op} ${e.value})`,
};

function describeExpectation(exp) {
  const phase = exp.afterReload ? 'post-reload ' : (exp.afterAction ? 'post-action ' : '');
  const fn = EXPECTATION_DESCRIPTORS[exp.kind];
  const body = fn ? fn(exp) : `${exp.kind} expectation (${exp.polarity === 'neg' ? 'not ' : ''}${formatKey(exp.value)})`;
  return phase + body;
}

function describeInput(inp) {
  const phase = inp.afterReload ? 'post-reload ' : '';
  if (inp.kind === 'input_empty') return `${phase}empty input`;
  if (inp.kind === 'input_text') return `${phase}input value (${JSON.stringify(inp.value)})`;
  if (inp.kind === 'select_option') return `${phase}select option (${JSON.stringify(inp.value)})`;
  if (inp.kind === 'press') return `${phase}key press (${JSON.stringify(inp.key)})`;
  if (inp.kind === 'goto') return `${phase}navigation (${JSON.stringify(inp.path)})`;
  return `${phase}key input`;
}

function satisfiesInput(prev, next) {
  if (prev.afterReload && !next.afterReload) return false;
  if (prev.kind === 'input_empty') return next.kind === 'input_empty' || next.kind === 'clear';
  if (prev.kind === 'input_text') return next.kind === 'input_text' && prev.value === next.value;
  if (prev.kind === 'select_option') return next.kind === 'select_option' && normalizeText(prev.value) === normalizeText(next.value);
  if (prev.kind === 'press') return next.kind === 'press' && prev.key === next.key;
  if (prev.kind === 'goto') return next.kind === 'goto' && prev.path === next.path;
  return false;
}

export function checkSemanticExpectationPreservation(prev, next) {
  const prevRegular = (prev.expectations || []).filter(e => e.kind !== 'sequence');
  const nextRegular = (next.expectations || []).filter(e => e.kind !== 'sequence');
  const match = bipartiteMatch(prevRegular, nextRegular, satisfiesExpectation);
  if (match.unmatched.length) {
    return `test "${prev.name}" altered or dropped ${describeExpectation(match.unmatched[0])}`;
  }
  const prevSeqs = (prev.expectations || []).filter(e => e.kind === 'sequence');
  for (const seq of prevSeqs) {
    if (!sequenceSatisfied(seq, next.expectations || [])) {
      return `test "${prev.name}" altered ${describeExpectation(seq)}`;
    }
  }
  return null;
}

function buildActivateSubstitutes(prev, next) {
  const totalExtra = Math.max(0, (next.actions?.activate ?? 0) - (prev.actions?.activate ?? 0));
  const extraPost = Math.max(0, (next.postReloadActivates ?? 0) - (prev.postReloadActivates ?? 0));
  const postSubs = Math.min(totalExtra, extraPost);
  const preSubs = Math.max(0, totalExtra - postSubs);
  const subs = [];
  for (let i = 0; i < postSubs; i += 1) subs.push({ kind: 'activate_substitute', afterReload: true });
  for (let i = 0; i < preSubs; i += 1) subs.push({ kind: 'activate_substitute', afterReload: false });
  return { subs, totalExtra };
}

export function checkKeyInputPreservation(prev, next) {
  const prevInputs = (prev.inputs || []).filter(i => i.kind !== 'clear');
  if (!prevInputs.length) return null;
  const { subs, totalExtra } = buildActivateSubstitutes(prev, next);
  const nextInputs = [...(next.inputs || []), ...subs];
  const match = bipartiteMatch(prevInputs, nextInputs, (p, n) => {
    if (satisfiesInput(p, n)) return true;
    return p.kind === 'press' && n.kind === 'activate_substitute'
      && (!p.afterReload || n.afterReload) && (SUBMIT_KEYS.has(p.key) || totalExtra > 0);
  });
  if (match.unmatched.length) {
    return `test "${prev.name}" altered or dropped ${describeInput(match.unmatched[0])}`;
  }
  return null;
}
