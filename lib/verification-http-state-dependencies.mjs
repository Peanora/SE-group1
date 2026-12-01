const staticCollection = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u;
const variableName = /^[A-Za-z][A-Za-z0-9_]{0,31}$/u;
const writes = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const supportedField = 'status';
const session = request => request.session ?? null;

function guaranteesStatus(request, test) {
  const groups = (request.assertions ?? []).flatMap(({ op, value }) => op === 'status' ? [[value]]
    : op === 'statusIn' && Array.isArray(value) ? [value] : []);
  if (!groups.length) return false;
  const possible = groups.reduce((left, right) => left.filter(status => right.includes(status)));
  return possible.length > 0 && possible.every(status => Number.isInteger(status) && test(status));
}

const succeeds = request => guaranteesStatus(request, status => status >= 200 && status < 300 && status !== 202);
const isState = value => value === null || typeof value === 'boolean' || Number.isFinite(value)
  || typeof value === 'string' && value.length > 0 && value.length <= 64 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);

function exactState(request, path) {
  const checks = (request.assertions ?? []).filter(check => check.op === 'jsonEquals' && check.path === path);
  return checks.length === 1 && isState(checks[0].value) ? checks[0] : null;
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

function changesCollection(request, collection) {
  if (!writes.has(request?.method) || typeof request.path !== 'string') return false;
  const pathname = request.path.split('?', 1)[0];
  return pathname === collection || pathname.startsWith(`${collection}/`);
}

/**
 * An indexed restart read can identify the only record when the approved
 * scenario starts with an empty collection, creates one captured record and
 * explicitly writes and confirms the exact state before the restart.
 */
export function missingHttpStateDependencies(steps, { routes = [] } = {}) {
  if (!Array.isArray(steps) || !Array.isArray(routes)) return [];
  const ancestors = dependencyClosures(steps);
  if (!ancestors) return [];
  const diagnostics = [];
  for (const [index, reader] of steps.entries()) {
    const read = reader.type === 'request' ? reader.request : null;
    if (read?.method !== 'GET' || typeof read.path !== 'string' || !staticCollection.test(read.path) || !succeeds(read)) continue;
    const collection = read.path;
    if (!routes.some(route => route?.method === 'GET' && route.path === collection)) continue;
    const post = routes.find(route => route?.method === 'POST' && route.path === collection);
    if (!post) continue;
    const expected = exactState(read, `$[0].${supportedField}`);
    if (!expected) continue;
    const prefix = steps.slice(0, index);
    const anchorIndex = prefix.findLastIndex(step => step.type === 'request' && step.request?.method === 'GET'
      && step.request.path === collection && session(step.request) === session(read) && succeeds(step.request)
      && step.request.assertions?.some(check => check.op === 'jsonLength' && check.path === '$' && check.value === 0));
    if (anchorIndex < 0) continue;
    const window = prefix.slice(anchorIndex + 1);
    if (window.some(step => step.type === 'concurrent' && step.requests?.some(request => changesCollection(request, collection)))) continue;
    const permittedRejections = new Set((post.errors ?? []).filter(error => error.status === 400 || error.status === 422).map(error => error.status));
    const mutations = window.filter(step => step.type === 'request' && changesCollection(step.request, collection)
      && !(step.request.method === 'POST' && step.request.path === collection && session(step.request) === session(read)
        && !step.request.captures?.length && guaranteesStatus(step.request, status => permittedRejections.has(status))));
    if (mutations.length !== 2) continue;
    const [creation, writer] = mutations, create = creation.request, write = writer.request;
    if (create.method !== 'POST' || create.path !== collection || !succeeds(create) || session(create) !== session(read)
      || !['PATCH', 'PUT'].includes(write.method) || !succeeds(write) || session(write) !== session(read)) continue;
    const captures = (create.captures ?? []).filter(capture => capture.path === '$.id');
    if (captures.length !== 1 || typeof captures[0].name !== 'string' || !variableName.test(captures[0].name)
      || write.path !== collection + '/${' + captures[0].name + '}') continue;
    if (!routes.some(route => route?.method === write.method && typeof route.path === 'string' && route.path.startsWith(collection + '/:')
      && /^[A-Za-z][A-Za-z0-9_-]*$/u.test(route.path.slice(collection.length + 2)))) continue;
    const initial = exactState(create, `$.${supportedField}`), written = exactState(write, `$.${supportedField}`);
    if (!initial || initial.value === expected.value || written?.value !== expected.value
      || !write.body || !Object.hasOwn(write.body, supportedField) || write.body[supportedField] !== expected.value
      || !ancestors.get(creation.id).has(prefix[anchorIndex].id) || !ancestors.get(writer.id).has(creation.id)) continue;
    const restarts = window.slice(window.indexOf(writer) + 1).filter(step => step.type === 'restart');
    if (restarts.length !== 1) continue;
    const [restart] = restarts;
    if (!ancestors.get(reader.id).has(restart.id) || !ancestors.get(restart.id).has(creation.id)
      || ancestors.get(restart.id).has(writer.id)) continue;
    diagnostics.push({ readerId: reader.id, assertionId: expected.id, dependencyStepId: restart.id,
      missingDependencyIds: [writer.id], writerAssertionId: written.id });
  }
  return diagnostics;
}
