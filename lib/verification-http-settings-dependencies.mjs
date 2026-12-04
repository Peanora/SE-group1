const staticPath = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u;
const fieldPath = /^\$\.([A-Za-z_][A-Za-z0-9_]{0,63})$/u;
const variableSegment = /^\$\{[A-Za-z][A-Za-z0-9_]{0,31}\}$/u;
const writerMethods = new Set(['PUT', 'PATCH']);
const mutationMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const sameSession = (left, right) => (left.session ?? null) === (right.session ?? null);

function guaranteesStatus(request, predicate) {
  const groups = (request.assertions ?? []).flatMap(({ op, value }) => op === 'status' ? [[value]]
    : op === 'statusIn' && Array.isArray(value) ? [value] : []);
  if (!groups.length) return false;
  const possible = groups.reduce((left, right) => left.filter(status => right.includes(status)));
  return possible.length > 0 && possible.every(status => Number.isInteger(status) && predicate(status));
}

const succeeds = request => guaranteesStatus(request, status => status >= 200 && status < 300 && status !== 202);
const scalar = value => value === null || typeof value === 'boolean' || Number.isFinite(value)
  || typeof value === 'string' && value.length <= 128 && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);

function exactScalar(request, path) {
  const checks = (request.assertions ?? []).filter(check => check.op === 'jsonEquals' && (check.path === path || check.path === '$'));
  if (checks.length !== 1 || checks[0].path !== path || typeof checks[0].id !== 'string' || !scalar(checks[0].value)) return null;
  return checks[0];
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

function mutationsAt(steps, path, read, approved) {
  const segments = path.split('/');
  const related = request => {
    if (!mutationMethods.has(request?.method) || typeof request.path !== 'string') return false;
    const target = request.path.split('?', 1)[0].split('/');
    return target.length >= segments.length && segments.every((segment, index) => segment === target[index] || variableSegment.test(target[index]));
  };
  const rejected = request => {
    const route = approved.find(item => item.method === request.method && item.path === path);
    const statuses = new Set((route?.errors ?? []).filter(error => error.status === 400 || error.status === 422).map(error => error.status));
    return request.path === path && sameSession(request, read) && !request.captures?.length
      && guaranteesStatus(request, status => statuses.has(status));
  };
  return steps.filter(step => step.type === 'request' && related(step.request) && !rejected(step.request)
    || step.type === 'concurrent' && step.requests?.some(related));
}

/**
 * A read after restart must also depend on its confirmed scalar write. Add the
 * edge to that read instead of changing the restart shared by unrelated tasks.
 */
export function missingHttpSettingsDependencies(steps, { routes = [] } = {}) {
  if (!Array.isArray(steps) || !Array.isArray(routes)) return [];
  const ancestors = dependencyClosures(steps);
  if (!ancestors) return [];
  const diagnostics = [];
  for (const [index, reader] of steps.entries()) {
    const read = reader.type === 'request' ? reader.request : null;
    if (read?.method !== 'GET' || typeof read.path !== 'string' || !staticPath.test(read.path) || !succeeds(read)) continue;
    const approved = routes.filter(route => route?.path === read.path);
    if (approved.filter(route => route.method === 'GET').length !== 1) continue;
    const prefix = steps.slice(0, index);
    const [writer, ...others] = mutationsAt(prefix, read.path, read, approved);
    const write = writer?.request;
    if (others.length || !write || write.path !== read.path || !writerMethods.has(write.method) || !succeeds(write)
      || !sameSession(read, write) || !write.body || typeof write.body !== 'object' || Array.isArray(write.body)
      || approved.filter(route => route.method === write.method).length !== 1 || ancestors.get(reader.id).has(writer.id)) continue;
    const writerIndex = prefix.indexOf(writer);
    const between = prefix.slice(writerIndex + 1);
    const restarts = between.filter(step => step.type === 'restart');
    if (restarts.length !== 1 || !ancestors.get(reader.id).has(restarts[0].id)) continue;
    for (const check of read.assertions ?? []) {
      const field = check.op === 'jsonEquals' && typeof check.path === 'string' ? fieldPath.exec(check.path)?.[1] : null;
      if (!field || reserved.has(field)) continue;
      const expected = exactScalar(read, check.path), written = exactScalar(write, check.path);
      if (!expected || !written || written.value !== expected.value
        || !Object.hasOwn(write.body, field) || write.body[field] !== expected.value) continue;
      const priorRead = step => step.type === 'request' && step.request?.method === 'GET' && step.request.path === read.path
        && sameSession(read, step.request) && succeeds(step.request) && exactScalar(step.request, check.path);
      const initial = prefix.slice(0, writerIndex).findLast(priorRead);
      if (!initial || exactScalar(initial.request, check.path).value === expected.value) continue;
      if (between.some(step => priorRead(step) && exactScalar(step.request, check.path).value !== expected.value)) continue;
      diagnostics.push({ readerId: reader.id, assertionId: expected.id, dependencyStepId: reader.id,
        missingDependencyIds: [writer.id], writerAssertionId: written.id });
    }
  }
  return diagnostics;
}

export function completeHttpSettingsDependencies(steps, engineeringContract) {
  const diagnostics = missingHttpSettingsDependencies(steps, engineeringContract);
  for (const { dependencyStepId, missingDependencyIds } of diagnostics) {
    const reader = steps.find(step => step.id === dependencyStepId);
    reader.dependsOn = [...new Set([...reader.dependsOn, ...missingDependencyIds])];
  }
  return diagnostics;
}
