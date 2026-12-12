import { isDeepStrictEqual as same } from 'node:util';

const fail = reason => { throw new Error('Independent slice plan: ' + reason); };
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const scalar = value => ['string', 'number', 'boolean'].includes(typeof value) && !/^\{[\w-]+\}$/u.test(String(value));

// Checkpoints and the final compiler both reject overwrites. Reuse must
// already be resolved to a reference before it reaches this boundary.
export function mergeFixtures(...sets) {
  const result = {};
  for (const group of sets) {
    if (group === undefined) continue;
    if (!record(group)) fail('fixtures must be a map');
    for (const [name, rows] of Object.entries(group)) {
      if (!/^[a-zA-Z][\w-]*$/u.test(name) || Object.hasOwn(result, name)) fail('invalid or redefined fixture ' + name);
      result[name] = rows;
    }
  }
  return result;
}

// Only literal data in the final write can vary. Never parameterize login,
// prior bindings, role, route, expected responses or saved identifiers.
function defaults(steps) {
  const action = steps.at(-1);
  if (!action || action.login || !['POST', 'PUT', 'PATCH'].includes(action.method) || !record(action.body)) return {};
  return Object.fromEntries(Object.entries(action.body).filter(([, value]) => scalar(value)));
}

function instantiate(steps, params) {
  if (params === undefined) return steps;
  if (!record(params)) fail('fixture params must be a map');
  if (!Object.keys(params).length) return steps;
  const allowed = defaults(steps);
  for (const [key, value] of Object.entries(params)) {
    if (!Object.hasOwn(allowed, key) || !scalar(value) || typeof allowed[key] !== typeof value) {
      fail('invalid fixture parameter ' + key);
    }
  }
  const action = steps.at(-1);
  return [...steps.slice(0, -1), { ...action, body: { ...action.body, ...params } }];
}

// The model receives capabilities and editable defaults, not the stored
// complete requests, login credentials or assertion definitions.
export function fixtureCatalog(saved = {}) {
  return Object.fromEntries(Object.entries(saved).map(([id, steps]) => {
    const actions = steps.map(({ use, params, method, path, login, as, saveId }) =>
      use ? { use, params } : { method: method ?? 'GET', path, login, as, saveId });
    return [id, { actions, params: defaults(steps) }];
  }));
}

function match(id, original, proposed) {
  if (same(original, proposed)) return { use: id };
  const body = proposed.at(-1)?.body;
  if (!record(body)) return null;
  const params = Object.create(null);
  for (const [key, value] of Object.entries(defaults(original))) {
    if (scalar(body[key]) && typeof body[key] === typeof value && value !== body[key]) params[key] = body[key];
  }
  if (!Object.keys(params).length || !same(instantiate(original, params), proposed)) return null;
  return { use: id, params: { ...params } };
}

function register(name, steps, saved, added) {
  if (Object.hasOwn(saved, name)) {
    return match(name, saved[name], steps) ?? fail('cannot redefine saved fixture ' + name);
  }
  for (const [id, original] of Object.entries({ ...saved, ...added })) {
    const ref = match(id, original, steps);
    if (ref) return ref;
  }
  let index = Object.keys(saved).length + Object.keys(added).length;
  let id;
  do { id = 'FX-' + String(++index).padStart(3, '0'); } while (Object.hasOwn(saved, id) || Object.hasOwn(added, id));
  added[id] = steps;
  return { use: id };
}

function checkUse(step) {
  if (typeof step.use !== 'string' || Object.keys(step).some(key => !['use', 'params'].includes(key))) {
    fail('expected a fixture reference with optional params');
  }
}

// Resolve local names recursively while each reference still has its original
// scope. A new helper can depend on a particular instance of an earlier one.
// Only controller IDs and bound references cross the checkpoint boundary.
export function linkFixtureDraft(draft, saved = {}) {
  const local = draft.fixtures ?? {};
  if (!record(local)) fail('fixtures must be a map');
  const added = {}, refs = new Map(), active = new Set();
  function resolve(name) {
    if (refs.has(name)) return refs.get(name);
    if (!Object.hasOwn(local, name)) {
      if (!Object.hasOwn(saved, name)) fail('unknown fixture ' + name);
      return { use: name };
    }
    if (active.has(name)) fail('recursive fixture ' + name);
    active.add(name);
    const steps = bind(local[name]);
    const ref = register(name, steps, saved, added);
    refs.set(name, ref);
    active.delete(name);
    return ref;
  }
  function bind(steps) {
    if (!Array.isArray(steps) || !steps.length) fail('empty checks or fixture');
    return steps.map(step => {
      if (!record(step) || !Object.hasOwn(step, 'use')) return step;
      checkUse(step);
      const ref = resolve(step.use);
      if (!Object.hasOwn(step, 'params')) return ref;
      if (ref.params) fail('ambiguous fixture parameters for ' + step.use);
      return { ...ref, params: step.params };
    });
  }
  for (const name of Object.keys(local)) {
    if (!/^[a-zA-Z][\w-]*$/u.test(name)) fail('invalid fixture ' + name);
  }
  if (!Array.isArray(draft.cases)) fail('cases must be a list');
  const cases = draft.cases.map(row => ({ ...row, checks: bind(row?.checks) }));
  return { cases, fixtures: added };
}

export function expandFixtureSteps(steps, fixtures, used, active = new Set()) {
  if (!Array.isArray(steps) || !steps.length) fail('empty checks or fixture');
  const result = [];
  for (const step of steps) {
    if (!record(step)) fail('each check must be an object');
    if (!Object.hasOwn(step, 'use')) {
      result.push(step);
      continue;
    }
    checkUse(step);
    const name = step.use;
    if (!Object.hasOwn(fixtures, name)) fail('unknown fixture ' + name);
    if (active.has(name)) fail('recursive fixture ' + name);
    const instance = instantiate(fixtures[name], step.params);
    if (used.has(name)) {
      if (!same(used.get(name), instance)) fail('conflicting fixture data in one case: ' + name);
      continue;
    }
    used.set(name, instance);
    result.push(...expandFixtureSteps(instance, fixtures, used, new Set([...active, name])));
  }
  return result;
}
