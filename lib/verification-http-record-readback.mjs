import { isDeepStrictEqual } from 'node:util';
import { HTTP_LIMITS, parseJsonPath } from './verification-contract.mjs';

const itemPath = /^(\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)\/\$\{([A-Za-z][A-Za-z0-9_]{0,31})\}$/u;
const parameter = /^:(?:[A-Za-z][A-Za-z0-9_-]*)$/u;
const collectionEnvelope = /\bitems["']?\s*:\s*\[\s*\{([^{}\[\]]{1,1024})\}/u;
const readonlyMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const pathChecks = new Set(['jsonEquals', 'jsonExists', 'jsonLength']);
const statusChecks = new Set(['status', 'statusIn']);
const itemPrefix = '$.items[0]';
const sessionOf = request => request.session ?? null;
const read = step => step.type === 'request' ? step.request : null;
const requestsOf = step => step.type === 'concurrent' ? step.requests : step.type === 'request' ? [step.request] : [];

function guaranteesStatus(request, accepts) {
  const groups = request.assertions.flatMap(({ op, value }) => op === 'status' ? [[value]] : op === 'statusIn' ? [value] : []);
  if (!groups.length) return false;
  const remaining = groups.reduce((left, right) => left.filter(status => right.includes(status)));
  return remaining.length > 0 && remaining.every(accepts);
}

const succeeds = request => guaranteesStatus(request, status => [200, 201, 204].includes(status));
const succeedsWithBody = request => guaranteesStatus(request, status => status === 200 || status === 201);
const readsOk = request => guaranteesStatus(request, status => status === 200);
const hasLength = (request, count) => request.assertions.some(check => check.op === 'jsonLength' && check.path === '$.items' && check.value === count)
  && request.assertions.every(check => check.op !== 'jsonLength' || check.path !== '$.items' || check.value === count);

function approvedItemRoute(routes, collection, method) {
  const prefix = `${collection}/`;
  return routes.find(route => route.method === method && route.path.startsWith(prefix) && parameter.test(route.path.slice(prefix.length)));
}

function approvedValidRejection(request, route) {
  const statuses = (route?.errors ?? []).map(error => error.status).filter(status => status === 400 || status === 422);
  return statuses.length > 0 && guaranteesStatus(request, status => statuses.includes(status));
}

function changesCollection(request, collection) {
  if (readonlyMethods.has(request.method)) return false;
  const resource = request.path.split('?', 1)[0];
  return resource === collection || resource.startsWith(`${collection}/`);
}

function observesIdentity(request, path, variable) {
  const ids = request.assertions.filter(check => check.op === 'jsonEquals' && check.path === path);
  if (!ids.length) return null;
  return ids.every(check => isDeepStrictEqual(check.value, { $var: variable }));
}

function dependencyClosures(steps) {
  const closures = new Map();
  for (const step of steps) {
    if (closures.has(step.id) || !Array.isArray(step.dependsOn) || step.dependsOn.some(id => !closures.has(id))) return null;
    closures.set(step.id, new Set(step.dependsOn.flatMap(id => [id, ...closures.get(id)])));
  }
  return closures;
}

function singletonAnchor(prefix, proof) {
  const { collection, variable, source, session, ancestors, postRoute, patchRoute } = proof;
  const sameCollectionRead = step => read(step)?.method === 'GET' && step.request.path === collection
    && sessionOf(step.request) === session && readsOk(step.request);
  const createIndex = prefix.indexOf(source);
  const emptyIndex = prefix.slice(0, createIndex).findLastIndex(step => sameCollectionRead(step) && hasLength(step.request, 0)
    && ancestors.get(source.id).has(step.id));
  const preserveCardinality = step => requestsOf(step).every(request => !changesCollection(request, collection)
    || step.type === 'request' && sessionOf(request) === session && request.method === 'PATCH'
      && request.path === `${collection}/\${${variable}}` && patchRoute
      && (succeeds(request) || approvedValidRejection(request, patchRoute)));
  for (let index = prefix.length - 1; index > createIndex; index--) {
    const anchor = prefix[index];
    if (!sameCollectionRead(anchor) || !hasLength(anchor.request, 1) || !ancestors.get(anchor.id).has(source.id)
      || !prefix.slice(index + 1).every(preserveCardinality)) continue;
    const identity = observesIdentity(anchor.request, `${itemPrefix}.id`, variable);
    if (identity === true) return anchor;
    if (identity === false || emptyIndex < 0) continue;
    // An unfiltered count of one identifies the sole captured creation when the
    // enclosing segment starts empty and every other creation is rejected.
    if (prefix.slice(emptyIndex + 1, index).every(step => step === source || requestsOf(step).every(request =>
      !changesCollection(request, collection) || step.type === 'request' && sessionOf(request) === session
        && request.method === 'POST' && request.path === collection && approvedValidRejection(request, postRoute))
      || prefix.indexOf(step) > createIndex && preserveCardinality(step))) return anchor;
  }
  return null;
}

function readbackWriters(prefix, reader, proof) {
  const { source, ancestors, patchRoute, session } = proof;
  const request = reader.request;
  const matchingPatches = prefix.slice(prefix.indexOf(source) + 1).filter(step => read(step)?.method === 'PATCH'
    && step.request.path === request.path && sessionOf(step.request) === session && succeeds(step.request));
  const restart = prefix.findLast(step => step.type === 'restart' && ancestors.get(reader.id).has(step.id));
  const writers = new Set();
  if (!patchRoute && matchingPatches.length) return null;
  for (const check of request.assertions.filter(item => pathChecks.has(item.op))) {
    const [field] = parseJsonPath(check.path);
    const writer = matchingPatches.findLast(step => Object.hasOwn(step.request.body ?? {}, field));
    if (!writer) continue;
    if (restart && prefix.indexOf(writer) > prefix.indexOf(restart)) return null;
    if (ancestors.get(reader.id).has(writer.id)) continue;
    if (check.op !== 'jsonEquals' || check.path !== `$.${field}` || !isDeepStrictEqual(writer.request.body[field], check.value)
      || !writer.request.assertions.some(assertion => assertion.op === 'jsonEquals' && assertion.path === check.path
        && isDeepStrictEqual(assertion.value, check.value))) return null;
    writers.add(writer.id);
  }
  return [...writers];
}

function approvedCollectionFields(routes, collection) {
  const matches = routes.filter(route => route.method === 'GET' && route.path === collection);
  if (matches.length !== 1) return null;
  const row = collectionEnvelope.exec(matches[0].response ?? '')?.[1];
  if (!row) return null;
  const fields = new Set(row.split(',').map(part => /^\s*["']?([A-Za-z_][A-Za-z0-9_-]*)(?=["']?\s*(?::|$))/u.exec(part)?.[1]).filter(Boolean));
  return fields.has('id') ? fields : null;
}

/** Compile a proven record readback into the stated collection contract. */
export function compileHttpRecordReadbacks(definition, engineeringContract) {
  const routes = engineeringContract.routes ?? [], { steps } = definition;
  const byId = dependencyClosures(steps), corrections = [], unresolved = [];
  if (!byId) return { definition, corrections, unresolved };
  const knownIds = new Set(steps.flatMap(step => requestsOf(step).flatMap(request => request.assertions.map(check => check.id))));
  let checks = steps.reduce((sum, step) => sum + (step.type === 'request' ? 0 : 1) + requestsOf(step)
    .reduce((total, request) => total + request.assertions.length + (request.captures?.length ?? 0), 0), 3);
  let nextId = 1;
  function nextCheckId() {
    let id;
    do { id = `record-readback-${nextId++}`; } while (knownIds.has(id));
    knownIds.add(id);
    return id;
  }
  const rewritten = steps.map((step, index) => {
    const request = read(step), match = request?.method === 'GET' && itemPath.exec(request.path);
    if (!match) return step;
    const [, collection, variable] = match;
    if (approvedItemRoute(routes, collection, 'GET') || routes.some(route => route.method === 'GET' && route.path === request.path)) return step;
    const reject = reason => {
      unresolved.push({ kind: 'http_record_readback', stepId: step.id, requestId: request.id, collection, reason });
      return step;
    };
    const fields = approvedCollectionFields(routes, collection);
    if (!fields || !readsOk(request)) return reject('collection_contract');
    const paths = [...request.assertions.filter(check => pathChecks.has(check.op)), ...(request.captures ?? [])];
    if (!paths.length || request.assertions.some(check => !pathChecks.has(check.op) && !statusChecks.has(check.op))
      || paths.some(check => !fields.has(parseJsonPath(check.path)[0]) || parseJsonPath(check.path).length >= 11
        || (itemPrefix.length + check.path.length - 1) > 256)) return reject('unsupported_assertion');
    const session = sessionOf(request), prefix = steps.slice(0, index);
    const postRoute = routes.find(route => route.method === 'POST' && route.path === collection);
    const source = prefix.find(candidate => read(candidate)?.method === 'POST' && candidate.request.path === collection
      && sessionOf(candidate.request) === session && succeedsWithBody(candidate.request)
      && candidate.request.captures?.some(capture => capture.path === '$.id' && capture.name === variable));
    if (!postRoute || !source || !byId.get(step.id).has(source.id)) return reject('unproven_identity');
    const identity = observesIdentity(request, '$.id', variable);
    if (identity === false) return reject('contradictory_identity');
    const proof = { collection, source, variable, session, ancestors: byId, postRoute, patchRoute: approvedItemRoute(routes, collection, 'PATCH') };
    const anchor = singletonAnchor(prefix, proof);
    if (!anchor) return reject('no_singleton_anchor');
    const writers = readbackWriters(prefix, step, proof);
    if (!writers) return reject('unproven_writes');
    const added = identity ? 1 : 2;
    if (request.assertions.length + added > 20 || checks + added > HTTP_LIMITS.assertions) return reject('assertion_budget');
    checks += added;
    const assertions = request.assertions.map(check => pathChecks.has(check.op) ? { ...check, path: itemPrefix + check.path.slice(1) } : check);
    assertions.push({ id: nextCheckId(), op: 'jsonLength', path: '$.items', value: 1 });
    if (!identity) assertions.push({ id: nextCheckId(), op: 'jsonEquals', path: `${itemPrefix}.id`, value: { $var: variable } });
    const captures = request.captures?.map(capture => ({ ...capture, path: itemPrefix + capture.path.slice(1) }));
    const dependsOn = [...new Set([...step.dependsOn, anchor.id, ...writers])];
    corrections.push({ kind: 'http_record_readback', stepId: step.id, requestId: request.id, collection,
      anchorStepId: anchor.id, captureStepId: source.id, writerStepIds: writers });
    return { ...step, dependsOn, request: { ...request, path: collection, assertions, ...(captures ? { captures } : {}) } };
  });
  return { definition: corrections.length ? { ...definition, steps: rewritten } : definition, corrections, unresolved };
}
