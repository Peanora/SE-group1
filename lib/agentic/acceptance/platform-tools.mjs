// These functions are serialized into the independent harness. They can only
// reference other harness exports or built-ins available in the test process.
function verifyFields(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error('Expected a JSON object');
  for (const key of keys) if (!Object.hasOwn(object, key)) throw new Error('Required field missing: ' + key);
}

export function verifyEnvelope(response, schema) {
  if (schema.kind === 'none' && response.text) throw new Error('Expected an empty body');
  if (schema.kind === 'json_array') {
    if (!Array.isArray(response.json)) throw new Error('Expected a JSON array');
    if (schema.itemRequiredKeys?.length) {
      for (const item of response.json) verifyFields(item, schema.itemRequiredKeys);
    }
  }
  if (schema.kind !== 'json_object') return;
  verifyFields(response.json, schema.requiredKeys ?? []);
  if (schema.additionalKeys === false) {
    const keys = new Set([...(schema.requiredKeys ?? []), ...(schema.optionalKeys ?? [])]);
    if (Object.keys(response.json).some(key => !keys.has(key))) throw new Error('Unexpected JSON fields');
  }
}

function fieldAt(object, path) {
  return path.split('.').reduce((value, key) => value != null && Object.hasOwn(value, key) ? value[key] : undefined, object);
}

function verifyRows(json, contains) {
  for (const [path, fields] of Object.entries(contains ?? {})) {
    const rows = path === '$' ? json : fieldAt(json, path);
    if (!Array.isArray(rows) || !rows.some(row => Object.entries(fields).every(([key, value]) => fieldAt(row, key) === value))) {
      throw new Error('No matching row in ' + path + ' for ' + Object.keys(fields).join(', '));
    }
  }
}

export function expectResponse(response, expected) {
  if (!Number.isInteger(expected.status)) throw new TypeError('Missing expected HTTP status.');
  if (response.status !== expected.status) throw new Error('Expected HTTP ' + expected.status + ', received ' + response.status);
  if (expected.mediaType && response.headers['content-type']?.split(';')[0].trim().toLowerCase() !== expected.mediaType) {
    throw new Error('Unexpected response media type, expected ' + expected.mediaType);
  }
  if (expected.text !== undefined && response.text !== expected.text) throw new Error('Response text differs');
  for (const [key, value] of Object.entries(expected.equals ?? {})) {
    const actual = fieldAt(response.json, key);
    if (actual !== value) {
      const safe = v => typeof v === 'number' || typeof v === 'boolean' ? v : typeof v;
      throw new Error('Field ' + key + ' differs (expected ' + safe(value) + ', received ' + safe(actual) + ')');
    }
  }
  verifyRows(response.json, expected.contains);
  if (expected.envelope) verifyEnvelope(response, expected.envelope);
  if (expected.cookie) verifyCookie(response.setCookies, expected.cookie);
  return response;
}

export function verifyCookie(cookies, { name, httpOnly, path }) {
  const valid = cookies.some(raw => {
    const [pair, ...flags] = raw.split(';').map(part => part.trim());
    return pair.startsWith(name + '=') && pair.length > name.length + 1
      && (!httpOnly || flags.some(flag => /^httponly$/iu.test(flag)))
      && (!path || flags.some(flag => /^path=/iu.test(flag) && flag.slice(5) === path));
  });
  if (!valid) throw new Error('Missing cookie or required attributes for ' + name);
}

export async function loginAs(route, body, expected = { status: 200 }) {
  const result = expectResponse(await requestJson(route, { method: 'POST', body }), expected);
  if (!result.cookieHeader) throw new Error('Login returned no session cookie');
  return { cookie: result.cookieHeader };
}

export async function restartAndReconnect(session, route, expected) {
  if (!session?.cookie) throw new Error('Reconnection requires the original session');
  await restartApp();
  return expectResponse(await requestJson(route, { headers: session }), expected);
}

function bindValues(value, records) {
  if (Array.isArray(value)) return value.map(item => bindValues(item, records));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, bindValues(item, records)]));
  }
  if (typeof value !== 'string') return value;
  const key = value.match(/^\{([a-zA-Z][\w-]*)\}$/u)?.[1];
  if (!key) return value;
  if (!records.has(key)) throw new Error('Missing fixture id ' + key);
  return records.get(key);
}

async function sendScenarioRequest(step, sessions, records, observed) {
  const headers = !step.as || step.as === 'guest' ? {} : sessions.get(step.as);
  if (!headers || (!step.as && !step.login && sessions.size)) throw new Error('Missing or ambiguous fixture identity');
  const path = step.path.replace(/\{([a-zA-Z][\w-]*)\}/gu, (token, key) => {
    if (!records.has(key)) throw new Error('Missing fixture id ' + key);
    return encodeURIComponent(records.get(key));
  });
  if (step.restart) await restartApp();
  const send = () => requestJson(path, { method: step.method || 'GET', headers, body: bindValues(step.body, records) });
  const responses = step.concurrent ? await Promise.all([send(), send()]) : [await send()];
  const expected = step.concurrent ? [step, step.concurrent] : [step];
  // Concurrent identical submissions may finish in either order.
  const sorted = responses.sort((a, b) => a.status - b.status);
  expected.sort((a, b) => a.status - b.status);
  for (const [i, result] of sorted.entries()) {
    const rule = expected[i];
    expectResponse(result, { ...rule, equals: bindValues(rule.equals, records), contains: bindValues(rule.contains, records) });
    observed.push(result.status);
  }
  return responses[0];
}

function rememberFixture(step, response, sessions, records) {
  if (step.login) {
    if (!response.cookieHeader) throw new Error('Login returned no session cookie');
    sessions.set(step.login, { cookie: response.cookieHeader });
  }
  if (step.saveId) {
    const value = fieldAt(response.json, step.idField ?? 'id');
    if (!['string', 'number'].includes(typeof value) || value === '') throw new Error('Missing fixture identifier ' + step.saveId);
    records.set(step.saveId, value);
  }
}

export async function createFixture(steps, observed = []) {
  await resetApp();
  const sessions = new Map();
  const records = new Map();
  for (const [index, step] of steps.entries()) {
    try {
      const response = await sendScenarioRequest(step, sessions, records, observed);
      rememberFixture(step, response, sessions, records);
    } catch (error) {
      const identity = step.as || (step.login ? 'login' : 'guest');
      throw new Error('Scenario step ' + (index + 1) + ' ' + (step.method || 'GET') + ' ' + step.path.split('?')[0]
        + ' as ' + identity + ': ' + error.message);
    }
  }
  return Object.fromEntries(sessions);
}

export async function executeScenario(steps) {
  const statuses = [];
  await createFixture(steps, statuses);
  return statuses;
}

export async function waitForOutcome(locator, { includes, excludes = [], timeout = 5000 }) {
  if (!Array.isArray(includes) || !includes.length || includes.some(t => !t)) {
    throw new Error('A positive outcome is required, an empty list cannot pass');
  }
  const end = Date.now() + timeout;
  let previous;
  do {
    if (await locator.isVisible()) {
      const text = await locator.innerText({ timeout: Math.max(1, end - Date.now()) });
      const present = includes.map(t => text.includes(t));
      const excluded = excludes.map(t => !text.includes(t));
      const state = JSON.stringify([present, excluded]);
      if (previous !== state && typeof recordObservation === 'function') {
        recordObservation({ action: 'visible-list', present, excluded, at: Date.now() });
      }
      previous = state;
      if (present.every(Boolean) && excluded.every(Boolean)) return text;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < end);
  throw new Error('Visible list did not reach the required state');
}

export async function captureEvidence(session, action) {
  const visible = await session.page.locator('[data-testid]').evaluateAll(nodes =>
    nodes.filter(el => el.getClientRects().length).slice(0, 24).map(el => el.getAttribute('data-testid')?.slice(0, 72))
  ).catch(() => []);
  const event = {
    action: String(action).slice(0, 64), viewport: session.viewport, at: Date.now(), visible,
    consoleErrors: session.consoleErrors.length, pageErrors: session.pageErrors.length,
  };
  session.observations.push(event);
  if (session.observations.length > 24) session.observations.shift();
  return event;
}

export const PLATFORM_TOOLS = [
  verifyFields, verifyEnvelope, fieldAt, verifyRows, expectResponse, verifyCookie, loginAs, restartAndReconnect,
  bindValues, sendScenarioRequest, rememberFixture, createFixture, executeScenario, waitForOutcome, captureEvidence,
]
  .map(fn => 'export ' + fn.toString()).join('\n');
