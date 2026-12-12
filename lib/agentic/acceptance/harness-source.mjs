export const HARNESS_SOURCE = String.raw`
import assert from 'node:assert/strict';

const BRIDGE_URL = process.env.TASKFLOW_BRIDGE_URL;
const BRIDGE_TOKEN = process.env.TASKFLOW_BRIDGE_TOKEN;
const PLAYWRIGHT_URL = process.env.TASKFLOW_PLAYWRIGHT_URL;
let playwrightExpect;
export function expect(locator) {
  if (!playwrightExpect) throw new Error("Open a browser page before using Playwright assertions.");
  return playwrightExpect(locator);
}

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
const openedSessions = [];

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
  const baseUrl = await getBaseUrl();
  const reqHeaders = { accept: 'application/json', ...headers };
  let payload;
  if (body !== undefined) {
    reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const response = await fetch(new URL(route, baseUrl), {
    method,
    headers: reqHeaders,
    body: payload,
    redirect: 'manual',
  });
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
  if (process.env.TASKFLOW_EXPECT_URL) {
    const playwright = await import(process.env.TASKFLOW_EXPECT_URL);
    playwrightExpect = playwright.expect ?? playwright.default.expect;
  }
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
    if (reqUrl.startsWith(origin) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
      return route.continue();
    }
    externalRequests.push(reqUrl);
    return route.abort();
  });
  page.on('pageerror', err => pageErrors.push(String(err?.message || err)));
  page.on('console', msg => {
    if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
      consoleErrors.push(msg.text());
    }
  });

  await page.goto(new URL(path, status.url).href, { waitUntil: 'networkidle', timeout: 15_000 });

  const session = {
    page,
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
      try { await context.close(); } catch { /* ignore */ }
      try { await browser.close(); } catch { /* ignore */ }
    },
  };
  openedSessions.push(session);
  return session;
}

export async function closeAllPages() {
  while (openedSessions.length) {
    await openedSessions.pop().close();
  }
}
`;

export const TEST_RUNNER_SOURCE = String.raw`
'use strict';
const { run } = require('node:test');
const path = require('node:path');

(async () => {
  const target = process.argv[2];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const cases = [];
  const failures = [];
  for await (const event of run({ files: [path.resolve(target)], isolation: 'none', concurrency: 1 })) {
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
