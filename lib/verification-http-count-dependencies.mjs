const staticCollection = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u;
const allRecords = /(?:返回|列出)[^。；]{0,14}(?:全部|所有)|\b(?:return|returns|list|lists) (?:all|every)\b/iu;
const createsRecord = /返回(?:所)?(?:新建|新增|创建)(?:的)?[^。；]{0,20}(?:对象|记录|资源)|\breturns? (?:a |the )?(?:(?:newly|freshly) )?(?:created|new)\b/iu;

function guaranteedStatus(request, check) {
  const groups = request.assertions?.flatMap(({ op, value }) => op === 'status' ? [[value]]
    : op === 'statusIn' && Array.isArray(value) ? [value] : []) ?? [];
  if (!groups.length) return false;
  const possible = groups.reduce((left, right) => left.filter(status => right.includes(status)));
  return possible.length > 0 && possible.every(status => Number.isInteger(status) && check(status));
}

const success = request => guaranteedStatus(request, status => status >= 200 && status < 300 && status !== 202);
const reading = step => step.type === 'request' && ['GET', 'HEAD'].includes(step.request?.method);
const requestSession = request => request.session ?? null;
function rootCount(request) {
  const matches = request.assertions?.filter(rule => rule.op === 'jsonLength' && rule.path === '$') ?? [];
  const count = matches[0]?.value;
  return matches.length === 1 && Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function dependencyClosures(steps) {
  const known = new Map();
  for (const step of steps) {
    if (typeof step?.id !== 'string' || known.has(step.id) || !Array.isArray(step.dependsOn)
      || step.dependsOn.some(id => !known.has(id))) return null;
    known.set(step.id, new Set(step.dependsOn.flatMap(id => [id, ...known.get(id)])));
  }
  return known;
}

function collectionMissingDependencies(steps, collection, ancestors) {
  const diagnostics = [], indices = new Map(steps.map((step, index) => [step.id, index]));
  const invalidInput = new Set(collection.errors?.map(item => item.status).filter(status => status === 400 || status === 422));
  let anchor;
  for (const [index, step] of steps.entries()) {
    if (step.type === 'artifact') continue;
    const request = step.request, fullRead = request?.method === 'GET' && request.path === collection.path && success(request);
    const count = fullRead ? rootCount(request) : null;
    if (count === 0) {
      anchor = { id: step.id, index, session: requestSession(request), creates: [], restart: null };
      continue;
    }
    if (!anchor) continue;
    if (step.type === 'restart') {
      if (anchor.restart || !anchor.creates.length) anchor = undefined;
      else anchor.restart = step.id;
      continue;
    }
    if (step.type !== 'request' || !request || requestSession(request) !== anchor.session) {
      anchor = undefined;
      continue;
    }
    if (request.method === 'POST' && request.path === collection.path) {
      const captures = request.captures ?? [];
      if (!captures.length && guaranteedStatus(request, status => invalidInput.has(status))) continue;
      const identity = captures.find(item => item.path === '$.id')?.name;
      const payload = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? JSON.stringify(request.body) : null;
      if (anchor.restart || !success(request) || !identity || !payload || anchor.creates.some(create => create.identity === identity || create.payload === payload)) {
        anchor = undefined;
      } else anchor.creates.push({ id: step.id, identity, payload });
      continue;
    }
    if (!reading(step)) { anchor = undefined; continue; }
    if (count !== anchor.creates.length || count === 0) continue;
    const closure = ancestors.get(step.id);
    if (anchor.restart && (!closure.has(anchor.restart)
      || !anchor.creates.some(create => ancestors.get(anchor.restart).has(create.id)))) continue;
    const inputs = [...closure, ...anchor.creates.flatMap(create => [...ancestors.get(create.id)])];
    if (inputs.some(id => indices.get(id) < anchor.index && !reading(steps[indices.get(id)]))) continue;
    const missingDependencyIds = anchor.creates.filter(create => !closure.has(create.id)).map(create => create.id);
    if (!missingDependencyIds.length) continue;
    diagnostics.push({ readerId: step.id, collectionPath: collection.path, baselineStepId: anchor.id, expectedCount: count,
      dependencyStepId: anchor.restart ?? step.id, missingDependencyIds });
  }
  return diagnostics;
}

// A full plan can already appear to have the right counts in declared order.
// Its independently executed subplans contain only dependency closures.
export function missingHttpCountDependencies(steps, { routes = [] } = {}) {
  if (!Array.isArray(steps) || !Array.isArray(routes)) return [];
  const ancestors = dependencyClosures(steps);
  if (!ancestors) return [];
  const collections = routes.filter(route => route.method === 'POST' && staticCollection.test(route.path)
    && createsRecord.test(route.response ?? '') && routes.some(read => read.method === 'GET' && read.path === route.path
      && allRecords.test(`${read.request ?? ''} ${read.response ?? ''}`)));
  return collections.flatMap(collection => collectionMissingDependencies(steps, collection, ancestors));
}
