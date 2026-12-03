import { parseJsonPath } from './verification-contract.mjs';

const placeholder = /^\$\{([A-Za-z][A-Za-z0-9_]{0,31})\}$/u;
const safeField = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const readonlyMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

function statusIs(request, accepts) {
  const allowed = request.assertions.flatMap(assertion => assertion.op === 'status' ? [[assertion.value]]
    : assertion.op === 'statusIn' ? [assertion.value] : []);
  if (!allowed.length) return false;
  const remaining = allowed.reduce((left, right) => left.filter(status => right.includes(status)));
  return remaining.length > 0 && remaining.every(accepts);
}

function requestList(step) {
  if (step.type === 'request') return [step.request];
  if (step.type === 'concurrent') return step.requests;
  return [];
}

function comparableRead(step, request) {
  return step.type === 'request' && step.request.method === 'GET'
    && step.request.path === request.path && step.request.session === request.session
    && statusIs(step.request, status => status >= 200 && status < 300);
}

function requestPreservesState(request, routes) {
  if (readonlyMethods.has(request.method)) return true;
  const route = routes.find(route => route.method === request.method && route.path === request.path);
  const validationErrors = (route?.errors ?? []).map(({ status }) => status).filter(status => status === 400 || status === 422);
  return statusIs(request, status => validationErrors.includes(status));
}

function captureAnchor(steps, readerIndex, request, ancestors, routes) {
  if (request.method !== 'GET' || !statusIs(request, status => status >= 200 && status < 300)) return;
  const reader = steps[readerIndex];
  const prefix = steps.slice(0, readerIndex);
  const restart = prefix.findLast(step => step.type === 'restart');
  if (!restart || !ancestors.get(reader.id).has(restart.id)) return;
  const restartIndex = prefix.indexOf(restart);
  const beforeRestart = prefix.slice(0, restartIndex);
  const anchor = beforeRestart.findLast(step => comparableRead(step, request));
  if (!anchor || !ancestors.get(restart.id).has(anchor.id)) return;
  if (prefix.slice(prefix.indexOf(anchor) + 1).some(step => requestList(step)
    .some(item => !requestPreservesState(item, routes)))) return;
  return anchor;
}

function compileProblem(step, assertion, path) {
  const message = `HTTP 步骤 ${step.id} 的断言 ${assertion.id} 在 ${path} 使用了未绑定的运行时值。先从可信前序响应捕获真实值，再用 $var 引用。`;
  return Object.assign(new Error(message), { diagnostic: {
    kind: 'http_value_reference', stepId: step.id, assertionId: assertion.id, path,
  } });
}

/**
 * Resolve a model's ambiguous timestamp shorthand only where the approved
 * contract identifies the field and the workflow already rereads the same
 * response across a restart. Keep every original comparison and field.
 */
export function compileHttpValueReferences(definition, engineeringContract) {
  const draft = structuredClone(definition);
  const { steps } = draft;
  const routes = engineeringContract.routes ?? [];
  const timestampFields = new Set((engineeringContract.entities ?? [])
    .flatMap(entity => entity.fields.filter(field => field.type === 'datetime').map(field => field.name)));
  const ancestors = new Map();
  const captures = new Map();
  const conversions = [];
  for (const step of steps) {
    ancestors.set(step.id, new Set(step.dependsOn.flatMap(id => [id, ...ancestors.get(id)])));
    for (const request of requestList(step)) for (const capture of request.captures ?? []) {
      captures.set(capture.name, { step, path: capture.path });
    }
  }

  for (const [index, step] of steps.entries()) for (const request of requestList(step)) {
    const route = routes.find(item => item.method === request.method && item.path === request.path);
    const responseFields = new Set(route?.response.match(/[A-Za-z_][A-Za-z0-9_-]*/gu));
    for (const assertion of request.assertions) {
      if (assertion.op !== 'jsonEquals') continue;
      const convert = (value, path, field) => {
        if (Array.isArray(value)) return value.map((item, itemIndex) => convert(item, path ? `${path}[${itemIndex}]` : null));
        if (value && typeof value === 'object' && !Object.hasOwn(value, '$var')) {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
            convert(item, safeField.test(key) && path ? `${path}.${key}` : null, key)]));
        }
        const match = typeof value === 'string' && placeholder.exec(value);
        if (!match || !timestampFields.has(field) || !responseFields.has(field)) return value;
        const [, name] = match;
        if (!path || name !== field || step.type !== 'request') throw compileProblem(step, assertion, path ?? assertion.path);
        const previous = captures.get(name);
        if (previous) {
          if (!ancestors.get(step.id).has(previous.step.id) || previous.path !== path
            || !comparableRead(previous.step, request)) throw compileProblem(step, assertion, path);
        } else {
          const anchor = captureAnchor(steps, index, request, ancestors, routes);
          if (!anchor) throw compileProblem(step, assertion, path);
          parseJsonPath(path);
          (anchor.request.captures ??= []).push({ name, path });
          captures.set(name, { step: anchor, path });
        }
        conversions.push({ kind: 'http_value_reference', stepId: step.id, assertionId: assertion.id,
          path, captureStepId: captures.get(name).step.id });
        return { $var: name };
      };
      assertion.value = convert(assertion.value, assertion.path, parseJsonPath(assertion.path).at(-1));
    }
  }
  return { definition: draft, conversions };
}
