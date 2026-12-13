import { parse } from 'acorn';
import {
  UNKNOWN,
  evalConst,
  extractSelectorTextPredicate,
  formatKey,
  isNonEmptyPattern,
  isVacuousRegex,
  isWeakWildcardRegex,
  optionPropNode,
  optionPropValue,
  propName,
} from './playwright-semantic-values.mjs';
import {
  checkKeyInputPreservation,
  checkSemanticExpectationPreservation,
  describeValueSource,
  extractActionInputs,
  extractExpectationRecords,
} from './playwright-semantic-match.mjs';

const MAX_HELPER_DEPTH = 6;
const MAX_STATIC_LOOP_UNROLL = 20;
const ROOT_SELECTORS = new Set(['body', 'html', ':root', 'document']);
const DISPLAY_ROLES = new Set([
  'alert', 'alertdialog', 'article', 'banner', 'cell', 'definition', 'dialog',
  'figure', 'gridcell', 'heading', 'img', 'listitem', 'log', 'marquee', 'note',
  'paragraph', 'region', 'row', 'status', 'table', 'term',
]);
const SPECIFIC_MATCHERS = new Set([
  'toHaveText', 'toContainText', 'toHaveValue', 'toHaveValues', 'toHaveAttribute',
  'toHaveAccessibleName', 'toHaveAccessibleDescription', 'toHaveClass', 'toHaveCSS',
  'toHaveId', 'toHaveJSProperty', 'toHaveRole', 'toHaveURL', 'toHaveTitle',
  'toHaveCount', 'toHaveLength', 'toBeEmpty', 'toBeDisabled', 'toBeEnabled',
  'toBeChecked', 'toBeEditable', 'toBeFocused', 'toBeHidden',
  'toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toContainEqual',
  'toMatch', 'toMatchObject', 'toBeGreaterThan', 'toBeGreaterThanOrEqual',
  'toBeLessThan', 'toBeLessThanOrEqual', 'toBeCloseTo', 'toHaveProperty',
]);
const PRESENT_MATCHERS = new Set(['toBeTruthy', 'toBeFalsy', 'toBeDefined', 'toBeNull', 'toBeUndefined']);
const VISIBILITY_MATCHERS = new Set(['toBeVisible', 'toBeAttached', 'toBeInViewport']);
const NEGATIVE_MATCHERS = new Set(['toBeHidden', 'toBeDisabled', 'toBeEmpty', 'toBeFalsy', 'toBeNull', 'toBeUndefined']);
const SIMPLE_LOCATORS = new Set(['getByTestId', 'getByLabel', 'getByPlaceholder', 'getByTitle', 'getByAltText']);
const PASSTHROUGH_LOCATORS = new Set(['first', 'last', 'nth', 'frameLocator', 'contentFrame']);
const LOOP_TYPES = new Set(['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement']);
const BOOLEAN_STATE_MAP = new Map([
  ['toBeEnabled', ['enabled', true]], ['toBeDisabled', ['enabled', false]],
  ['toBeVisible', ['visible', true]], ['toBeHidden', ['visible', false]],
  ['toBeChecked', ['checked', true]], ['toBeEditable', ['editable', true]],
]);
const ACTION_CATEGORIES = {
  click: 'activate', dblclick: 'activate', tap: 'activate',
  fill: 'input', type: 'input', pressSequentially: 'input', insertText: 'input',
  clear: 'clear', selectOption: 'select',
  check: 'check', uncheck: 'uncheck',
  press: 'press', dragTo: 'drag',
  reload: 'reload', goBack: 'navigate', goForward: 'navigate',
};
const MUTATING_ACTIONS = new Set(['activate', 'input', 'clear', 'select', 'check', 'uncheck', 'press', 'drag', 'reload']);
const FREEZE_ACTION_KEYS = ['reload', 'activate', 'input', 'clear', 'select', 'check', 'uncheck', 'drag', 'navigate'];

function mergePredicates(base, extra) {
  if (!extra || !extra.length) return base || [];
  return [...(base || []), ...extra];
}

function refineRoleLocator(args, parent, consts) {
  const role = evalConst(args[0], consts);
  const name = optionPropValue(args[1], 'name', consts);
  const displayWithName = typeof role === 'string' && DISPLAY_ROLES.has(role) && name !== UNKNOWN && isNonEmptyPattern(name);
  return {
    isRoot: false,
    hasTextPredicate: parent.hasTextPredicate || displayWithName,
    textPredicates: mergePredicates(parent.textPredicates, displayWithName ? [name] : []),
    summary: `role:${role || '?'}` + (name !== UNKNOWN ? `:${formatKey(name)}` : ''),
  };
}

function refineCssLocator(args, parent, consts) {
  const sel = evalConst(args[0], consts);
  const selStr = typeof sel === 'string' ? sel.trim().toLowerCase() : '';
  const isRoot = !parent.hasTextPredicate && ROOT_SELECTORS.has(selStr) && parent.summary === 'var';
  const hasTextSel = typeof sel === 'string' && (/(?:^|>>\s*)text=/iu.test(sel) || /:has-text\(|:text(?:-is)?\(/iu.test(sel));
  const predText = hasTextSel ? extractSelectorTextPredicate(sel) : null;
  return {
    isRoot,
    hasTextPredicate: parent.hasTextPredicate || hasTextSel,
    textPredicates: mergePredicates(parent.textPredicates, predText ? [predText] : []),
    summary: `locator:${formatKey(sel)}`,
  };
}

function refineFilterLocator(args, parent, env) {
  const hasText = optionPropValue(args[0], 'hasText', env.consts);
  const hasTextValid = hasText !== UNKNOWN && isNonEmptyPattern(hasText);
  const hasNode = optionPropNode(args[0], 'has');
  const hasDesc = hasNode ? describeLocator(hasNode, env) : null;
  const extra = [
    ...(hasTextValid ? [hasText] : []),
    ...(hasDesc?.textPredicates ?? []),
  ];
  const pred = hasTextValid || Boolean(hasDesc?.hasTextPredicate);
  return {
    isRoot: false,
    hasTextPredicate: parent.hasTextPredicate || pred,
    textPredicates: mergePredicates(parent.textPredicates, extra),
    summary: parent.summary + (hasTextValid ? `:hasText=${formatKey(hasText)}` : ':filter'),
  };
}

function refineGetByText(args, parent, consts) {
  const val = evalConst(args[0], consts);
  const hasText = val === UNKNOWN || isNonEmptyPattern(val);
  const extra = val !== UNKNOWN && isNonEmptyPattern(val) ? [val] : [];
  return {
    isRoot: false,
    hasTextPredicate: hasText || parent.hasTextPredicate,
    textPredicates: mergePredicates(parent.textPredicates, extra),
    summary: `getByText:${formatKey(val)}`,
  };
}

function refineCombinatorLocator(method, args, parent, env) {
  if (method === 'or') return { isRoot: false, hasTextPredicate: false, textPredicates: [], summary: `${parent.summary}|or` };
  const other = describeLocator(args[0], env);
  return {
    isRoot: false,
    hasTextPredicate: parent.hasTextPredicate || other.hasTextPredicate,
    textPredicates: mergePredicates(parent.textPredicates, other.textPredicates),
    summary: `${parent.summary}&${other.summary}`,
  };
}

function refineLocator(method, args, parent, env) {
  const consts = env.consts;
  if (method === 'getByText') return refineGetByText(args, parent, consts);
  if (method === 'filter') return refineFilterLocator(args, parent, env);
  if (method === 'getByRole') return refineRoleLocator(args, parent, consts);
  if (method === 'locator') return refineCssLocator(args, parent, consts);
  if (SIMPLE_LOCATORS.has(method)) {
    return {
      isRoot: false,
      hasTextPredicate: parent.hasTextPredicate,
      textPredicates: parent.textPredicates || [],
      summary: `${method}:${formatKey(evalConst(args[0], consts))}`,
    };
  }
  if (method === 'and' || method === 'or') return refineCombinatorLocator(method, args, parent, env);
  if (PASSTHROUGH_LOCATORS.has(method)) return { ...parent, isRoot: false };
  return { isRoot: false, hasTextPredicate: parent.hasTextPredicate, textPredicates: parent.textPredicates || [], summary: parent.summary };
}

function describeLocator(node, env) {
  if (!node) return { isRoot: false, hasTextPredicate: false, textPredicates: [], summary: 'unknown' };
  if (node.type === 'AwaitExpression') return describeLocator(node.argument, env);
  if (node.type === 'ChainExpression') return describeLocator(node.expression, env);
  if (node.type === 'Identifier') {
    return env.locators.get(node.name) ?? { isRoot: false, hasTextPredicate: false, textPredicates: [], summary: 'var' };
  }
  if (node.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') {
    return { isRoot: false, hasTextPredicate: false, textPredicates: [], summary: 'expr' };
  }
  const method = propName(node.callee.property, node.callee.computed);
  return refineLocator(method, node.arguments || [], describeLocator(node.callee.object, env), env);
}

function isCountExpression(node) {
  if (!node) return false;
  if (node.type === 'AwaitExpression') return isCountExpression(node.argument);
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    return propName(node.callee.property, node.callee.computed) === 'count';
  }
  return node.type === 'MemberExpression' && propName(node.property, node.computed) === 'length';
}

function isExpectRoot(callee) {
  if (callee?.type === 'Identifier') return callee.name === 'expect';
  if (callee?.type === 'MemberExpression') {
    return callee.object?.name === 'expect' && ['soft', 'poll'].includes(propName(callee.property, callee.computed));
  }
  if (callee?.type === 'CallExpression' && callee.callee?.type === 'MemberExpression') {
    return callee.callee.object?.name === 'expect' && propName(callee.callee.property, callee.callee.computed) === 'configure';
  }
  return false;
}

function unwrapModifiers(startObj) {
  let obj = startObj;
  let negated = false;
  while (obj?.type === 'MemberExpression') {
    const prop = propName(obj.property, obj.computed);
    if (prop === 'not') negated = !negated;
    else if (prop !== 'resolves' && prop !== 'rejects') return null;
    obj = obj.object;
  }
  return { obj, negated };
}

function unwrapExpectCall(node) {
  if (node?.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return null;
  const matcher = propName(node.callee.property, node.callee.computed);
  const unwrapped = matcher ? unwrapModifiers(node.callee.object) : null;
  if (!unwrapped || unwrapped.obj?.type !== 'CallExpression' || !isExpectRoot(unwrapped.obj.callee)) return null;
  return { matcher, negated: unwrapped.negated, targetNode: unwrapped.obj.arguments?.[0], matcherArgs: node.arguments || [] };
}

function checkPlaywrightTautology(info, env, code) {
  const { matcher, targetNode, matcherArgs } = info;
  const targetVal = evalConst(targetNode, env.consts);
  const eqMatcher = ['toBe', 'toEqual', 'toStrictEqual'].includes(matcher);
  if (targetVal !== UNKNOWN) {
    if (PRESENT_MATCHERS.has(matcher)) return `Tautological Playwright assertion on constant ${code.slice(targetNode.start, targetNode.end)}.`;
    if (eqMatcher && matcherArgs.length >= 1 && evalConst(matcherArgs[0], env.consts) !== UNKNOWN) {
      return `Constant Playwright assertion expect(...).${matcher}(...) is forbidden.`;
    }
  }
  if (eqMatcher && targetNode && matcherArgs[0]) {
    const left = code.slice(targetNode.start, targetNode.end).replace(/\s+/gu, '');
    const right = code.slice(matcherArgs[0].start, matcherArgs[0].end).replace(/\s+/gu, '');
    if (left === right && !left.includes('(')) {
      return `Reflexive Playwright assertion expect(${left}).${matcher}(${right}) is forbidden.`;
    }
  }
  return null;
}

function classifyPatternTier(patternVal) {
  if (!(patternVal instanceof RegExp)) return 3;
  if (isVacuousRegex(patternVal)) return 0;
  return isWeakWildcardRegex(patternVal) ? 1 : 3;
}

function classifyMatcherTier(info, locator, env) {
  const { matcher, negated, targetNode, matcherArgs } = info;
  if (VISIBILITY_MATCHERS.has(matcher)) {
    if (locator.isRoot && !negated) return 0;
    return (negated || locator.hasTextPredicate) ? 3 : 1;
  }
  if (PRESENT_MATCHERS.has(matcher)) return 2;
  if (!SPECIFIC_MATCHERS.has(matcher)) return 1;
  const firstVal = evalConst(matcherArgs[0], env.consts);
  if (matcher === 'toContainText' && firstVal === '') return 0;
  if (matcher === 'toBeGreaterThanOrEqual' && firstVal === 0 && isCountExpression(targetNode)) return 0;
  return classifyPatternTier(matcher === 'toHaveAttribute' ? evalConst(matcherArgs[1], env.consts) : firstVal);
}

function resolveControlState(info, env, code) {
  const check = BOOLEAN_STATE_MAP.get(info.matcher);
  if (!check || !info.targetNode) return null;
  const [key, defaultValue] = check;
  const opt = optionPropValue(info.matcherArgs[0], key, env.consts);
  const value = (typeof opt === 'boolean' ? opt : defaultValue) !== info.negated;
  return { key, value, label: key + ' ' + code.slice(info.targetNode.start, info.targetNode.end) };
}

function resolveMatcherBool(matcher, negated, firstVal) {
  if (matcher === 'toBeTruthy') return !negated;
  if (matcher === 'toBeFalsy') return negated;
  const eq = ['toBe', 'toEqual', 'toStrictEqual'].includes(matcher);
  return eq && typeof firstVal === 'boolean' ? firstVal !== negated : null;
}

function isDerivedNegative(info, valueSource, firstVal) {
  const eq = ['toBe', 'toEqual', 'toStrictEqual'].includes(info.matcher);
  if (valueSource.kind === 'count') return eq && firstVal === 0 && !info.negated;
  const eff = resolveMatcherBool(info.matcher, info.negated, firstVal);
  if (eff === null) return false;
  if (valueSource.kind === 'includes') return eff === valueSource.inverted;
  if (valueSource.kind === 'state') {
    const stateVal = eff !== valueSource.invert;
    return !stateVal && ['visible', 'enabled', 'checked'].includes(valueSource.state);
  }
  return false;
}

function isNegativeAssertion(info, valueSource, env) {
  const firstVal = evalConst(info.matcherArgs[0], env.consts);
  const inherentlyNeg = NEGATIVE_MATCHERS.has(info.matcher)
    || ((info.matcher === 'toHaveCount' || info.matcher === 'toHaveLength') && firstVal === 0);
  return (inherentlyNeg !== info.negated) || isDerivedNegative(info, valueSource, firstVal);
}

function isDisabledAssertion(controlState, expectations) {
  if (controlState?.key === 'enabled' && controlState.value === false) return true;
  return expectations.some(e => e.kind === 'state' && e.state === 'enabled' && e.value === false);
}

function recordExpectAssertion(info, env, ctx, code) {
  const tautology = checkPlaywrightTautology(info, env, code);
  if (tautology) { ctx.errors.push(tautology); return; }
  const locator = describeLocator(info.targetNode, env);
  const valueSource = describeValueSource(info.targetNode, env, describeLocator);
  const tier = classifyMatcherTier(info, locator, env);
  const controlState = resolveControlState(info, env, code);
  const argKey = formatKey(evalConst(info.matcherArgs[0], env.consts));
  if (controlState) {
    const row = ctx.controlStates.get(controlState.label) ?? [0, 0];
    row[Number(controlState.value)] += 1;
    ctx.controlStates.set(controlState.label, row);
  }
  const phase = { afterAction: ctx.hasMutatingAction, afterReload: ctx.hasReload, order: ctx.order };
  ctx.order += 1;
  const expectations = tier >= 1 ? extractExpectationRecords(info, locator, valueSource, env, phase) : [];
  ctx.expectations.push(...expectations);
  ctx.assertions.push({
    tier,
    negative: isNegativeAssertion(info, valueSource, env),
    disabled: isDisabledAssertion(controlState, expectations),
    afterAction: ctx.hasMutatingAction,
    afterReload: ctx.hasReload,
    signature: `${info.negated ? 'not:' : ''}${info.matcher}:${locator.summary}:${argKey}`,
  });
}

function recordCategoryAction(cat, node, method, env, ctx) {
  ctx.actions[cat] += 1;
  if (cat === 'activate') {
    if (ctx.hasReload) ctx.postReloadActivates += 1;
    else ctx.preReloadActivates += 1;
  }
  if (cat === 'clear') ctx.inputs.push({ kind: 'clear', afterReload: ctx.hasReload });
  ctx.inputs.push(...extractActionInputs(node, method, env, ctx.hasReload));
  if (MUTATING_ACTIONS.has(cat)) ctx.hasMutatingAction = true;
  if (cat === 'reload') ctx.hasReload = true;
}

function recordActionIfAny(node, env, ctx) {
  if (node.callee?.type !== 'MemberExpression') return false;
  const method = propName(node.callee.property, node.callee.computed);
  if (!method) return false;
  if (method === 'setChecked') {
    ctx.actions[evalConst(node.arguments?.[0], env.consts) === false ? 'uncheck' : 'check'] += 1;
    ctx.hasMutatingAction = true;
    return true;
  }
  if (method === 'goto') {
    const url = evalConst(node.arguments?.[0], env.consts);
    if (ctx.hasMutatingAction || (url !== '/' && url !== '')) ctx.actions.navigate += 1;
    ctx.inputs.push(...extractActionInputs(node, method, env, ctx.hasReload));
    return true;
  }
  const cat = ACTION_CATEGORIES[method];
  if (!cat) return false;
  recordCategoryAction(cat, node, method, env, ctx);
  return true;
}

function isStepCall(node) {
  return node?.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
    && node.callee.object?.name === 'test' && propName(node.callee.property, node.callee.computed) === 'step';
}

function isForbiddenTestControl(node) {
  if (node?.type !== 'CallExpression' || node.callee?.type !== 'MemberExpression') return null;
  if (node.callee.object?.name !== 'test') return null;
  const prop = propName(node.callee.property, node.callee.computed);
  return ['skip', 'only', 'fixme'].includes(prop) ? `test.${prop} is forbidden in independent Playwright tests.` : null;
}

function isFunctionNode(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function walkFnBody(body, env, ctx, code) {
  if (body?.type === 'BlockStatement') walkBlock(body.body, env, ctx, code);
  else if (body) inspectExpr(body, env, ctx, code);
}

function bindObjectPatternConst(pattern, val, env) {
  for (const prop of pattern.properties || []) {
    if (prop.type !== 'Property') continue;
    const key = propName(prop.key, prop.computed);
    bindPatternConst(prop.value, key && Object.hasOwn(val, key) ? val[key] : UNKNOWN, env);
  }
}

function bindPatternConst(pattern, val, env) {
  if (!pattern) return;
  if (pattern.type === 'AssignmentPattern') {
    const resolved = val === undefined || val === UNKNOWN ? evalConst(pattern.right, env.consts) : val;
    bindPatternConst(pattern.left, resolved, env);
    return;
  }
  if (pattern.type === 'Identifier') {
    if (val !== UNKNOWN) env.consts.set(pattern.name, val);
    else env.consts.delete(pattern.name);
    return;
  }
  if (pattern.type === 'ObjectPattern' && val && typeof val === 'object' && !Array.isArray(val)) {
    bindObjectPatternConst(pattern, val, env);
    return;
  }
  if (pattern.type === 'ArrayPattern' && Array.isArray(val)) {
    for (let i = 0; i < pattern.elements.length; i += 1) {
      bindPatternConst(pattern.elements[i], i < val.length ? val[i] : UNKNOWN, env);
    }
  }
}

function bindObjectParamSources(target, effectiveNode, parentEnv, childEnv) {
  for (const prop of target.properties || []) {
    if (prop.type !== 'Property' || prop.value?.type !== 'Identifier') continue;
    const key = propName(prop.key, prop.computed);
    const valNode = key ? optionPropNode(effectiveNode, key) : null;
    if (!valNode) continue;
    childEnv.locators.set(prop.value.name, describeLocator(valNode, parentEnv));
    childEnv.values.set(prop.value.name, describeValueSource(valNode, parentEnv, describeLocator));
  }
}

function bindHelperParam(param, argNode, parentEnv, childEnv) {
  const isDefault = param.type === 'AssignmentPattern';
  const target = isDefault ? param.left : param;
  const effectiveNode = argNode ?? (isDefault ? param.right : null);
  const cval = effectiveNode ? evalConst(effectiveNode, argNode ? parentEnv.consts : childEnv.consts) : UNKNOWN;
  bindPatternConst(target, cval, childEnv);
  if (!effectiveNode) return;
  if (target?.type === 'Identifier') {
    childEnv.locators.set(target.name, describeLocator(effectiveNode, parentEnv));
    childEnv.values.set(target.name, describeValueSource(effectiveNode, parentEnv, describeLocator));
  } else if (target?.type === 'ObjectPattern' && effectiveNode.type === 'ObjectExpression') {
    bindObjectParamSources(target, effectiveNode, parentEnv, childEnv);
  }
}

function invokeHelper(fnName, argNodes, env, ctx, code) {
  if (ctx.depth >= MAX_HELPER_DEPTH) return;
  const fn = env.fnMap.get(fnName);
  if (!fn) return;
  const childEnv = {
    fnMap: env.fnMap,
    consts: new Map(env.consts),
    locators: new Map(env.locators),
    values: new Map(env.values),
  };
  for (let i = 0; i < fn.params.length; i += 1) {
    bindHelperParam(fn.params[i], argNodes[i], env, childEnv);
  }
  ctx.depth += 1;
  walkFnBody(fn.body, childEnv, ctx, code);
  ctx.depth -= 1;
}

function inspectCallExpr(node, env, ctx, code) {
  const forbidden = isForbiddenTestControl(node);
  if (forbidden) { ctx.errors.push(forbidden); return; }
  if (isStepCall(node)) {
    const cb = node.arguments.find(isFunctionNode);
    if (cb) walkFnBody(cb.body, env, ctx, code);
    return;
  }
  const expectInfo = unwrapExpectCall(node);
  if (expectInfo) {
    inspectExpr(expectInfo.targetNode, env, ctx, code);
    if (!ctx.swallowed) recordExpectAssertion(expectInfo, env, ctx, code);
    return;
  }
  for (const arg of node.arguments || []) inspectExpr(arg, env, ctx, code);
  if (node.callee?.type === 'MemberExpression') inspectExpr(node.callee.object, env, ctx, code);
  if (recordActionIfAny(node, env, ctx)) return;
  if (node.callee?.type === 'Identifier' && env.fnMap.has(node.callee.name)) {
    invokeHelper(node.callee.name, node.arguments || [], env, ctx, code);
  }
}

function inspectChildren(node, env, ctx, code) {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key === 'range') continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item?.type) inspectExpr(item, env, ctx, code);
    } else if (value?.type) inspectExpr(value, env, ctx, code);
  }
}

function inspectAssignmentExpr(node, env, ctx, code) {
  inspectExpr(node.right, env, ctx, code);
  if (node.left?.type !== 'Identifier') return;
  const name = node.left.name;
  const val = !ctx.inBranchOrLoop && node.operator === '=' ? evalConst(node.right, env.consts) : UNKNOWN;
  if (val !== UNKNOWN) env.consts.set(name, val);
  else env.consts.delete(name);
  env.locators.set(name, describeLocator(node.right, env));
  env.values.set(name, describeValueSource(node.right, env, describeLocator));
}

function inspectExpr(node, env, ctx, code) {
  if (!node || typeof node !== 'object' || isFunctionNode(node)) return;
  if (node.type === 'AwaitExpression') { inspectExpr(node.argument, env, ctx, code); return; }
  if (node.type === 'ChainExpression') { inspectExpr(node.expression, env, ctx, code); return; }
  if (node.type === 'CallExpression') { inspectCallExpr(node, env, ctx, code); return; }
  if (node.type === 'AssignmentExpression') { inspectAssignmentExpr(node, env, ctx, code); return; }
  if (node.type === 'UpdateExpression' && node.argument?.type === 'Identifier') {
    env.consts.delete(node.argument.name);
    return;
  }
  inspectChildren(node, env, ctx, code);
}

function catchRethrows(handler) {
  const body = handler?.body?.body || [];
  return body.length > 0 && body.at(-1)?.type === 'ThrowStatement';
}

function isAlwaysFalse(node, consts) {
  const val = evalConst(node, consts);
  return val !== UNKNOWN && !val;
}

function isAlwaysTrue(node, consts) {
  const val = evalConst(node, consts);
  return val !== UNKNOWN && Boolean(val);
}

function walkVarDecl(stmt, env, ctx, code) {
  for (const decl of stmt.declarations || []) {
    inspectExpr(decl.init, env, ctx, code);
    const val = evalConst(decl.init, env.consts);
    bindPatternConst(decl.id, val, env);
    if (decl.id?.type === 'Identifier') {
      env.locators.set(decl.id.name, describeLocator(decl.init, env));
      env.values.set(decl.id.name, describeValueSource(decl.init, env, describeLocator));
    }
  }
}

function walkTryStmt(stmt, env, ctx, code) {
  const prevSwallowed = ctx.swallowed;
  if (stmt.handler && !catchRethrows(stmt.handler)) ctx.swallowed = true;
  walkBlock(stmt.block?.body, env, ctx, code);
  ctx.swallowed = prevSwallowed;
  if (stmt.finalizer) walkBlock(stmt.finalizer.body, env, ctx, code);
}

function forOfBindingPattern(left) {
  if (left?.type === 'VariableDeclaration' && left.declarations?.length === 1) return left.declarations[0].id;
  if (left?.type === 'Identifier' || left?.type === 'ObjectPattern' || left?.type === 'ArrayPattern') return left;
  return null;
}

function walkLoopStmt(stmt, env, ctx, code) {
  if (stmt.type === 'ForOfStatement') {
    inspectExpr(stmt.right, env, ctx, code);
    const arr = evalConst(stmt.right, env.consts);
    const pattern = forOfBindingPattern(stmt.left);
    if (Array.isArray(arr) && arr.length > 0 && arr.length <= MAX_STATIC_LOOP_UNROLL && pattern) {
      for (const item of arr) {
        const iterEnv = {
          fnMap: env.fnMap,
          consts: new Map(env.consts),
          locators: new Map(env.locators),
          values: new Map(env.values),
        };
        bindPatternConst(pattern, item, iterEnv);
        walkStmt(stmt.body, iterEnv, ctx, code);
      }
      return;
    }
  }
  const prevBranch = ctx.inBranchOrLoop;
  ctx.inBranchOrLoop = true;
  if (stmt.init) walkStmt(stmt.init, env, ctx, code);
  if (stmt.right) inspectExpr(stmt.right, env, ctx, code);
  if (stmt.test) inspectExpr(stmt.test, env, ctx, code);
  walkStmt(stmt.body, env, ctx, code);
  ctx.inBranchOrLoop = prevBranch;
}

function walkIfStmt(stmt, env, ctx, code) {
  inspectExpr(stmt.test, env, ctx, code);
  const prevBranch = ctx.inBranchOrLoop;
  ctx.inBranchOrLoop = true;
  if (!isAlwaysFalse(stmt.test, env.consts)) walkStmt(stmt.consequent, env, ctx, code);
  if (stmt.alternate && !isAlwaysTrue(stmt.test, env.consts)) walkStmt(stmt.alternate, env, ctx, code);
  ctx.inBranchOrLoop = prevBranch;
}

function walkStmt(stmt, env, ctx, code) {
  if (!stmt) return;
  if (stmt.type === 'VariableDeclaration') { walkVarDecl(stmt, env, ctx, code); return; }
  if (stmt.type === 'ExpressionStatement') { inspectExpr(stmt.expression, env, ctx, code); return; }
  if (stmt.type === 'BlockStatement') { walkBlock(stmt.body, env, ctx, code); return; }
  if (stmt.type === 'ReturnStatement') { inspectExpr(stmt.argument, env, ctx, code); return; }
  if (stmt.type === 'IfStatement') { walkIfStmt(stmt, env, ctx, code); return; }
  if (LOOP_TYPES.has(stmt.type)) { walkLoopStmt(stmt, env, ctx, code); return; }
  if (stmt.type === 'TryStatement') walkTryStmt(stmt, env, ctx, code);
}

function hasLocalFunction(stmts) {
  return (stmts || []).some(stmt => stmt?.type === 'FunctionDeclaration'
    || (stmt?.type === 'VariableDeclaration' && stmt.declarations?.some(d => isFunctionNode(d.init))));
}

function walkBlock(stmts, env, ctx, code) {
  const blockEnv = hasLocalFunction(stmts)
    ? { ...env, fnMap: collectDeclaredFunctions(stmts, env.fnMap) }
    : env;
  for (const stmt of stmts || []) walkStmt(stmt, blockEnv, ctx, code);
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

function collectConsts(stmts, inherited = new Map()) {
  const map = new Map(inherited);
  for (const stmt of stmts || []) {
    if (stmt?.type !== 'VariableDeclaration' || stmt.kind !== 'const') continue;
    for (const decl of stmt.declarations || []) {
      const val = evalConst(decl.init, map);
      bindPatternConst(decl.id, val, { consts: map });
    }
  }
  return map;
}

function testNameOf(callNode, consts) {
  const val = evalConst(callNode.arguments?.[0], consts);
  return typeof val === 'string' ? val : '<test>';
}

function summarizeCase(name, ctx) {
  const preSigs = new Set(ctx.assertions.filter(a => !a.afterAction && a.tier >= 1).map(a => a.signature));
  const validAssertions = ctx.assertions.filter(a => a.tier >= 1);
  const tier3 = validAssertions.filter(a => a.tier >= 3);
  const afterAction = validAssertions.filter(a => a.afterAction);
  const afterReload = validAssertions.filter(a => a.afterReload);
  const tags = name.match(/\[(?:REQ|TM|NFR|TC)-[\w-]+\]/gu) ?? [];
  return {
    name,
    tags,
    actions: ctx.actions,
    assertions: ctx.assertions,
    expectations: ctx.expectations,
    inputs: ctx.inputs,
    preReloadActivates: ctx.preReloadActivates,
    postReloadActivates: ctx.postReloadActivates,
    controlStates: ctx.controlStates,
    errors: ctx.errors,
    validAssertCount: validAssertions.length,
    tier3Count: tier3.length,
    tier2PlusCount: validAssertions.filter(a => a.tier >= 2).length,
    afterActionValidCount: afterAction.length,
    afterActionTier3Count: afterAction.filter(a => a.tier >= 3).length,
    novelPostActionCount: afterAction.filter(a => !preSigs.has(a.signature)).length,
    afterReloadValidCount: afterReload.length,
    afterReloadTier3Count: afterReload.filter(a => a.tier >= 3).length,
    negativeCount: validAssertions.filter(a => a.negative).length,
    negativeTier3Count: tier3.filter(a => a.negative).length,
    disabledCount: validAssertions.filter(a => a.disabled).length,
    valid: ctx.errors.length === 0 && validAssertions.length > 0,
  };
}

function emptyActions() {
  return { activate: 0, input: 0, clear: 0, select: 0, check: 0, uncheck: 0, press: 0, drag: 0, reload: 0, navigate: 0 };
}

function analyzePlaywrightTest(callNode, fnMap, scopeConsts, code) {
  const name = testNameOf(callNode, scopeConsts);
  const cb = callNode.arguments?.find(isFunctionNode);
  const ctx = {
    actions: emptyActions(), assertions: [], expectations: [], inputs: [],
    preReloadActivates: 0, postReloadActivates: 0,
    controlStates: new Map(), errors: [],
    hasMutatingAction: false, hasReload: false, swallowed: false, inBranchOrLoop: false, depth: 0, order: 0,
  };
  if (!cb) return summarizeCase(name, { ...ctx, errors: ['Missing test callback.'] });
  const localFns = cb.body?.type === 'BlockStatement' ? collectDeclaredFunctions(cb.body.body, fnMap) : fnMap;
  const env = { fnMap: localFns, consts: new Map(scopeConsts), locators: new Map(), values: new Map() };
  walkFnBody(cb.body, env, ctx, code);
  return summarizeCase(name, ctx);
}

function inspectTopCall(expr, state) {
  const forbidden = isForbiddenTestControl(expr);
  if (forbidden) { state.moduleErrors.push(forbidden); return; }
  if (expr.callee?.type === 'Identifier' && expr.callee.name === 'test') {
    state.tests.push(analyzePlaywrightTest(expr, state.fnMap, state.consts, state.code));
    return;
  }
  if (expr.callee?.type !== 'MemberExpression' || expr.callee.object?.name !== 'test') return;
  if (propName(expr.callee.property, expr.callee.computed) !== 'describe') return;
  const cb = expr.arguments?.find(isFunctionNode);
  if (cb?.body?.type === 'BlockStatement') {
    collectTestsFromStatements(cb.body.body, state.fnMap, state.consts, state.code, state.tests, state.moduleErrors);
  }
}

function inspectTopStatement(stmt, state) {
  if (stmt?.type === 'BlockStatement') {
    collectTestsFromStatements(stmt.body, state.fnMap, state.consts, state.code, state.tests, state.moduleErrors);
    return;
  }
  if (stmt?.type !== 'ExpressionStatement') return;
  const expr = stmt.expression?.type === 'AwaitExpression' ? stmt.expression.argument : stmt.expression;
  if (expr?.type === 'CallExpression') inspectTopCall(expr, state);
}

function collectTestsFromStatements(stmts, inheritedFns, inheritedConsts, code, tests, moduleErrors) {
  const state = {
    fnMap: collectDeclaredFunctions(stmts, inheritedFns),
    consts: collectConsts(stmts, inheritedConsts),
    code, tests, moduleErrors,
  };
  for (const stmt of stmts || []) inspectTopStatement(stmt, state);
}

export function extractPlaywrightSemantics(code) {
  let tree;
  try {
    tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch (error) {
    return { ok: false, errors: [`Invalid JavaScript syntax: ${error.message}`], tests: [] };
  }
  const tests = [];
  const errors = [];
  collectTestsFromStatements(tree.body, new Map(), new Map(), code, tests, errors);
  for (const t of tests) errors.push(...t.errors);
  return { ok: errors.length === 0 && tests.length > 0 && tests.every(t => t.valid), errors, tests };
}

export function validatePlaywrightDraftSemantics(code) {
  const sem = extractPlaywrightSemantics(code);
  if (!sem.tests.length && !sem.errors.length) {
    throw new Error('Playwright module must declare at least one test(...) case.');
  }
  if (sem.errors.length) throw new Error(sem.errors[0]);
  const empty = sem.tests.find(t => t.validAssertCount < 1);
  if (empty) throw new Error(`Playwright test "${empty.name}" must contain at least one non-trivial expect(...) assertion.`);
  return sem;
}

function checkActionPreservation(prev, next) {
  for (const key of FREEZE_ACTION_KEYS) {
    if (next.actions[key] < prev.actions[key]) {
      return `test "${prev.name}" dropped business action "${key}" (${prev.actions[key]} -> ${next.actions[key]})`;
    }
  }
  if (next.actions.press + next.actions.activate < prev.actions.press + prev.actions.activate) {
    return `test "${prev.name}" dropped keyboard/interaction action`;
  }
  return null;
}

function checkAssertionPreservation(prev, next) {
  if (next.validAssertCount < prev.validAssertCount) {
    return `test "${prev.name}" dropped non-trivial assertions (${prev.validAssertCount} -> ${next.validAssertCount})`;
  }
  if (next.tier3Count < prev.tier3Count) {
    return `test "${prev.name}" downgraded specific outcome assertions (${prev.tier3Count} -> ${next.tier3Count})`;
  }
  if (next.tier2PlusCount < prev.tier2PlusCount) {
    return `test "${prev.name}" downgraded value assertions (${prev.tier2PlusCount} -> ${next.tier2PlusCount})`;
  }
  if (next.afterActionValidCount < prev.afterActionValidCount || next.afterActionTier3Count < prev.afterActionTier3Count) {
    return `test "${prev.name}" dropped or weakened post-action outcome assertions`;
  }
  if (next.novelPostActionCount < prev.novelPostActionCount) {
    return `test "${prev.name}" replaced post-action outcome assertion with a duplicate pre-action check`;
  }
  if (next.afterReloadValidCount < prev.afterReloadValidCount || next.afterReloadTier3Count < prev.afterReloadTier3Count) {
    return `test "${prev.name}" dropped or weakened post-reload persistence assertions`;
  }
  return null;
}

function checkPolarityPreservation(prev, next) {
  if (next.negativeCount < prev.negativeCount || next.negativeTier3Count < prev.negativeTier3Count) {
    return `test "${prev.name}" dropped or flipped negative/guard assertions`;
  }
  if (next.disabledCount < prev.disabledCount) {
    return `test "${prev.name}" dropped or flipped disabled control guard`;
  }
  for (const [target, prior] of prev.controlStates) {
    const cur = next.controlStates.get(target);
    if (cur && (prior[0] - cur[0]) * (prior[1] - cur[1]) < 0) {
      return `test "${prev.name}" reversed control state (${target.slice(0, 100)})`;
    }
  }
  return null;
}

function compareBrowserTestPair(prev, next) {
  const missingTags = [...new Set(prev.tags)].filter(tag => !next.tags.includes(tag));
  if (missingTags.length) return `test "${prev.name}" lost coverage tags ${missingTags.join(', ')}`;
  return checkActionPreservation(prev, next)
    || checkAssertionPreservation(prev, next)
    || checkPolarityPreservation(prev, next)
    || checkSemanticExpectationPreservation(prev, next)
    || checkKeyInputPreservation(prev, next);
}

function browserMatchScore(prevTest, nextTest, prevIdx, nextIdx) {
  if (prevTest.name === nextTest.name) return 1000;
  const pTags = [...new Set(prevTest.tags)].sort().join('|');
  const nTags = [...new Set(nextTest.tags)].sort().join('|');
  if (pTags && pTags === nTags) return 500;
  const shared = prevTest.tags.filter(t => nextTest.tags.includes(t)).length;
  if (shared > 0) return 100 + shared * 20;
  return prevIdx === nextIdx ? 10 : 1;
}

function matchBrowserTests(prevTests, nextTests) {
  const used = new Set();
  const pairs = [];
  const indexedPrev = prevTests.map((t, i) => ({ t, i })).sort((a, b) => {
    const exactA = nextTests.some(n => n.name === a.t.name) ? 1 : 0;
    const exactB = nextTests.some(n => n.name === b.t.name) ? 1 : 0;
    return exactB - exactA || a.i - b.i;
  });
  for (const { t: prevTest, i: prevIdx } of indexedPrev) {
    let bestIdx = -1;
    let bestScore = -1;
    for (let j = 0; j < nextTests.length; j += 1) {
      if (used.has(j)) continue;
      const score = browserMatchScore(prevTest, nextTests[j], prevIdx, j);
      if (score > bestScore) { bestScore = score; bestIdx = j; }
    }
    if (bestIdx < 0) return { pairs, missing: prevTest };
    used.add(bestIdx);
    pairs.push([prevTest, nextTests[bestIdx]]);
  }
  return { pairs, missing: null };
}

export function findBrowserRelaxation(previousScript, nextScript) {
  const prev = extractPlaywrightSemantics(previousScript);
  const validPrev = prev.tests.filter(t => t.valid);
  if (!validPrev.length) return null;
  const next = extractPlaywrightSemantics(nextScript);
  if (next.errors.length) return next.errors[0];
  if (!next.tests.length) return 'Playwright script dropped all test cases';
  const { pairs, missing } = matchBrowserTests(validPrev, next.tests);
  if (missing) return `dropped Playwright test "${missing.name}"`;
  for (const [prevTest, nextTest] of pairs) {
    const issue = compareBrowserTestPair(prevTest, nextTest);
    if (issue) return issue;
  }
  return null;
}

export function assertNoBrowserRelaxation(previousScript, nextScript) {
  const reason = findBrowserRelaxation(previousScript, nextScript);
  if (reason) {
    throw Object.assign(
      new Error('Revised Playwright test ' + reason + '. Browser test relaxation is forbidden.'),
      { code: 'playwright_relaxation' },
    );
  }
}
