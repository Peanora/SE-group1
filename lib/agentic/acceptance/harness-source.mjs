import { createCapacityObserver } from './capacity-observer.mjs';

export const HARNESS_SOURCE = String.raw`
import { createHash } from 'node:crypto';
import { beforeEach, afterEach } from 'node:test';
import { channel } from 'node:diagnostics_channel';

const samples = channel('taskflow.acceptance.http');
const createCapacityObserver = ${createCapacityObserver};
let capacity;
let acceptedSessions = new Set();
let current = null;
beforeEach(ctx => {
  if (!current) acceptedSessions = new Set();
  if (!current) capacity = createCapacityObserver();
  if (!current) current = { name: ctx.name, durations: [], requestLog: [], recordedRequests: 0, pending: new Map(),
    observations: { statuses: {}, faults: {}, retriedFaults: {}, restartReads: 0, retryWrites: 0, concurrentWrites: false } };
});
afterEach(ctx => {
  if (current?.name === ctx.name) {
    const race = capacity.evidence();
    if (race) current.observations.capacityRace = race;
    samples.publish(current);
    current = null;
  }
});

const BRIDGE_URL = process.env.TASKFLOW_BRIDGE_URL;
const BRIDGE_TOKEN = process.env.TASKFLOW_BRIDGE_TOKEN;
if (!BRIDGE_URL || !BRIDGE_TOKEN) {
  throw new Error('Platform acceptance bridge is not configured.');
}

async function bridgeCall(method, route) {
  const res = await fetch(new URL(route, BRIDGE_URL), {
    method,
    headers: { 'x-taskflow-token': BRIDGE_TOKEN },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || 'Acceptance bridge error');
  return data;
}

let cachedStatus = null;

// Localhost previews namespace cookies across ports. Contract assertions need
// the app's actual Set-Cookie fields. Keep the opaque wire header for replay,
// and translate only an exact pair already observed in this reset scope.
const wireCookies = new Map();
function appCookie(raw) {
  const value = raw.replace(/^tf_[a-f0-9]{48}_(?=app_)/u, '');
  if (raw !== value) wireCookies.set(value.split(';')[0].trim(), raw.split(';')[0].trim());
  return value;
}
function routeCookies(headers) {
  const key = Object.keys(headers).find(k => k.toLowerCase() === 'cookie');
  if (!key || typeof headers[key] !== 'string') return;
  headers[key] = headers[key].split(';').map(value => wireCookies.get(value.trim()) ?? value.trim()).join('; ');
}

export async function getBaseUrl() {
  cachedStatus = await bridgeCall('GET', '/status');
  return cachedStatus.url;
}

export async function restartApp() {
  cachedStatus = await bridgeCall('POST', '/restart');
  capacity?.restart();
  if (current) current.afterRestart = Boolean(current.written);
  return cachedStatus.url;
}

export async function resetApp() {
  cachedStatus = await bridgeCall('POST', '/reset');
  wireCookies.clear();
  acceptedSessions.clear();
  capacity = createCapacityObserver();
  if (current) {
    current.written = current.afterRestart = false;
    current.pending.clear();
  }
  return cachedStatus.url;
}

// Emit a route pattern only. Never serialize the origin, query, fragment,
// request/response bodies, cookies or headers into an execution record.
function routeLabel(url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length === 0) return '/';
  return '/' + parts.slice(0, 6).map((segment, i) => {
    if (/^\d+$|^[0-9a-f]{8}-[a-f0-9-]{27}$/iu.test(segment)) return ':id';
    if (/^(?:reset|token|invite|secret|password|email|session)$/iu.test(parts[i - 1] ?? '')) return ':value';
    if (i > 1 && !/^(?:login|logout|register|me|session|approve|reject|return|cancel|status|search|list|update|items|edit|delete|summary|details)$/iu.test(segment)) return ':value';
    return /^[a-z][a-z_-]{0,27}$/iu.test(segment) ? segment : ':value';
  }).join('/');
}

function inferRequestPhase(owner, verb, pathname) {
  if (/\/(?:logout|signout|cleanup|reset)\b/iu.test(pathname)) return 'cleanup';
  if (/\/(?:login|signin|register|auth\/token|seed)\b/iu.test(pathname)) return 'setup';
  if (verb === 'GET' && (owner?.written || owner?.afterRestart)) return 'readback';
  if (/^(?:POST|PUT|PATCH|DELETE)$/u.test(verb)) return 'action';
  return 'action';
}

// Local comparison only. Neither a credential nor its fingerprint enters a published sample.
function sessionKey(headers) {
  const fields = Object.entries(headers)
    .filter(([k, v]) => /^(?:authorization|cookie|x-session-token|x-auth-token)$/iu.test(k) && String(v ?? '').trim())
    .map(([k, v]) => [k.toLowerCase(), String(v).trim()]).sort();
  return fields.length ? createHash('sha256').update(JSON.stringify(fields)).digest('hex') : null;
}

function sanitizePrincipalAlias(alias) {
  const value = String(alias ?? '').trim();
  return /^[a-zA-Z0-9_-]{1,24}$/u.test(value) ? value : null;
}

let traceRoom = 600;
function recordRequest(owner, start, method, url, status, meta = {}) {
  if (!owner) return;
  const durationMs = Number((performance.now() - start).toFixed(2));
  const stepIndex = owner.stepCounter ?? 0;
  owner.stepCounter = stepIndex + 1;
  if (status) {
    owner.recordedRequests = (owner.recordedRequests || 0) + 1;
    owner.durations.push(durationMs);
  }
  if (traceRoom > 0 && owner.requestLog.length < 40) {
    const verb = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/iu.test(method) ? method.toUpperCase() : 'OTHER';
    const phase = meta.phase || inferRequestPhase(owner, verb, url.pathname);
    const principalAlias = sanitizePrincipalAlias(meta.principalAlias);
    owner.requestLog.push({
      stepIndex,
      phase,
      method: verb,
      path: routeLabel(url),
      hasAuth: Boolean(meta.hasAuth),
      ...(meta.hasAuth ? { authConfirmed: meta.authConfirmed === true } : {}),
      ...(principalAlias ? { principalAlias } : {}),
      status,
      durationMs,
    });
    traceRoom--;
  } else owner.omittedRequests = (owner.omittedRequests || 0) + 1;
}

function observe(owner, verb, fingerprint, fault, status, text) {
  if (!owner) return;
  const evidence = owner.observations;
  evidence.statuses[status] = (evidence.statuses[status] ?? 0) + 1;
  const success = status >= 200 && status < 300;
  if (fault) {
    if (!fault.unchanged) throw Error('SQLite data changed during a failed request.');
    if (/taskflow_fixture_abort|SQLITE_(?:BUSY|CONSTRAINT)|\bat \S+ \([^)]*:\d+:\d+\)/u.test(text))
      throw Error('SQLite error leaked internal diagnostics.');
    if (status === (fault.mode === 'busy' ? 503 : 500)) {
      evidence.faults[fault.mode] = (evidence.faults[fault.mode] ?? 0) + 1;
      const failed = owner.pending.get(fingerprint) ?? new Set();
      failed.add(fault.mode);
      owner.pending.set(fingerprint, failed);
    }
  } else if (success && fingerprint) {
    owner.written = true;
    const failed = owner.pending.get(fingerprint);
    if (owner.pending.delete(fingerprint)) {
      evidence.retryWrites++;
      for (const mode of failed) evidence.retriedFaults[mode] = (evidence.retriedFaults[mode] ?? 0) + 1;
    }
  } else if (success && owner.afterRestart && verb === 'GET') {
    evidence.restartReads++;
  }
}

export function createSessionClient(principalAlias, authHeaders = {}) {
  const safeAlias = sanitizePrincipalAlias(principalAlias);
  const baseHeaders = authHeaders && typeof authHeaders === 'object' ? { ...authHeaders } : {};
  return {
    alias: safeAlias,
    requestJson(route, options = {}) {
      return requestJson(route, {
        ...options,
        principalAlias: options.principalAlias ?? safeAlias,
        headers: { ...baseHeaders, ...(options.headers || {}) },
      });
    },
  };
}

export async function requestJson(route, { method = 'GET', body, headers = {}, sqliteFault, principalAlias = null, phase = null } = {}) {
  const baseUrl = await getBaseUrl();
  const reqHeaders = { accept: 'application/json', ...headers };
  routeCookies(reqHeaders);
  const key = sessionKey(reqHeaders);
  let payload;
  if (body !== undefined) {
    reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const owner = current;
  const start = performance.now();
  const url = new URL(route, baseUrl);
  if (url.origin !== new URL(baseUrl).origin) throw Error('Only the current application origin is allowed.');
  const verb = method.toUpperCase();
  const writing = /^(POST|PUT|PATCH|DELETE)$/u.test(verb);
  const fingerprint = writing && createHash('sha256').update(JSON.stringify([verb, url.pathname, url.search, payload])).digest('hex');
  if (sqliteFault != null) {
    if (!writing || !owner || !['busy', 'abort'].includes(sqliteFault)) throw Error('Expected busy or abort on one write request.');
    await bridgeCall('POST', '/fixture/' + sqliteFault);
  }
  if (writing && owner) {
    if (owner.inFlight) owner.observations.concurrentWrites = true;
    owner.inFlight = (owner.inFlight ?? 0) + 1;
  }
  const sessions = acceptedSessions;
  const reqMeta = { hasAuth: Boolean(key), authConfirmed: sessions.has(key), principalAlias, phase };
  const observer = capacity;
  const entry = writing && owner && observer.start({ verb, url, body, alias: principalAlias });
  let response, text, fault;
  try {
    response = await fetch(url, { method, headers: reqHeaders, body: payload, redirect: 'manual' });
    text = await response.text();
  } catch (error) {
    recordRequest(owner, start, method, url, null, reqMeta);
    throw error;
  } finally {
    if (entry) observer.finish(entry, response?.status ?? null);
    if (writing && owner) owner.inFlight--;
    if (sqliteFault != null) fault = await bridgeCall('POST', '/fixture/end');
  }
  recordRequest(owner, start, method, url, response.status, reqMeta);
  observe(owner, verb, fingerprint, fault, response.status, text);
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (owner && verb === 'GET' && response.ok) observer.read(url.pathname + url.search, json);
  const wire = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
  const cookieHeader = wire.map(c => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
  const action = inferRequestPhase(owner, verb, url.pathname);
  if (response.ok && action === 'cleanup') sessions.clear();
  if (key && response.ok && action === 'action') sessions.add(key);
  if (key && response.status === 401) sessions.delete(key);
  if (response.ok && action === 'setup' && cookieHeader) sessions.add(sessionKey({ cookie: cookieHeader }));
  const setCookies = wire.map(appCookie);
  const responseHeaders = Object.fromEntries(response.headers.entries());
  if (setCookies.length) responseHeaders['set-cookie'] = setCookies.join(', ');
  return { status: response.status, headers: responseHeaders, setCookies, cookieHeader, text, json };
}
`;

export const TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { run } = require('node:test');
const path = require('node:path');
const requests = new Map();
require('node:diagnostics_channel').subscribe('taskflow.acceptance.http', ({ name, durations, requestLog, omittedRequests, recordedRequests, observations }) => {
  if (!requests.has(name)) requests.set(name, []);
  requests.get(name).push({ requestDurationsMs: durations, observations, requestLog, omittedRequests, recordedRequests: recordedRequests ?? durations?.length ?? 0 });
});

(async () => {
  const target = process.argv[2];
  const journal = process.env.TASKFLOW_PROGRESS === '1'
    ? item => require('node:fs').appendFileSync(path.join(__dirname, 'progress.jsonl'), JSON.stringify(item) + '\n')
    : () => {};
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const cases = [];
  const failures = [];
  for await (const event of run({ files: [path.resolve(target)], isolation: 'none', concurrency: 1 })) {
    if (event.type === 'test:dequeue' && event.data?.nesting === 0) journal({ start: event.data.name });
    if (event.type === 'test:pass' && event.data?.nesting === 0) {
      const isSkipped = Boolean(event.data.skip || event.data.todo);
      if (isSkipped) {
        skipped += 1;
      } else {
        passed += 1;
      }
      cases.push({
        name: event.data.name,
        passed: !isSkipped,
        skipped: isSkipped,
        line: event.data.line,
        durationMs: Math.round(event.data.details?.duration_ms ?? 0),
        ...(requests.get(event.data.name)?.shift() ?? { requestDurationsMs: [] }),
      });
    }
    if (event.type === 'test:fail') {
      if (event.data?.nesting === 0) {
        failed += 1;
        cases.push({
          name: event.data.name,
          passed: false,
          skipped: false,
          line: event.data.line,
          durationMs: Math.round(event.data.details?.duration_ms ?? 0),
          ...(requests.get(event.data.name)?.shift() ?? { requestDurationsMs: [] }),
        });
      }
      if (failures.length < 16) {
        const err = event.data?.details?.error;
        const cause = err?.cause ?? err;
        failures.push({
          name: event.data?.name ?? 'unknown',
          message: String(cause?.message ?? err?.message ?? 'assertion failed').slice(0, 800),
          stack: String(cause?.stack ?? err?.stack ?? '').slice(0, 1400),
        });
      }
    }
    if (event.data?.nesting === 0 && ['test:pass', 'test:fail'].includes(event.type)) journal({ finished: cases.at(-1) });
  }
  const ok = failed === 0 && passed > 0;
  process.stdout.write(JSON.stringify({ ok, passed, failed, skipped, cases, failures }));
  if (!ok) process.exitCode = 1;
})().catch(cause => {
  process.stdout.write(JSON.stringify({
    ok: false,
    passed: 0,
    failed: 1,
    cases: [],
    failures: [{ name: 'runner', message: String(cause?.message ?? 'runner crashed').slice(0, 800), stack: String(cause?.stack ?? '').slice(0, 1200) }],
  }));
  process.exitCode = 1;
});
`;
