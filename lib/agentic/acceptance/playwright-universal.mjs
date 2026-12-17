import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';

const LOCAL_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/u;

function isAllowedLocalOrigin(urlText, primaryOrigin, extraOrigins) {
  try {
    const parsed = new URL(urlText);
    if (['data:', 'blob:', 'about:'].includes(parsed.protocol)) return true;
    return parsed.origin === primaryOrigin || extraOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}

async function inspectPageHealth(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || '').trim();
    const interactive = document.querySelectorAll('button, a, input, select, textarea, [role="button"]').length;
    const canvases = document.querySelectorAll('canvas, svg').length;
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    return {
      title: document.title || '',
      textLength: text.length,
      interactiveCount: interactive,
      canvasCount: canvases,
      horizontalOverflowPx: overflow,
    };
  });
}

async function launchProbeBrowser(launchBrowser) {
  if (typeof launchBrowser === 'function') return launchBrowser();
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch {
    return chromium.launch({ headless: true });
  }
}

function resolveExtraLocalOrigins(runtime, allowedOrigins) {
  const list = [...((runtime && runtime.allowedOrigins) || []), ...(allowedOrigins || [])];
  return new Set(list.filter(o => LOCAL_ORIGIN_RE.test(String(o || ''))));
}

function buildProbeFailures(dom, pageErrors, consoleErrors) {
  const failures = [];
  const whiteScreen = dom.textLength === 0 && dom.interactiveCount === 0 && dom.canvasCount === 0;
  if (pageErrors.length) failures.push({ name: 'pageerror', message: pageErrors.join('; ') });
  if (consoleErrors.length) failures.push({ name: 'console-error', message: consoleErrors.join('; ') });
  if (whiteScreen) failures.push({ name: 'white-screen', message: '页面渲染为空白（无正文、无交互控件、无画布）' });
  if (dom.horizontalOverflowPx > 1) failures.push({ name: 'overflow', message: `存在横向溢出 ${dom.horizontalOverflowPx}px` });
  return failures;
}

async function runBrowserCheckSession(browser, targetUrl, extraOrigins, timeoutMs) {
  const primaryOrigin = new URL(targetUrl).origin;
  const pageErrors = [];
  const consoleErrors = [];
  const blockedOrigins = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    if (isAllowedLocalOrigin(route.request().url(), primaryOrigin, extraOrigins)) return route.continue();
    blockedOrigins.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', err => pageErrors.push(String(err ? err.message || err : 'pageerror')));
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: timeoutMs });
  const dom = await inspectPageHealth(page);
  await context.close();
  return { dom, pageErrors, consoleErrors, blockedOrigins };
}

function formatProbeResult(dom, failures, blockedOrigins, durationMs) {
  const ok = failures.length === 0;
  return {
    runner: 'playwright-universal',
    realBrowserExecuted: true,
    ok,
    skipped: false,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : failures.length,
    notRun: 0,
    dom,
    blockedOrigins,
    cases: [{
      name: '真实浏览器加载、脚本异常与白屏拦截验收',
      passed: ok,
      skipped: false,
      pageChecked: true,
      assertions: 4,
      durationMs,
    }],
    failures,
  };
}

/**
 * Real headless browser verification against ANY URL exposed by a ProjectAdapter
 * (React, Vue, FastAPI, Express, or existing brownfield web repository).
 * Catches white-screen crashes, uncaught pageerrors, console errors, external leaks, and overflow.
 * @param {any} options
 */
export async function runUniversalBrowserProbe(options = {}) {
  const { adapter = null, url = null, allowedOrigins = [], timeoutMs = 20_000, launchBrowser = null } = options;
  const startedAt = Date.now();
  let runtime = null;
  let browser = null;

  try {
    if (!url && adapter) runtime = await adapter.start({ timeoutMs });
    const targetUrl = url || (runtime && runtime.url);
    if (!targetUrl) throw new Error('缺少可访问的本地 Web URL');
    const extraOrigins = resolveExtraLocalOrigins(runtime, allowedOrigins);
    browser = await launchProbeBrowser(launchBrowser);
    const { dom, pageErrors, consoleErrors, blockedOrigins } = await runBrowserCheckSession(browser, targetUrl, extraOrigins, timeoutMs);
    const failures = buildProbeFailures(dom, pageErrors, consoleErrors);
    return formatProbeResult(dom, failures, blockedOrigins, Date.now() - startedAt);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (runtime) await runtime.stop().catch(() => {});
  }
}

/**
 * Host-owned HTTP lifecycle bridge enabling native Playwright fixtures (`/reset`, `/restart`)
 * to drive ANY `ProjectAdapter` instead of only legacy zero-dep Node Web.
 * @param {any} adapter
 */
export async function startUniversalPlaywrightBridge(adapter) {
  const token = randomBytes(16).toString('hex');
  let runtime = null;
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-taskflow-token'] !== token) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    try {
      if (req.url === '/reset') {
        if (runtime) await runtime.stop();
        runtime = await adapter.start();
      } else if (req.url === '/restart') {
        runtime = runtime ? await runtime.restart() : await adapter.start();
      } else {
        res.writeHead(404).end('Not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ url: runtime.url, allowedOrigins: runtime.allowedOrigins || [] }));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message || err) }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const bridgeUrl = `http://127.0.0.1:${addr.port}`;
  return {
    bridgeUrl,
    token,
    async close() {
      if (runtime) await runtime.stop().catch(() => {});
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}
