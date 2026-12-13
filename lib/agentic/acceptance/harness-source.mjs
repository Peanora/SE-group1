export const HARNESS_SOURCE = String.raw`
import { beforeEach, afterEach } from 'node:test';
import { channel } from 'node:diagnostics_channel';

const samples = channel('taskflow.acceptance.http');
let current = null;
beforeEach(ctx => {
  if (!current) current = { name: ctx.name, durations: [], requestLog: [], recordedRequests: 0 };
});
afterEach(ctx => {
  if (current?.name === ctx.name) {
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
  return cachedStatus.url;
}

export async function resetApp() {
  cachedStatus = await bridgeCall('POST', '/reset');
  wireCookies.clear();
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

let traceRoom = 600;
function recordRequest(owner, start, method, url, status) {
  if (!owner) return;
  const durationMs = Number((performance.now() - start).toFixed(2));
  if (status) {
    owner.recordedRequests = (owner.recordedRequests || 0) + 1;
    owner.durations.push(durationMs);
  }
  if (traceRoom > 0 && owner.requestLog.length < 40) {
    const verb = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/iu.test(method) ? method.toUpperCase() : 'OTHER';
    owner.requestLog.push({ method: verb, path: routeLabel(url), status, durationMs });
    traceRoom--;
  } else owner.omittedRequests = (owner.omittedRequests || 0) + 1;
}

export async function requestJson(route, { method = 'GET', body, headers = {} } = {}) {
  const baseUrl = await getBaseUrl();
  const reqHeaders = { accept: 'application/json', ...headers };
  routeCookies(reqHeaders);
  let payload;
  if (body !== undefined) {
    reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const owner = current;
  const start = performance.now();
  const url = new URL(route, baseUrl);
  let response, text;
  try {
    response = await fetch(url, { method, headers: reqHeaders, body: payload, redirect: 'manual' });
    text = await response.text();
  } catch (error) {
    recordRequest(owner, start, method, url, null);
    throw error;
  }
  recordRequest(owner, start, method, url, response.status);
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  const wire = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
  const cookieHeader = wire.map(c => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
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
require('node:diagnostics_channel').subscribe('taskflow.acceptance.http', ({ name, durations, requestLog, omittedRequests, recordedRequests }) => {
  if (!requests.has(name)) requests.set(name, []);
  requests.get(name).push({ requestDurationsMs: durations, requestLog, omittedRequests, recordedRequests: recordedRequests ?? durations?.length ?? 0 });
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
