import { PLATFORM_TOOLS } from './platform-tools.mjs';

export const MAX_FAILURE_SCREENSHOTS = 4;
export const MAX_PNG_BYTES = 512 * 1024;

export const HARNESS_SOURCE = String.raw`
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE_URL = process.env.TASKFLOW_BRIDGE_URL;
const BRIDGE_TOKEN = process.env.TASKFLOW_BRIDGE_TOKEN;
const PLAYWRIGHT_URL = process.env.TASKFLOW_PLAYWRIGHT_URL;

if (!BRIDGE_URL || !BRIDGE_TOKEN) {
  throw new Error('Platform acceptance bridge is not configured.');
}

async function checkedFetch(url, options, phase) {
  try {
    return await fetch(url, options);
  } catch (error) {
    const code = error.cause?.code ?? error.code ?? 'connection_failed';
    throw new Error('Acceptance environment: ' + phase + ' transport failed (' + code + ')');
  }
}

async function bridgeCall(method, route) {
  const res = await checkedFetch(new URL(route, BRIDGE_URL), {
    method,
    headers: { 'x-taskflow-token': BRIDGE_TOKEN },
  }, 'bridge ' + route);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || 'Acceptance bridge error');
  return data;
}

${PLATFORM_TOOLS}

const events = [];
const viewports = new Set();
export function openedViewports() { return [...viewports]; }
export function takeObservations() { return events.splice(0); }
function recordObservation(event) {
  events.push(event);
  if (events.length > 24) events.shift();
}
function observe(method, url, status) {
  const path = new URL(url).pathname.replace(/\/[\w-]{20,}/gu, '/_').slice(0, 128);
  const keys = [...new URL(url).searchParams.keys()].filter(k => /^[a-zA-Z_]{1,24}$/u.test(k)).slice(0, 8);
  recordObservation({ method, path, status, at: Date.now(), ...(keys.length && { queryKeys: keys }) });
}

let cachedStatus = null;
const openedSessions = [];
const screenshotDirectory = fileURLToPath(new URL('./screenshots/', import.meta.url));
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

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
  return cachedStatus.url;
}

export async function requestJson(route, { method = 'GET', body, headers = {} } = {}) {
  const { url: baseUrl, applicationApi } = await bridgeCall('GET', '/status');
  const reqHeaders = { accept: 'application/json', ...headers };
  let payload;
  if (body !== undefined) {
    reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const url = new URL(route, baseUrl);
  if (url.origin !== new URL(baseUrl).origin) throw new Error('Only local application routes are allowed');
  const target = applicationApi ? new URL('/application' + url.pathname + url.search, BRIDGE_URL) : url;
  if (applicationApi) reqHeaders['x-taskflow-token'] = BRIDGE_TOKEN;
  const response = await checkedFetch(target, {
    method, headers: reqHeaders, body: payload, redirect: 'manual',
  }, 'application');
  const runtimeError = applicationApi && response.headers.get('x-taskflow-runtime-error');
  if (runtimeError) throw new Error('Acceptance environment: runtime request failed (' + runtimeError + ')');
  observe(method, url, response.status);
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
  const cookieHeader = setCookies.map(c => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), setCookies, cookieHeader, text, json };
}

export async function openPage({ viewport = 'desktop', path = '/' } = {}) {
  const status = await bridgeCall('GET', '/status');
  if (!status.wsEndpoint || !PLAYWRIGHT_URL) {
    throw new Error('Browser runtime is not available for this test run.');
  }
  const pw = await import(PLAYWRIGHT_URL);
  const chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium) throw new Error('Playwright chromium driver not found.');
  const browser = await chromium.connect(status.wsEndpoint, { timeout: 10_000 });
  const size = viewport === 'mobile' ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await browser.newContext({ viewport: size, locale: 'zh-CN' });
  const page = await context.newPage();
  const origin = new URL(status.url).origin;
  const consoleErrors = [];
  const pageErrors = [];
  const externalRequests = [];

  await page.route('**/*', route => {
    const reqUrl = route.request().url();
    if (new URL(reqUrl).origin === origin || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
      return route.continue();
    }
    externalRequests.push(reqUrl);
    return route.abort();
  });
  page.on('pageerror', err => pageErrors.push(String(err?.stack || err?.message || err)));
  page.on('console', msg => {
    if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
      const location = msg.location();
      const source = location.url ? ' (' + location.url + ':' + (location.lineNumber + 1) + ':' + (location.columnNumber + 1) + ')' : '';
      consoleErrors.push(msg.text() + source);
    }
  });

  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === origin) observe(response.request().method(), url, response.status());
  });
  const session = {
    observations: events,
    page,
    viewport,
    context,
    baseUrl: status.url,
    consoleErrors,
    pageErrors,
    externalRequests,
    async assertNoOverflow() {
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      assert.ok(
        dims.scrollWidth <= dims.innerWidth + 1,
        'Horizontal overflow detected on ' + viewport + ': scrollWidth=' + dims.scrollWidth + ' > innerWidth=' + dims.innerWidth,
      );
    },
    assertClean() {
      assert.deepEqual(pageErrors, [], 'Unexpected uncaught page errors: ' + pageErrors.join('; '));
      assert.deepEqual(consoleErrors, [], 'Unexpected console errors: ' + consoleErrors.join('; '));
      assert.deepEqual(externalRequests, [], 'Disallowed external network requests: ' + externalRequests.join('; '));
    },
    async close() {
      const index = openedSessions.indexOf(session);
      if (index >= 0) openedSessions.splice(index, 1);
      try { await context.close(); } catch { /* ignore */ }
      try { await browser.close(); } catch { /* ignore */ }
    },
  };
  openedSessions.push(session);
  await page.goto(new URL(path, status.url).href, { waitUntil: 'load', timeout: 15_000 });
  if (typeof page.waitForLoadState === 'function') {
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
  }
  viewports.add(size.width === 390 ? 'mobile' : 'desktop');
  await captureEvidence(session, 'opened').catch(() => {});
  return session;
}

async function captureFailureScreenshots(sessions, testName, screenshots) {
  for (const { page, viewport } of sessions) {
    if (screenshots.length >= ${MAX_FAILURE_SCREENSHOTS}) break;
    try {
      if (page.isClosed?.() || typeof page.screenshot !== 'function') continue;
      const png = Buffer.from(await page.screenshot({ type: 'png', timeout: 1500 }));
      if (png.length > ${MAX_PNG_BYTES} || !png.subarray(0, 8).equals(pngSignature)) continue;
      const filename = 'failure-' + (screenshots.length + 1) + '.png';
      await mkdir(screenshotDirectory, { recursive: true, mode: 0o700 });
      await writeFile(path.join(screenshotDirectory, filename), png, { flag: 'wx', mode: 0o600 });
      screenshots.push({ filename, viewport, testName });
    } catch { /* Page may have closed or screenshot timed out. */ }
  }
}

export async function recordBrowserFailure(testName, screenshots) {
  const sessions = [...openedSessions].reverse();
  try {
    for (const session of sessions) await captureEvidence(session, 'failed').catch(() => {});
    await captureFailureScreenshots(sessions, testName, screenshots);
  } finally {
    await Promise.all(sessions.map(session => session.close()));
  }
}

export async function closeAllPages() {
  while (openedSessions.length) {
    await openedSessions.pop().close();
  }
}
`;

export const TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { run, afterEach, beforeEach } = require('node:test');
const path = require('node:path');

(async () => {
  const target = process.argv[2];
  const harness = process.env.TASKFLOW_BRIDGE_URL ? await import('./harness.mjs') : null;
  const started = process.hrtime.bigint();
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const cases = [];
  const failures = [];
  const screenshots = [];
  const stop = process.env.TASKFLOW_STOP_ON_FAILURE === '1';
  // The event stream can be buffered until later tests already ran.
  // Install hooks on this runner before it imports the test file.
  function setup() {
    if (!stop) return;
    let blocked = false;
    afterEach(t => { if (!t.passed) blocked = true; });
    beforeEach(() => { if (blocked) throw new Error('Stopped after first failure'); });
  }
  for await (const event of run({ files: [path.resolve(target)], isolation: 'none', concurrency: 1, setup })) {
    if (event.type === 'test:pass' && event.data?.nesting === 0) {
      const observations = harness?.takeObservations().slice(-6);
      const isSkipped = Boolean(event.data.skip || event.data.todo);
      if (isSkipped) {
        skipped += 1;
      } else {
        passed += 1;
      }
      cases.push({
        name: event.data.name,
        passed: !isSkipped,
        ...(observations?.some(item => item.action) && { observations }),
        skipped: isSkipped,
        durationMs: Math.round(event.data.details?.duration_ms ?? 0),
      });
    }
    if (event.type === 'test:fail') {
      if (stop && failures.length) continue;
      if (event.data?.nesting === 0) {
        failed += 1;
        cases.push({
          name: event.data.name,
          passed: false,
          skipped: false,
          durationMs: Math.round(event.data.details?.duration_ms ?? 0),
        });
      }
      await harness?.recordBrowserFailure(event.data?.name ?? 'unknown', screenshots);
      if (failures.length < 16) {
        const err = event.data?.details?.error;
        const cause = err?.cause ?? err;
        failures.push({
          name: event.data?.name ?? 'unknown',
          observations: harness?.takeObservations().slice(-12),
          message: String(cause?.message ?? err?.message ?? 'assertion failed').slice(0, 800),
          stack: String(cause?.stack ?? err?.stack ?? '').slice(0, 1400),
        });
      }
    }
  }
  await harness?.closeAllPages();
  const viewports = harness?.openedViewports() ?? [];
  if (!failed && process.env.TASKFLOW_REQUIRE_VIEWPORTS && viewports.length !== 2) {
    failed += 1;
    failures.push({ name: 'viewport coverage', message: 'Expected desktop and mobile pages. Opened: ' + viewports.join(', ') });
  }
  const ok = failed === 0 && passed > 0;
  const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
  process.stdout.write(JSON.stringify({ ok, passed, failed, skipped, cases, failures, screenshots, viewports, durationMs }));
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
