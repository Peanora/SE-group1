import {
  extractHttpSemantics,
  formatStatusSet,
  isStatusSubset,
  statusWitness,
} from './http-semantic-extract.mjs';
import {
  compareAuthHeaders,
  compareBodyProfiles,
  extractFeedbackRouteAuthorizations,
  isRouteCorrectionAuthorized,
} from './http-intent-policy.mjs';

export { extractHttpSemantics };

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const READ_METHODS = new Set(['GET', 'HEAD']);
const STRONG_TRUTHY_KINDS = new Set(['truthy', 'not_nullish', 'eq', 'eq_expr', 'match', 'includes', 'type', 'predicate', 'cmp']);

function deepEqualValues(a, b) {
  if (Object.is(a, b)) return true;
  if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags;
  if (typeof a !== typeof b || !a || !b || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqualValues(v, b[i]));
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && deepEqualValues(a[k], b[k]));
}

function sameSubject(a, b, reqMap) {
  if (!a || !b || a.root !== b.root || a.path !== b.path) return false;
  if (reqMap && a.root === 'resp' && a.respId != null && b.respId != null) {
    return reqMap.get(a.respId) === b.respId;
  }
  return true;
}

function sameSubjectPair(prevPair, nextPair, reqMap) {
  if (!prevPair || !nextPair || prevPair.length !== 2 || nextPair.length !== 2) return false;
  return (sameSubject(prevPair[0], nextPair[0], reqMap) && sameSubject(prevPair[1], nextPair[1], reqMap))
    || (sameSubject(prevPair[0], nextPair[1], reqMap) && sameSubject(prevPair[1], nextPair[0], reqMap));
}

function strongerRespSubject(prevSubj, nextSubj, reqMap) {
  if (sameSubject(prevSubj, nextSubj, reqMap)) return true;
  if (prevSubj?.root !== 'resp' || nextSubj?.root !== 'resp') return false;
  if (!['', 'body', 'json', 'text'].includes(prevSubj.path)) return false;
  if (reqMap && prevSubj.respId != null && nextSubj.respId != null) {
    return reqMap.get(prevSubj.respId) === nextSubj.respId;
  }
  return true;
}

function evalCmp(op, actual, bound) {
  const fns = { '>': actual > bound, '>=': actual >= bound, '<': actual < bound, '<=': actual <= bound };
  return Boolean(fns[op]);
}

function cmpImplies(next, prev) {
  if (prev.op === '>') return (next.op === '>' && next.value >= prev.value) || (next.op === '>=' && next.value > prev.value);
  if (prev.op === '>=') return (next.op === '>=' || next.op === '>') && next.value >= prev.value;
  if (prev.op === '<') return (next.op === '<' && next.value <= prev.value) || (next.op === '<=' && next.value < prev.value);
  if (prev.op === '<=') return (next.op === '<=' || next.op === '<') && next.value <= prev.value;
  return false;
}

function valueMatchesType(val, typeName) {
  return typeName === 'array' ? Array.isArray(val) : typeof val === typeName;
}

function satisfiesEqOrNeq(prev, next, reqMap) {
  if (prev.kind === 'eq') {
    if (next.kind === 'eq' && sameSubject(prev.subject, next.subject, reqMap)) return deepEqualValues(prev.value, next.value);
    return prev.value === false && next.kind === 'falsy' && sameSubject(prev.subject, next.subject, reqMap);
  }
  if (prev.kind === 'eq_expr') {
    if (next.kind === 'eq_expr') return sameSubjectPair(prev.subjects, next.subjects, reqMap);
    return next.kind === 'eq' && prev.subjects.some(s => sameSubject(s, next.subject, reqMap));
  }
  if (prev.kind === 'neq') {
    if (!sameSubject(prev.subject, next.subject, reqMap)) return false;
    return next.kind === 'neq' ? deepEqualValues(prev.value, next.value)
      : (next.kind === 'eq' && !deepEqualValues(prev.value, next.value));
  }
  return next.kind === 'neq_expr' && sameSubjectPair(prev.subjects, next.subjects, reqMap);
}

function satisfiesRegexCheck(prev, next) {
  if (next.kind === prev.kind) return prev.pattern === next.pattern && prev.flags === next.flags;
  if (next.kind !== 'eq' || typeof next.value !== 'string' || !prev.pattern) return false;
  const matched = new RegExp(prev.pattern, prev.flags).test(next.value);
  return prev.kind === 'match' ? matched : !matched;
}

function satisfiesIncludesCheck(prev, next) {
  if (next.kind === prev.kind) return prev.needle === null || deepEqualValues(prev.needle, next.needle);
  if (next.kind !== 'eq' || prev.needle === null) return false;
  const has = typeof next.value === 'string'
    ? next.value.includes(String(prev.needle))
    : (Array.isArray(next.value) && next.value.some(v => deepEqualValues(v, prev.needle)));
  return prev.kind === 'includes' ? has : !has;
}

function sameRespOwner(prevSubj, nextSubj, reqMap) {
  if (!reqMap || prevSubj?.root !== 'resp') return true;
  if (prevSubj.respId == null || nextSubj?.respId == null) return true;
  return reqMap.get(prevSubj.respId) === nextSubj.respId;
}

function satisfiesTypeCheck(prev, next, reqMap) {
  if (!sameSubject(prev.subject, next.subject, reqMap)) {
    return prev.typeName === 'array'
      && sameRespOwner(prev.subject, next.subject, reqMap)
      && next.subject?.root === prev.subject?.root
      && next.subject?.path === prev.subject?.path + '.length';
  }
  if (next.kind === 'type') return prev.typeName === next.typeName;
  if (next.kind === 'eq') return valueMatchesType(next.value, prev.typeName);
  return prev.typeName === 'array' && ['predicate', 'includes'].includes(next.kind);
}

function satisfiesTruthyCheck(prev, next, reqMap) {
  if (!strongerRespSubject(prev.subject, next.subject, reqMap)) return false;
  if (next.kind === 'falsy' || (next.kind === 'eq' && !next.value)) return false;
  return STRONG_TRUTHY_KINDS.has(next.kind);
}

function satisfiesCmpCheck(prev, next, reqMap) {
  if (!sameSubject(prev.subject, next.subject, reqMap)) return false;
  if (next.kind === 'eq' && typeof next.value === 'number') return evalCmp(prev.op, next.value, prev.value);
  return next.kind === 'cmp' && cmpImplies(next, prev);
}

function satisfiesPredicateCheck(prev, next, reqMap) {
  if (!sameSubject(prev.subject, next.subject, reqMap)) return false;
  if (next.kind === 'predicate') return prev.method === 'every' ? next.method === 'every' : true;
  return next.kind === 'includes' || (next.kind === 'eq' && Array.isArray(next.value) && next.value.length > 0);
}

const CHECK_HANDLERS = {
  eq: satisfiesEqOrNeq,
  eq_expr: satisfiesEqOrNeq,
  neq: satisfiesEqOrNeq,
  neq_expr: satisfiesEqOrNeq,
  cmp: satisfiesCmpCheck,
  match: (p, n, m) => sameSubject(p.subject, n.subject, m) && satisfiesRegexCheck(p, n),
  not_match: (p, n, m) => sameSubject(p.subject, n.subject, m) && satisfiesRegexCheck(p, n),
  includes: (p, n, m) => sameSubject(p.subject, n.subject, m) && satisfiesIncludesCheck(p, n),
  not_includes: (p, n, m) => sameSubject(p.subject, n.subject, m) && satisfiesIncludesCheck(p, n),
  predicate: satisfiesPredicateCheck,
  type: satisfiesTypeCheck,
  falsy: (p, n, m) => sameSubject(p.subject, n.subject, m) && (n.kind === 'falsy' || (n.kind === 'eq' && !n.value)),
  truthy: satisfiesTruthyCheck,
  not_nullish: satisfiesTruthyCheck,
  or: (p, n, m) => (n.kind === 'or'
    ? n.branches.every(nb => p.branches.some(pb => satisfiesHttpCheck(pb, nb, m)))
    : p.branches.some(pb => satisfiesHttpCheck(pb, n, m))),
};

function satisfiesHttpCheck(prev, next, reqMap = null) {
  const fn = CHECK_HANDLERS[prev.kind];
  return fn ? fn(prev, next, reqMap) : prev.kind === next.kind;
}

function collectCheckRespIds(check, ids = new Set()) {
  if (!check) return ids;
  if (check.subject?.root === 'resp' && check.subject.respId != null) ids.add(check.subject.respId);
  for (const s of check.subjects || []) {
    if (s?.root === 'resp' && s.respId != null) ids.add(s.respId);
  }
  for (const b of check.branches || []) collectCheckRespIds(b, ids);
  return ids;
}

function partitionChecks(checks) {
  const byReq = new Map();
  const shared = [];
  for (const check of checks || []) {
    const ids = collectCheckRespIds(check);
    if (ids.size === 1) {
      const [id] = ids;
      if (!byReq.has(id)) byReq.set(id, []);
      byReq.get(id).push(check);
    } else {
      shared.push(check);
    }
  }
  return { byReq, shared };
}

function bipartiteMatch(leftItems, rightItems, edgeFn) {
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
  const pairs = [];
  for (let v = 0; v < rightItems.length; v += 1) {
    if (rightOwner[v] !== -1) pairs.push([leftItems[rightOwner[v]], rightItems[v]]);
  }
  return { unmatched, pairs };
}

function routesCompatible(prevTest, prevReq, nextReq, routeAuth) {
  if (prevReq.pathKind === 'api' && nextReq.pathKind === 'trivial') return false;
  if (!prevReq.canonicalPath || prevReq.canonicalPath === ':dynamic') return true;
  if (prevReq.canonicalPath === nextReq.canonicalPath) return true;
  return isRouteCorrectionAuthorized(prevTest, prevReq, nextReq, routeAuth);
}

function bodyCompatible(prevReq, nextReq) {
  if (READ_METHODS.has(prevReq.method)) return true;
  if (prevReq.hasBody && WRITE_METHODS.has(prevReq.method) && !nextReq.hasBody) return false;
  if (prevReq.hasBody && nextReq.hasBody) return compareBodyProfiles(prevReq, nextReq) === null;
  return true;
}

function boundChecksSatisfied(prevReq, nextReq, ctx) {
  const prevChecks = ctx.prevByReq.get(prevReq.id) ?? [];
  if (!prevChecks.length) return true;
  const nextChecks = ctx.nextByReq.get(nextReq.id) ?? [];
  const localMap = new Map([[prevReq.id, nextReq.id]]);
  return bipartiteMatch(prevChecks, nextChecks, (p, n) => satisfiesHttpCheck(p, n, localMap)).unmatched.length === 0;
}

function satisfiesRequest(prevReq, nextReq, ctx) {
  if (prevReq.sqliteFault !== nextReq.sqliteFault) return false;
  if (prevReq.method !== 'UNKNOWN' && nextReq.method !== prevReq.method) return false;
  if (!routesCompatible(ctx.prevTest, prevReq, nextReq, ctx.routeAuth)) return false;
  if ((nextReq.restartEpoch ?? 0) < (prevReq.restartEpoch ?? 0)) return false;
  if (!bodyCompatible(prevReq, nextReq)) return false;
  if (compareAuthHeaders(prevReq, nextReq)) return false;
  if (prevReq.statusSet && !(nextReq.statusSet && isStatusSubset(nextReq.statusSet, prevReq.statusSet))) return false;
  return boundChecksSatisfied(prevReq, nextReq, ctx);
}

function describeCheck(check) {
  const target = check.subject?.path || check.subject?.root || 'result';
  if (check.kind === 'eq') return `${target} === ${JSON.stringify(check.value)}`;
  if (check.kind === 'neq') return `${target} !== ${JSON.stringify(check.value)}`;
  if (check.kind === 'cmp') return `${target} ${check.op} ${check.value}`;
  if (check.kind === 'match') return `${target} matches /${check.pattern}/${check.flags}`;
  if (check.kind === 'type') return `${target} is ${check.typeName}`;
  return `${check.kind}(${target})`;
}

function reqLabel(req) {
  const route = req.canonicalPath || req.pathPattern || '';
  return route ? `${req.method} ${route}` : req.method;
}

function describeStatusOrCheckFailure(prevReq, candidates, ctx) {
  if (prevReq.statusSet) {
    const statusOk = candidates.filter(r => r.statusSet && isStatusSubset(r.statusSet, prevReq.statusSet));
    if (!statusOk.length) {
      const withStatus = candidates.find(r => r.statusSet);
      if (!withStatus) return `dropped status assertion ${formatStatusSet(prevReq.statusSet)} on ${reqLabel(prevReq)}`;
      const witness = statusWitness(withStatus.statusSet, prevReq.statusSet);
      return `relaxed ${reqLabel(prevReq)} status check from ${formatStatusSet(prevReq.statusSet)} to ${formatStatusSet(withStatus.statusSet)}`
        + (witness !== null ? ` (now accepts ${witness})` : '');
    }
    candidates = statusOk;
  }
  const prevChecks = ctx.prevByReq.get(prevReq.id) ?? [];
  const sampleNext = candidates[0];
  if (prevChecks.length && sampleNext) {
    const nextChecks = ctx.nextByReq.get(sampleNext.id) ?? [];
    const localMap = new Map([[prevReq.id, sampleNext.id]]);
    const bad = bipartiteMatch(prevChecks, nextChecks, (p, n) => satisfiesHttpCheck(p, n, localMap)).unmatched;
    if (bad.length) return `weakened or dropped result assertion (${describeCheck(bad[0])}) on ${reqLabel(prevReq)}`;
  }
  return `altered ${reqLabel(prevReq)} request semantics`;
}

function describeBodyOrAuthFailure(prevReq, candidates, ctx) {
  let active = candidates;
  if (!READ_METHODS.has(prevReq.method) && prevReq.hasBody) {
    if (WRITE_METHODS.has(prevReq.method)) {
      const withBody = active.filter(r => r.hasBody);
      if (!withBody.length) return `dropped request body on ${reqLabel(prevReq)}`;
      active = withBody;
    }
    const withBody = active.filter(r => r.hasBody);
    if (withBody.length) {
      const sameInput = withBody.filter(r => compareBodyProfiles(prevReq, r) === null);
      if (!sameInput.length) return `altered ${reqLabel(prevReq)} input partition (${compareBodyProfiles(prevReq, withBody[0])})`;
      active = sameInput;
    }
  }
  const sameAuth = active.filter(r => !compareAuthHeaders(prevReq, r));
  if (!sameAuth.length) return `${compareAuthHeaders(prevReq, active[0])} on ${reqLabel(prevReq)}`;
  return describeStatusOrCheckFailure(prevReq, sameAuth, ctx);
}

function describeUnmatchedRequest(prevReq, nextRequests, ctx) {
  const sameMethod = nextRequests.filter(r => prevReq.method === 'UNKNOWN' || r.method === prevReq.method);
  if (!sameMethod.length) return `lost ${reqLabel(prevReq)} request`;
  const nonTrivial = prevReq.pathKind === 'api' ? sameMethod.filter(r => r.pathKind !== 'trivial') : sameMethod;
  if (!nonTrivial.length) return `downgraded ${reqLabel(prevReq)} API route to trivial endpoint`;
  const sameRoute = nonTrivial.filter(r => routesCompatible(ctx.prevTest, prevReq, r, ctx.routeAuth));
  if (!sameRoute.length) {
    const nextRoute = nonTrivial[0].canonicalPath || nonTrivial[0].pathPattern || 'unknown';
    return `changed ${prevReq.method} route from ${prevReq.canonicalPath || prevReq.pathPattern} to ${nextRoute}`;
  }
  const afterRestart = sameRoute.filter(r => (r.restartEpoch ?? 0) >= (prevReq.restartEpoch ?? 0));
  if (!afterRestart.length) return `moved ${reqLabel(prevReq)} before restartApp()`;
  const sameFault = afterRestart.filter(r => r.sqliteFault === prevReq.sqliteFault);
  if (!sameFault.length) return 'changed sqliteFault for ' + reqLabel(prevReq);
  return describeBodyOrAuthFailure(prevReq, sameFault, ctx);
}

function compareTestPair(prevTest, nextTest, routeAuth) {
  if (nextTest.lifecycle.restartApp < prevTest.lifecycle.restartApp) {
    return `test "${prevTest.name}" dropped restartApp() persistence check`;
  }
  const prevPart = partitionChecks(prevTest.checks);
  const nextPart = partitionChecks(nextTest.checks);
  const ctx = { prevTest, routeAuth, prevByReq: prevPart.byReq, nextByReq: nextPart.byReq };
  const reqMatch = bipartiteMatch(prevTest.requests, nextTest.requests, (p, n) => satisfiesRequest(p, n, ctx));
  if (reqMatch.unmatched.length) {
    return `test "${prevTest.name}" ${describeUnmatchedRequest(reqMatch.unmatched[0], nextTest.requests, ctx)}`;
  }
  const reqMap = new Map(reqMatch.pairs.map(([p, n]) => [p.id, n.id]));
  const sharedMatch = bipartiteMatch(prevPart.shared, nextTest.checks, (p, n) => satisfiesHttpCheck(p, n, reqMap));
  if (sharedMatch.unmatched.length) {
    return `test "${prevTest.name}" weakened or dropped result assertion (${describeCheck(sharedMatch.unmatched[0])})`;
  }
  return null;
}

function testMatchScore(prevTest, nextTest, prevIdx, nextIdx) {
  if (prevTest.name === nextTest.name) return 1000;
  const pTags = [...new Set(prevTest.tags)].sort().join('|');
  const nTags = [...new Set(nextTest.tags)].sort().join('|');
  if (pTags && pTags === nTags) return 500;
  const shared = prevTest.tags.filter(t => nextTest.tags.includes(t)).length;
  if (shared > 0) return 100 + shared * 20;
  return prevIdx === nextIdx ? 10 : 1;
}

function matchTests(prevTests, nextTests) {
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
      const score = testMatchScore(prevTest, nextTests[j], prevIdx, j);
      if (score > bestScore) { bestScore = score; bestIdx = j; }
    }
    if (bestIdx < 0) return { pairs, missing: prevTest };
    used.add(bestIdx);
    pairs.push([prevTest, nextTests[bestIdx]]);
  }
  return { pairs, missing: null };
}

export function findHttpRelaxation(previousScript, nextScript, options = {}) {
  const prev = extractHttpSemantics(previousScript);
  if (!prev.ok) return null;
  const validPrev = prev.tests.filter(t => t.valid);
  if (!validPrev.length) return null;
  const next = extractHttpSemantics(nextScript);
  if (!next.ok) return 'failed to parse revised HTTP script: ' + next.error;
  const { pairs, missing } = matchTests(validPrev, next.tests);
  if (missing) return `dropped valid test "${missing.name}"`;
  const routeAuth = extractFeedbackRouteAuthorizations(options?.feedback);
  for (const [prevTest, nextTest] of pairs) {
    const issue = compareTestPair(prevTest, nextTest, routeAuth);
    if (issue) return issue;
  }
  return null;
}
