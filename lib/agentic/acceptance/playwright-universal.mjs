import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { analyzeVisualHeuristics } from './visual-critic.mjs';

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
    const canvas = document.querySelector('canvas');
    const rect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      title: document.title || '',
      textLength: text.length,
      interactiveCount: interactive,
      canvasCount: canvases,
      hasPrimaryCanvas: rect.width >= 320 && rect.height >= 240,
      clippedWhiteRatio: 0,
      upperVoidBlackRatio: 0,
      horizontalOverflowPx: overflow,
    };
  });
}

async function sampleScreenshotPixels(context, pngBuffer) {
  const helper = await context.newPage();
  try {
    const dataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`;
    return await helper.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const probe = document.createElement('canvas');
      probe.width = 64;
      probe.height = 40;
      const ctx = probe.getContext('2d');
      if (!ctx) return { clippedWhiteRatio: 0, upperVoidBlackRatio: 0 };
      ctx.drawImage(img, 0, 0, 64, 40);
      const data = ctx.getImageData(0, 0, 64, 40).data;
      let white = 0;
      let upperBlack = 0;
      for (let i = 0; i < 2560; i++) {
        const o = i * 4;
        if (Math.min(data[o], data[o + 1], data[o + 2]) >= 248) white += 1;
        if (i < 768 && Math.max(data[o], data[o + 1], data[o + 2]) <= 16) upperBlack += 1;
      }
      return {
        clippedWhiteRatio: Number((white / 2560).toFixed(4)),
        upperVoidBlackRatio: Number((upperBlack / 768).toFixed(4)),
      };
    }, dataUrl);
  } finally {
    await helper.close().catch(() => {});
  }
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

function buildProbeFailures(dom, pageErrors, consoleErrors, enforceVisualGate = false) {
  const failures = [];
  const whiteScreen = dom.textLength === 0 && dom.interactiveCount === 0 && dom.canvasCount === 0;
  if (pageErrors.length) failures.push({ name: 'pageerror', message: pageErrors.join('; ') });
  if (consoleErrors.length) failures.push({ name: 'console-error', message: consoleErrors.join('; ') });
  if (whiteScreen) failures.push({ name: 'white-screen', message: '页面渲染为空白（无正文、无交互控件、无画布）' });
  if (dom.horizontalOverflowPx > 1) failures.push({ name: 'overflow', message: `存在横向溢出 ${dom.horizontalOverflowPx}px` });
  const visualQuality = dom.hasPrimaryCanvas ? analyzeVisualHeuristics(dom) : { ok: true, defects: [], directives: [] };
  if (enforceVisualGate && !visualQuality.ok) {
    failures.push({ name: 'visual-quality', message: `${visualQuality.defects.join('；')} 建议：${visualQuality.directives.join('；')}` });
  }
  return { failures, visualQuality };
}

async function runBrowserCheckSession(browser, targetUrl, extraOrigins, timeoutMs, screenshotPath = null) {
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
  if (dom.hasPrimaryCanvas || screenshotPath) {
    const shotOpts = screenshotPath ? { path: screenshotPath, type: 'png' } : { type: 'png' };
    const pngBuffer = await page.screenshot(shotOpts).catch(() => null);
    if (pngBuffer && dom.hasPrimaryCanvas) {
      const stats = await sampleScreenshotPixels(context, pngBuffer).catch(() => null);
      if (stats) Object.assign(dom, stats);
    }
  }
  await context.close();
  return { dom, pageErrors, consoleErrors, blockedOrigins };
}

function formatProbeResult(dom, failures, blockedOrigins, durationMs, visualQuality = null, screenshotPath = null) {
  const ok = failures.length === 0;
  return {
    runner: 'playwright-universal',
    verificationKind: 'browser_health_probe',
    realBrowserExecuted: true,
    probeOnly: true,
    interactionVerified: false,
    ok,
    skipped: false,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : failures.length,
    notRun: 0,
    dom,
    visualQuality,
    ...(screenshotPath ? { screenshotPath } : {}),
    blockedOrigins,
    cases: [{
      name: '真实浏览器页面加载、脚本异常与白屏健康探针（不含业务交互）',
      evidencePurpose: 'browser_health_probe',
      isProbeOnly: true,
      passed: ok,
      skipped: false,
      pageChecked: true,
      assertions: 4,
      durationMs,
    }],
    failures,
  };
}

const STEP_HANDLERS = {
  async fill(page, step, { timeoutMs }) {
    await page.fill(step.selector, String(step.value ?? ''), { timeout: timeoutMs });
    return 1;
  },
  async click(page, step, { timeoutMs }) {
    await page.click(step.selector, { timeout: timeoutMs });
    return 1;
  },
  async select(page, step, { timeoutMs }) {
    await page.selectOption(step.selector, String(step.value ?? ''), { timeout: timeoutMs });
    return 1;
  },
  async waitForSelector(page, step, { timeoutMs }) {
    await page.waitForSelector(step.selector, { timeout: timeoutMs });
    return 0;
  },
  async assertText(page, step, { timeoutMs }) {
    await page.waitForFunction(
      txt => (document.body?.innerText || '').includes(txt),
      String(step.text ?? ''),
      { timeout: timeoutMs },
    );
    return 0;
  },
  async reload(page, _step, { timeoutMs }) {
    await page.reload({ waitUntil: 'networkidle', timeout: timeoutMs });
    return 1;
  },
  async restart(page, _step, { timeoutMs, getRuntime, setRuntime, targetUrl }) {
    const rt = getRuntime();
    if (!rt || typeof rt.restart !== 'function') throw new Error('当前运行时不支持 restart 持久化验收');
    const nextRt = await rt.restart();
    setRuntime(nextRt);
    await page.goto(nextRt.url || targetUrl, { waitUntil: 'networkidle', timeout: timeoutMs });
    return 1;
  },
};

async function runInteractiveStep(page, step, ctx) {
  const type = String(step?.type || '');
  const handler = STEP_HANDLERS[type];
  if (!handler) throw new Error(`不支持的交互验收动作类型：${type}`);
  return handler(page, step, ctx);
}

async function runScenarioApiChecks(apiChecks, getRuntime) {
  let count = 0;
  const rt = getRuntime();
  for (const apiCheck of apiChecks || []) {
    if (!rt || typeof rt.request !== 'function') throw new Error('缺少运行时 API 请求能力');
    const res = await rt.request({ method: apiCheck.method || 'GET', path: apiCheck.path, body: apiCheck.body });
    if (apiCheck.expectedStatus != null && res.status !== apiCheck.expectedStatus) {
      throw new Error(`API ${apiCheck.method || 'GET'} ${apiCheck.path} 期望 ${apiCheck.expectedStatus}，实际 ${res.status}`);
    }
    count += 1;
  }
  return count;
}

function assertScenarioClean(pageErrors, consoleErrors, actionsCount) {
  if (pageErrors.length) throw new Error(`页面未捕获异常：${pageErrors.join('; ')}`);
  if (consoleErrors.length) throw new Error(`控制台错误：${consoleErrors.join('; ')}`);
  if (actionsCount === 0) throw new Error('场景未执行任何真实交互操作，不能认定为业务 E2E 通过');
}

async function runSingleInteractiveScenario(context, scenario, opts) {
  const { targetUrl, timeoutMs, getRuntime, setRuntime } = opts;
  const startedAt = Date.now();
  const label = scenario.name || scenario.id || '交互业务场景';
  const pageErrors = [];
  const consoleErrors = [];
  const page = await context.newPage();
  page.on('pageerror', err => pageErrors.push(String(err ? err.message || err : 'pageerror')));
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  let actionsCount = 0;
  try {
    const startPath = scenario.path ? new URL(scenario.path, targetUrl).href : targetUrl;
    await page.goto(startPath, { waitUntil: 'networkidle', timeout: timeoutMs });
    for (const step of scenario.actions || []) {
      actionsCount += await runInteractiveStep(page, step, { timeoutMs, getRuntime, setRuntime, targetUrl });
    }
    actionsCount += await runScenarioApiChecks(scenario.apiChecks, getRuntime);
    assertScenarioClean(pageErrors, consoleErrors, actionsCount);
    return {
      ok: true,
      actionsCount,
      caseEntry: { name: label, passed: true, skipped: false, interactiveActions: actionsCount, durationMs: Date.now() - startedAt },
    };
  } catch (err) {
    return {
      ok: false,
      actionsCount,
      caseEntry: { name: label, passed: false, skipped: false, interactiveActions: actionsCount, durationMs: Date.now() - startedAt },
      failure: { name: label, message: String(err?.message || err) },
    };
  } finally {
    await page.close().catch(() => {});
  }
}

function buildEmptyInteractiveResult() {
  return {
    runner: 'playwright-universal-e2e',
    verificationKind: 'browser_interactive_e2e',
    realBrowserExecuted: false,
    probeOnly: false,
    interactionVerified: false,
    interactiveActionsCount: 0,
    ok: false,
    skipped: false,
    passed: 0,
    failed: 1,
    notRun: 0,
    cases: [],
    failures: [{ name: 'missing-scenarios', message: '未提供可执行的业务交互场景，拒绝通过 L3 验收' }],
  };
}

async function runInteractiveSuiteInBrowser(browser, validScenarios, { targetUrl, extraOrigins, timeoutMs, getRuntime, setRuntime, staticResponse }) {
  const primaryOrigin = new URL(targetUrl).origin;
  const blockedOrigins = [];
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  await context.route('**/*', route => {
    if (staticResponse) return staticResponse(route);
    const rt = getRuntime();
    const currentOrigin = rt?.url ? new URL(rt.url).origin : primaryOrigin;
    if (isAllowedLocalOrigin(route.request().url(), currentOrigin, extraOrigins)) return route.continue();
    blockedOrigins.push(route.request().url());
    return route.abort();
  });
  const cases = [];
  const failures = [];
  let interactiveActionsCount = 0;
  for (const scenario of validScenarios) {
    const res = await runSingleInteractiveScenario(context, scenario, { targetUrl, timeoutMs, getRuntime, setRuntime });
    interactiveActionsCount += res.actionsCount;
    cases.push(res.caseEntry);
    if (res.failure) failures.push(res.failure);
  }
  await context.close();
  return { cases, failures, interactiveActionsCount, blockedOrigins };
}

function formatInteractiveSuiteResult({ cases, failures, interactiveActionsCount, blockedOrigins }) {
  const passed = cases.filter(c => c.passed).length;
  const ok = failures.length === 0 && passed > 0 && interactiveActionsCount > 0;
  return {
    runner: 'playwright-universal-e2e',
    verificationKind: 'browser_interactive_e2e',
    realBrowserExecuted: true,
    probeOnly: false,
    interactionVerified: ok,
    interactiveActionsCount,
    ok,
    skipped: false,
    passed,
    failed: failures.length,
    notRun: 0,
    blockedOrigins,
    cases,
    failures,
  };
}

function normalizeInteractiveOptions(options) {
  const src = options || {};
  return {
    adapter: src.adapter || null,
    url: src.url || null,
    scenarios: Array.isArray(src.scenarios) ? src.scenarios.filter(Boolean) : [],
    allowedOrigins: src.allowedOrigins || [],
    timeoutMs: src.timeoutMs || 25_000,
    launchBrowser: src.launchBrowser || null,
    staticResponse: src.staticResponse,
  };
}

/**
 * Real interactive headless browser E2E runner for ANY stack via ProjectAdapter.
 * Executes real clicks, form fills, assertions, API checks, and server restarts for true L3 verification.
 * @param {any} [options]
 */
export async function runUniversalInteractiveE2e(options) {
  const opts = normalizeInteractiveOptions(options);
  if (!opts.scenarios.length) return buildEmptyInteractiveResult();
  let runtime = null;
  let browser = null;
  try {
    if (!opts.url && opts.adapter) runtime = await opts.adapter.start({ timeoutMs: opts.timeoutMs });
    const targetUrl = opts.url || runtime?.url;
    if (!targetUrl) throw new Error('缺少可访问的本地 Web URL');
    const extraOrigins = resolveExtraLocalOrigins(runtime, opts.allowedOrigins);
    browser = await launchProbeBrowser(opts.launchBrowser);
    const suite = await runInteractiveSuiteInBrowser(browser, opts.scenarios, {
      targetUrl,
      extraOrigins,
      staticResponse: opts.staticResponse,
      timeoutMs: opts.timeoutMs,
      getRuntime: () => runtime,
      setRuntime: next => { runtime = next; },
    });
    return formatInteractiveSuiteResult(suite);
  } finally {
    await browser?.close().catch(() => {});
    await runtime?.stop().catch(() => {});
  }
}

function normalizeProbeOptions(options = {}) {
  return {
    adapter: options.adapter ?? null,
    url: options.url ?? null,
    allowedOrigins: options.allowedOrigins ?? [],
    timeoutMs: options.timeoutMs ?? 20_000,
    launchBrowser: options.launchBrowser ?? null,
    enforceVisualGate: Boolean(options.enforceVisualGate),
    screenshotPath: options.screenshotPath ?? null,
  };
}

/**
 * Real headless browser verification against ANY URL exposed by a ProjectAdapter
 * (React, Vue, FastAPI, Express, or existing brownfield web repository).
 * Catches white-screen crashes, uncaught pageerrors, console errors, external leaks, and overflow.
 * @param {any} options
 */
export async function runUniversalBrowserProbe(options = {}) {
  const cfg = normalizeProbeOptions(options);
  const startedAt = Date.now();
  let runtime = null;
  let browser = null;

  try {
    if (!cfg.url && cfg.adapter) runtime = await cfg.adapter.start({ timeoutMs: cfg.timeoutMs });
    const targetUrl = cfg.url || (runtime && runtime.url);
    if (!targetUrl) throw new Error('缺少可访问的本地 Web URL');
    const extraOrigins = resolveExtraLocalOrigins(runtime, cfg.allowedOrigins);
    browser = await launchProbeBrowser(cfg.launchBrowser);
    const { dom, pageErrors, consoleErrors, blockedOrigins } = await runBrowserCheckSession(browser, targetUrl, extraOrigins, cfg.timeoutMs, cfg.screenshotPath);
    const { failures, visualQuality } = buildProbeFailures(dom, pageErrors, consoleErrors, cfg.enforceVisualGate);
    return formatProbeResult(dom, failures, blockedOrigins, Date.now() - startedAt, visualQuality, cfg.screenshotPath);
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
