import {
  ALL_STATUS_SET,
  OK_STATUS_SET,
  UNKNOWN,
  complementStatus,
  evalConst,
  intersectStatus,
  memberAccess,
  propName,
  statusSetOf,
} from './http-semantic-static.mjs';

const BINARY_ASSERTS = new Set([
  'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual',
  'notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
  'match', 'doesNotMatch',
]);
const EQ_ASSERTS = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual']);
const NEQ_ASSERTS = new Set(['notEqual', 'notStrictEqual', 'notDeepEqual', 'notDeepStrictEqual']);

function resolveRef(node, env, ctx) {
  return ctx.resolveRef(node, env, ctx);
}

function subjectOf(ref) {
  if (!ref) return { root: 'expr', path: '' };
  if (ref.kind === 'resp') return { root: 'resp', respId: ref.respId, path: '' };
  if (ref.kind === 'prop') return { root: 'resp', respId: ref.respId, path: ref.path.join('.') };
  if (ref.kind === 'local') return { root: 'local', path: ref.path.join('.') };
  return { root: 'expr', path: (ref.path || []).join('.') };
}

function respPropId(node, prop, env, ctx) {
  const ref = resolveRef(node, env, ctx);
  return ref?.kind === 'prop' && ref.path.length === 1 && ref.path[0] === prop ? ref.respId : null;
}

function unwrapStringCall(node) {
  return node?.type === 'CallExpression' && node.callee?.name === 'String' && node.arguments.length === 1
    ? node.arguments[0] : null;
}

function compareStatusOp(op, num, flipped = false) {
  const realOp = flipped ? ({ '<': '>', '<=': '>=', '>': '<', '>=': '<=' }[op] ?? op) : op;
  const fns = {
    '===': s => s === num, '==': s => s === num, '!==': s => s !== num, '!=': s => s !== num,
    '<': s => s < num, '<=': s => s <= num, '>': s => s > num, '>=': s => s >= num,
  };
  return fns[realOp] ? statusSetOf(fns[realOp]) : null;
}

function isMathFloorDiv100(call, env) {
  if (call?.type !== 'CallExpression') return null;
  const access = memberAccess(call.callee);
  if (!access || access.object !== 'Math' || access.property !== 'floor') return null;
  const div = call.arguments[0];
  if (div?.type !== 'BinaryExpression' || div.operator !== '/') return null;
  return evalConst(div.right, env.consts) === 100 ? div.left : null;
}

function statusFromFloorDiv(node, env, ctx) {
  if (node.operator !== '===' && node.operator !== '==') return null;
  const numerator = isMathFloorDiv100(node.left, env);
  if (!numerator) return null;
  const sid = respPropId(numerator, 'status', env, ctx);
  const quotient = evalConst(node.right, env.consts);
  if (sid !== null && typeof quotient === 'number') {
    return { respId: sid, set: statusSetOf(s => Math.floor(s / 100) === quotient) };
  }
  return null;
}

function statusFromOkBinary(node, env, ctx) {
  if (!['===', '==', '!==', '!='].includes(node.operator)) return null;
  const leftOk = respPropId(node.left, 'ok', env, ctx);
  const okId = leftOk ?? respPropId(node.right, 'ok', env, ctx);
  if (okId === null) return null;
  const b = evalConst(leftOk !== null ? node.right : node.left, env.consts);
  if (typeof b !== 'boolean') return null;
  const wantOk = (node.operator === '===' || node.operator === '==') ? b : !b;
  return { respId: okId, set: wantOk ? new Set(OK_STATUS_SET) : complementStatus(OK_STATUS_SET) };
}

function statusFromBinary(node, env, ctx) {
  const leftStatus = respPropId(node.left, 'status', env, ctx);
  if (leftStatus !== null) {
    const n = evalConst(node.right, env.consts);
    if (typeof n === 'number') return { respId: leftStatus, set: compareStatusOp(node.operator, n, false) };
  }
  const rightStatus = respPropId(node.right, 'status', env, ctx);
  if (rightStatus !== null) {
    const n = evalConst(node.left, env.consts);
    if (typeof n === 'number') return { respId: rightStatus, set: compareStatusOp(node.operator, n, true) };
  }
  if (node.left?.type === 'UnaryExpression' && node.left.operator === 'typeof') {
    const sid = respPropId(node.left.argument, 'status', env, ctx);
    if (sid !== null) return { respId: sid, set: new Set(ALL_STATUS_SET) };
  }
  return statusFromOkBinary(node, env, ctx) || statusFromFloorDiv(node, env, ctx);
}

function statusFromMembershipCall(node, env, ctx) {
  const sid = respPropId(node.arguments[0], 'status', env, ctx);
  if (sid === null) return null;
  const col = evalConst(node.callee.object, env.consts);
  const items = Array.isArray(col) ? col : col instanceof Set ? [...col] : null;
  if (items && items.every(x => typeof x === 'number')) {
    return { respId: sid, set: new Set(items.filter(s => ALL_STATUS_SET.has(s))) };
  }
  return null;
}

function statusFromRegexOrPrefix(method, node, env, ctx) {
  if (method === 'test') {
    const re = evalConst(node.callee.object, env.consts);
    const sid = respPropId(unwrapStringCall(node.arguments[0]) ?? node.arguments[0], 'status', env, ctx);
    if (re instanceof RegExp && sid !== null) return { respId: sid, set: statusSetOf(s => re.test(String(s))) };
    return null;
  }
  if (method === 'startsWith') {
    const inner = unwrapStringCall(node.callee.object);
    const sid = inner ? respPropId(inner, 'status', env, ctx) : null;
    const prefix = evalConst(node.arguments[0], env.consts);
    if (sid !== null && typeof prefix === 'string') return { respId: sid, set: statusSetOf(s => String(s).startsWith(prefix)) };
  }
  return null;
}

function statusFromCall(node, env, ctx) {
  if (node.callee?.type === 'Identifier' && node.callee.name === 'Boolean' && node.arguments.length === 1) {
    return extractStatusConstraint(node.arguments[0], env, ctx);
  }
  if (node.callee?.type !== 'MemberExpression' || node.arguments.length !== 1) return null;
  const method = propName(node.callee.property, node.callee.computed);
  if (method === 'includes' || method === 'has') return statusFromMembershipCall(node, env, ctx);
  return statusFromRegexOrPrefix(method, node, env, ctx);
}

function statusFromLogical(node, env, ctx) {
  const left = extractStatusConstraint(node.left, env, ctx);
  const right = extractStatusConstraint(node.right, env, ctx);
  if (!left || !right || left.respId !== right.respId) return null;
  const set = node.operator === '&&' ? intersectStatus(left.set, right.set) : new Set([...left.set, ...right.set]);
  return { respId: left.respId, set };
}

function extractStatusConstraint(node, env, ctx) {
  if (!node) return null;
  const okId = respPropId(node, 'ok', env, ctx);
  if (okId !== null) return { respId: okId, set: new Set(OK_STATUS_SET) };
  const sid = respPropId(node, 'status', env, ctx);
  if (sid !== null) return { respId: sid, set: new Set(ALL_STATUS_SET) };
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    const inner = extractStatusConstraint(node.argument, env, ctx);
    return inner ? { respId: inner.respId, set: complementStatus(inner.set) } : null;
  }
  if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||')) {
    return statusFromLogical(node, env, ctx);
  }
  if (node.type === 'BinaryExpression') return statusFromBinary(node, env, ctx);
  if (node.type === 'CallExpression') return statusFromCall(node, env, ctx);
  return null;
}

function recordStatusOnReq(respId, set, ctx) {
  const req = ctx.requests.find(r => r.id === respId);
  if (!req || !set) return;
  req.statusSet = intersectStatus(req.statusSet, set);
  req.hasStatusCheck = true;
}

function recordConstEqCheck(dynNode, val, negated, env, ctx) {
  if (dynNode.type === 'UnaryExpression' && dynNode.operator === 'typeof' && typeof val === 'string' && !negated) {
    ctx.checks.push({ kind: 'type', subject: subjectOf(resolveRef(dynNode.argument, env, ctx)), typeName: val });
    return;
  }
  const subj = subjectOf(resolveRef(dynNode, env, ctx));
  ctx.checks.push(negated && (val === null || val === undefined)
    ? { kind: 'not_nullish', subject: subj }
    : { kind: negated ? 'neq' : 'eq', subject: subj, value: val });
}

function recordEqCheck(leftNode, rightNode, negated, env, ctx) {
  const leftVal = evalConst(leftNode, env.consts);
  const rightVal = evalConst(rightNode, env.consts);
  if (leftVal !== UNKNOWN && rightVal !== UNKNOWN) return;
  if (leftVal !== UNKNOWN) { recordConstEqCheck(rightNode, leftVal, negated, env, ctx); return; }
  if (rightVal !== UNKNOWN) { recordConstEqCheck(leftNode, rightVal, negated, env, ctx); return; }
  const pair = [subjectOf(resolveRef(leftNode, env, ctx)), subjectOf(resolveRef(rightNode, env, ctx))]
    .sort((a, b) => (a.root + ':' + a.path).localeCompare(b.root + ':' + b.path));
  ctx.checks.push({ kind: negated ? 'neq_expr' : 'eq_expr', subjects: pair });
}

function normalizeBinaryOk(node, env, ctx) {
  const op = node.operator;
  if (op === '===' || op === '==') return { kind: 'binary_eq', left: node.left, right: node.right, negated: false };
  if (op === '!==' || op === '!=') return { kind: 'binary_eq', left: node.left, right: node.right, negated: true };
  if (!['<', '<=', '>', '>='].includes(op)) return null;
  const lv = evalConst(node.left, env.consts);
  const rv = evalConst(node.right, env.consts);
  if (typeof rv === 'number' && lv === UNKNOWN) return { kind: 'cmp', subject: subjectOf(resolveRef(node.left, env, ctx)), op, value: rv };
  if (typeof lv === 'number' && rv === UNKNOWN) {
    const flip = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' }[op];
    return { kind: 'cmp', subject: subjectOf(resolveRef(node.right, env, ctx)), op: flip, value: lv };
  }
  return null;
}

function negateNormalizedCheck(inner, argNode, env, ctx) {
  if (!inner) return null;
  if (inner.kind === 'binary_eq') return { ...inner, negated: !inner.negated };
  if (inner.kind === 'match') return { ...inner, kind: 'not_match' };
  if (inner.kind === 'includes') return { ...inner, kind: 'not_includes' };
  if (inner.kind === 'truthy') return { kind: 'falsy', subject: inner.subject };
  if (inner.kind === 'falsy') return { kind: 'truthy', subject: inner.subject };
  if (inner.kind === 'cmp') return { ...inner, op: { '<': '>=', '<=': '>', '>': '<=', '>=': '<' }[inner.op] };
  return { kind: 'falsy', subject: subjectOf(resolveRef(argNode, env, ctx)) };
}

function normalizeMemberOkCall(prop, node, env, ctx) {
  if (node.callee.object?.name === 'Array' && prop === 'isArray' && node.arguments.length === 1) {
    return { kind: 'type', subject: subjectOf(resolveRef(node.arguments[0], env, ctx)), typeName: 'array' };
  }
  if (prop === 'test' && node.arguments.length === 1) {
    const re = evalConst(node.callee.object, env.consts);
    if (re instanceof RegExp) return { kind: 'match', subject: subjectOf(resolveRef(node.arguments[0], env, ctx)), pattern: re.source, flags: re.flags };
  }
  if (prop === 'includes' && node.arguments.length === 1) {
    const needle = evalConst(node.arguments[0], env.consts);
    return { kind: 'includes', subject: subjectOf(resolveRef(node.callee.object, env, ctx)), needle: needle === UNKNOWN ? null : needle };
  }
  if (['some', 'every', 'find'].includes(prop)) return { kind: 'predicate', subject: subjectOf(resolveRef(node.callee.object, env, ctx)), method: prop };
  return { kind: 'truthy', subject: subjectOf(resolveRef(node, env, ctx)) };
}

function normalizeOkCall(node, env, ctx) {
  if (node.callee?.type === 'Identifier' && node.callee.name === 'Boolean' && node.arguments.length === 1) {
    return normalizeOkExpr(node.arguments[0], env, ctx);
  }
  if (node.callee?.type !== 'MemberExpression') return { kind: 'truthy', subject: subjectOf(resolveRef(node, env, ctx)) };
  return normalizeMemberOkCall(propName(node.callee.property, node.callee.computed), node, env, ctx);
}

function normalizeOkExpr(node, env, ctx) {
  if (!node) return null;
  if (node.type === 'BinaryExpression') return normalizeBinaryOk(node, env, ctx) ?? { kind: 'truthy', subject: subjectOf(resolveRef(node, env, ctx)) };
  if (node.type === 'UnaryExpression' && node.operator === '!') return negateNormalizedCheck(normalizeOkExpr(node.argument, env, ctx), node.argument, env, ctx);
  if (node.type === 'LogicalExpression' && node.operator === '||') {
    return { kind: 'or', branches: [normalizeOkExpr(node.left, env, ctx), normalizeOkExpr(node.right, env, ctx)].filter(Boolean) };
  }
  if (node.type === 'CallExpression') return normalizeOkCall(node, env, ctx);
  return { kind: 'truthy', subject: subjectOf(resolveRef(node, env, ctx)) };
}

function recordOkConjunct(expr, env, ctx) {
  if (expr?.type === 'LogicalExpression' && expr.operator === '&&') {
    recordOkConjunct(expr.left, env, ctx);
    recordOkConjunct(expr.right, env, ctx);
    return;
  }
  const status = extractStatusConstraint(expr, env, ctx);
  if (status?.set) { recordStatusOnReq(status.respId, status.set, ctx); return; }
  const check = normalizeOkExpr(expr, env, ctx);
  if (!check) return;
  if (check.kind === 'binary_eq') recordEqCheck(check.left, check.right, check.negated, env, ctx);
  else ctx.checks.push(check);
}

function sameSourceSlice(a, b, code) {
  const left = code.slice(a.start, a.end).replace(/\s+/gu, '');
  const right = code.slice(b.start, b.end).replace(/\s+/gu, '');
  return left === right && !left.includes('(');
}

function isUnaryTautology(arg, consts, code) {
  if (evalConst(arg, consts) !== UNKNOWN) return true;
  if (arg.type === 'BinaryExpression' && ['===', '==', '<=', '>='].includes(arg.operator) && sameSourceSlice(arg.left, arg.right, code)) return true;
  if (arg.type === 'LogicalExpression' && arg.operator === '||') {
    const lv = evalConst(arg.left, consts);
    const rv = evalConst(arg.right, consts);
    return (lv !== UNKNOWN && Boolean(lv)) || (rv !== UNKNOWN && Boolean(rv));
  }
  return false;
}

function isTautologicalAssert(method, args, consts, code) {
  if (method === 'ok' && args.length >= 1) return isUnaryTautology(args[0], consts, code);
  if (BINARY_ASSERTS.has(method) && args.length >= 2) {
    if (evalConst(args[0], consts) !== UNKNOWN && evalConst(args[1], consts) !== UNKNOWN) return true;
    return sameSourceSlice(args[0], args[1], code);
  }
  return false;
}

function handleMatchAssertion(method, args, env, ctx) {
  const re = evalConst(args[1], env.consts);
  const sid = respPropId(unwrapStringCall(args[0]) ?? args[0], 'status', env, ctx);
  if (re instanceof RegExp && sid !== null) {
    const set = statusSetOf(s => re.test(String(s)));
    recordStatusOnReq(sid, method === 'match' ? set : complementStatus(set), ctx);
    return;
  }
  ctx.checks.push({
    kind: method === 'match' ? 'match' : 'not_match',
    subject: subjectOf(resolveRef(args[0], env, ctx)),
    pattern: re instanceof RegExp ? re.source : '',
    flags: re instanceof RegExp ? re.flags : '',
  });
}

export function handleAssertionCall(method, args, env, ctx) {
  if (isTautologicalAssert(method, args, env.consts, ctx.code)) { ctx.hasTautology = true; return; }
  ctx.assertCount += 1;
  if (method === 'ok') { if (args.length >= 1) recordOkConjunct(args[0], env, ctx); return; }
  if ((EQ_ASSERTS.has(method) || NEQ_ASSERTS.has(method)) && args.length >= 2) {
    const negated = NEQ_ASSERTS.has(method);
    const status = statusFromBinary({ type: 'BinaryExpression', operator: negated ? '!==' : '===', left: args[0], right: args[1] }, env, ctx);
    if (status?.set) recordStatusOnReq(status.respId, status.set, ctx);
    else recordEqCheck(args[0], args[1], negated, env, ctx);
    return;
  }
  if ((method === 'match' || method === 'doesNotMatch') && args.length >= 2) {
    handleMatchAssertion(method, args, env, ctx);
    return;
  }
  ctx.checks.push({ kind: method });
}
