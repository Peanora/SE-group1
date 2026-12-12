export const HARNESS_SOURCE = String.raw`
import { beforeEach, afterEach } from 'node:test';
import { channel } from 'node:diagnostics_channel';

const samples = channel('taskflow.acceptance.http');
let current = null;
beforeEach(ctx => {
  if (!current) current = { name: ctx.name, durations: [] };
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
  const response = await fetch(new URL(route, baseUrl), {
    method,
    headers: reqHeaders,
    body: payload,
    redirect: 'manual',
  });
  const text = await response.text();
  owner?.durations.push(Number((performance.now() - start).toFixed(2)));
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
require('node:diagnostics_channel').subscribe('taskflow.acceptance.http', ({ name, durations }) => {
  if (!requests.has(name)) requests.set(name, []);
  requests.get(name).push(durations);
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
        durationMs: Math.round(event.data.details?.duration_ms ?? 0),
        requestDurationsMs: requests.get(event.data.name)?.shift() ?? [],
      });
    }
    if (event.type === 'test:fail') {
      if (event.data?.nesting === 0) {
        failed += 1;
        cases.push({
          name: event.data.name,
          passed: false,
          skipped: false,
          durationMs: Math.round(event.data.details?.duration_ms ?? 0),
          requestDurationsMs: requests.get(event.data.name)?.shift() ?? [],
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
