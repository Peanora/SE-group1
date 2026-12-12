import { rm } from 'node:fs/promises';
import path from 'node:path';
import { minimalEnv } from '../../runtime/managed-process.mjs';
import { startWebRuntime } from '../../runtime/web-runtime.mjs';
import { scrubHostPaths } from './workspace.mjs';

const EDGE_LAUNCH_ARGS = [
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-extensions',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

async function launchHeadlessEdge(timeoutMs) {
  const pw = await import('playwright-core');
  const chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium) throw new Error('Playwright chromium driver unavailable.');
  return chromium.launch({
    channel: 'msedge',
    headless: true,
    chromiumSandbox: true,
    env: minimalEnv(),
    timeout: Math.min(10_000, timeoutMs),
    args: EDGE_LAUNCH_ARGS,
  });
}

async function attachSmokeListeners(page, origin, name, result) {
  await page.route('**/*', route => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith(origin) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
      return route.continue();
    }
    result.failedRequests.push(`blocked external request: ${reqUrl}`);
    return route.abort();
  });
  page.on('pageerror', err => {
    const stack = typeof err?.stack === 'string'
      ? err.stack.split('\n').slice(0, 5).map(l => l.replace(new RegExp(origin.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu'), '')).join(' | ')
      : String(err?.message || err);
    result.pageErrors.push(`[${name}] ${stack.slice(0, 500)}`);
  });
  page.on('console', msg => {
    if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
      result.consoleErrors.push(`[${name}] ${msg.text().slice(0, 300)}`);
    }
  });
  page.on('response', res => {
    const pathname = new URL(res.url()).pathname;
    if (pathname.endsWith('/favicon.ico')) return;
    // On initial unauthenticated load of auth-gated apps, HTTP 401 on /api/* (e.g. GET /api/auth/me) is expected.
    if (res.status() === 401 && pathname.startsWith('/api/')) return;
    if (res.status() >= 400) {
      result.failedRequests.push(`[${name}] HTTP ${res.status()} ${pathname}`);
    }
  });
}

async function evaluateSmokeDom(page) {
  return page.evaluate(() => {
    const visibleTestIds = [];
    const hiddenTestIds = [];
    for (const el of document.querySelectorAll('[data-testid]')) {
      const id = el.getAttribute('data-testid');
      if (!id) continue;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const isHidden = el.hidden || style.display === 'none' || style.visibility === 'hidden' || (rect.width === 0 && rect.height === 0);
      if (isHidden) {
        if (hiddenTestIds.length < 40) hiddenTestIds.push(id);
      } else if (visibleTestIds.length < 40) {
        visibleTestIds.push(id);
      }
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      textLen: (document.body?.innerText || '').trim().length,
      title: document.title || '',
      styleSheetsLoaded: document.styleSheets?.length ?? 0,
      interactiveControls: document.querySelectorAll('button, input, select, textarea, a[href]').length,
      visibleTestIds,
      hiddenTestIds,
    };
  });
}

async function gotoAndSettle(page, href, timeout) {
  await page.goto(href, { waitUntil: 'load', timeout });
  if (typeof page.waitForLoadState === 'function') {
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
  }
}

async function captureAriaSnapshot(page) {
  if (typeof page?.locator !== 'function') return '';
  const body = page.locator('body');
  if (typeof body?.ariaSnapshot !== 'function') return '';
  const raw = await body.ariaSnapshot({ timeout: 3000 }).catch(() => '');
  return typeof raw === 'string' ? raw.trim().slice(0, 3200) : '';
}

async function inspectSmokeViewport(browser, { url, origin, name, viewport, timeoutMs, result }) {
  const context = await browser.newContext({ viewport, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    await attachSmokeListeners(page, origin, name, result);
    await gotoAndSettle(page, new URL('/', url).href, Math.min(12_000, timeoutMs));
    const dom = await evaluateSmokeDom(page);
    const overflow = dom.scrollWidth > dom.innerWidth + 1;
    if (name === 'desktop') {
      result.desktopOverflow = overflow;
      result.title = dom.title;
      result.visibleTestIds = dom.visibleTestIds;
      result.hiddenTestIds = dom.hiddenTestIds;
      result.styleSheetsLoaded = dom.styleSheetsLoaded;
      result.interactiveControls = dom.interactiveControls;
      result.ariaSnapshot = await captureAriaSnapshot(page);
    } else {
      result.mobileOverflow = overflow;
    }
    return dom.textLen > 0;
  } finally {
    await context.close().catch(() => {});
  }
}

function isSmokeResultOk(result, desktopHasText, mobileHasText) {
  return Boolean(
    desktopHasText
    && mobileHasText
    && result.pageErrors.length === 0
    && result.consoleErrors.length === 0
    && result.failedRequests.length === 0
    && !result.desktopOverflow
    && !result.mobileOverflow,
  );
}

function summarizeSmokeError(result, desktopHasText, mobileHasText) {
  const reasons = [];
  if (result.pageErrors.length) reasons.push(`pageErrors: ${result.pageErrors.slice(0, 3).join('; ')}`);
  if (result.consoleErrors.length) reasons.push(`consoleErrors: ${result.consoleErrors.slice(0, 3).join('; ')}`);
  if (result.failedRequests.length) reasons.push(`failedRequests: ${result.failedRequests.slice(0, 3).join('; ')}`);
  if (result.desktopOverflow) reasons.push('desktop horizontal overflow');
  if (result.mobileOverflow) reasons.push('mobile (390px) horizontal overflow');
  if (!desktopHasText || !mobileHasText) reasons.push('empty page body');
  return reasons.join(' | ');
}

export async function probeHeadlessEdgeSmoke({ url, signal, timeoutMs = 18_000 }) {
  const result = {
    ok: false,
    skipped: false,
    pageErrors: [],
    consoleErrors: [],
    failedRequests: [],
    desktopOverflow: false,
    mobileOverflow: false,
    title: '',
    visibleTestIds: [],
    hiddenTestIds: [],
    ariaSnapshot: '',
    error: null,
  };
  let browser = null;
  try {
    signal?.throwIfAborted();
    browser = await launchHeadlessEdge(timeoutMs);
    const origin = new URL(url).origin;
    const desktopHasText = await inspectSmokeViewport(browser, { url, origin, name: 'desktop', viewport: { width: 1280, height: 800 }, timeoutMs, result });
    const mobileHasText = await inspectSmokeViewport(browser, { url, origin, name: 'mobile', viewport: { width: 390, height: 844 }, timeoutMs, result });
    result.ok = isSmokeResultOk(result, desktopHasText, mobileHasText);
    if (!result.ok && !result.error) {
      result.error = summarizeSmokeError(result, desktopHasText, mobileHasText);
    }
  } catch (cause) {
    result.error = String(cause?.message || 'browser smoke failed').slice(0, 400);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return result;
}

async function attachProbeListeners(page, origin, report) {
  await page.route('**/*', route => {
    const reqUrl = route.request().url();
    if (reqUrl.startsWith(origin) || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
      return route.continue();
    }
    report.failedRequests.push(`blocked external request: ${reqUrl}`);
    return route.abort();
  });
  page.on('pageerror', err => {
    const stack = typeof err?.stack === 'string'
      ? err.stack.split('\n').slice(0, 4).map(l => l.replace(new RegExp(origin.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu'), '')).join(' | ')
      : String(err?.message || err);
    report.pageErrors.push(stack.slice(0, 400));
  });
  page.on('console', msg => {
    if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
      report.consoleErrors.push(msg.text().slice(0, 300));
    }
  });
  page.on('response', res => {
    if (res.status() >= 500 || (res.status() >= 400 && !res.url().endsWith('/favicon.ico') && !res.url().includes('/api/'))) {
      report.failedRequests.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
    }
  });
}

function locateProbeTarget(page, step) {
  if (typeof step.testId === 'string' && step.testId.trim()) return page.getByTestId(step.testId.trim()).first();
  if (typeof step.selector === 'string' && step.selector.trim()) return page.locator(step.selector.trim()).first();
  throw new Error(`Step action "${step.action}" requires testId or selector.`);
}

const PROBE_STEP_HANDLERS = {
  async click(page, step, entry) {
    const el = locateProbeTarget(page, step);
    await el.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => null);
    await el.click({ timeout: 5000 });
    entry.ok = true;
  },
  async fill(page, step, entry) {
    await locateProbeTarget(page, step).fill(String(step.value ?? ''), { timeout: 5000 });
    entry.ok = true;
  },
  async select(page, step, entry) {
    await locateProbeTarget(page, step).selectOption(String(step.value ?? ''), { timeout: 5000 });
    entry.ok = true;
  },
  async drag(page, step, entry) {
    if (!step.sourceTestId || !step.targetTestId) throw new Error('drag requires sourceTestId and targetTestId.');
    const src = page.getByTestId(String(step.sourceTestId)).first();
    const dst = page.getByTestId(String(step.targetTestId)).first();
    await src.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => null);
    await dst.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => null);
    await src.dragTo(dst, { timeout: 6000 });
    entry.ok = true;
  },
  async waitFor(page, step, entry) {
    await locateProbeTarget(page, step).waitFor({ state: step.state === 'hidden' ? 'hidden' : 'visible', timeout: 5000 });
    entry.ok = true;
  },
  async text(page, step, entry) {
    const txt = await locateProbeTarget(page, step).textContent({ timeout: 5000 });
    entry.value = String(txt ?? '').trim().slice(0, 400);
    entry.ok = true;
  },
  async reload(page, _step, entry) {
    await page.reload({ waitUntil: 'load', timeout: 12_000 });
    if (typeof page.waitForLoadState === 'function') {
      await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {});
    }
    entry.ok = true;
  },
  async assertNoOverflow(page, _step, entry, report) {
    const dims = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    entry.value = `${dims.scrollWidth}/${dims.innerWidth}`;
    entry.ok = dims.scrollWidth <= dims.innerWidth + 1;
    if (!entry.ok) {
      report.overflow = true;
      entry.error = `Horizontal overflow: scrollWidth=${dims.scrollWidth} > innerWidth=${dims.innerWidth}`;
    }
  },
};

async function executeProbeStep(page, step, idx, report) {
  const action = String(step.action || '');
  const entry = { index: idx + 1, action, target: step.testId || step.selector || step.sourceTestId || null, ok: false, value: null, error: null };
  try {
    const handler = PROBE_STEP_HANDLERS[action];
    if (handler) {
      await handler(page, step, entry, report);
    } else {
      entry.error = `Unsupported probe action: ${action}`;
    }
  } catch (err) {
    entry.ok = false;
    entry.error = String(err?.message || 'step failed').split('\n')[0].slice(0, 300);
  }
  return entry;
}

function summarizeProbeError(report, safeViewport) {
  const firstFailed = report.steps.find(s => !s.ok);
  if (firstFailed) return `Step #${firstFailed.index} (${firstFailed.action}) failed: ${firstFailed.error}`;
  return [
    report.pageErrors.length ? `pageErrors: ${report.pageErrors[0]}` : '',
    report.consoleErrors.length ? `consoleErrors: ${report.consoleErrors[0]}` : '',
    report.failedRequests.length ? `failedRequests: ${report.failedRequests[0]}` : '',
    report.overflow ? `${safeViewport} horizontal overflow` : '',
  ].filter(Boolean).join(' | ');
}

function normalizeProbeConfig(viewport, initialPath, steps) {
  const safePath = typeof initialPath === 'string' && initialPath.startsWith('/') && !initialPath.startsWith('//') ? initialPath : '/';
  const safeViewport = viewport === 'mobile' ? 'mobile' : 'desktop';
  const clampedSteps = Array.isArray(steps) ? steps.slice(0, 20) : [];
  return { safePath, safeViewport, clampedSteps };
}

async function wipeTmpSqlite(workspace) {
  const tmpDir = path.join(workspace, '.platform', 'tmp');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await rm(path.join(tmpDir, `app.sqlite${suffix}`), { force: true }).catch(() => null);
  }
}

async function runProbeStepSequence(page, clampedSteps, signal, report) {
  for (let idx = 0; idx < clampedSteps.length; idx += 1) {
    signal?.throwIfAborted();
    const entry = await executeProbeStep(page, clampedSteps[idx] || {}, idx, report);
    if (entry.ok && ['click','waitFor','selectOption','reload','dragTo'].includes(entry.action)) {
      entry.visibleTestIds = (await collectProbeFinalDom(page)).visible;
    }
    report.steps.push(entry);
    if (!entry.ok) return false;
  }
  return true;
}

async function collectProbeFinalDom(page) {
  return page.evaluate(() => {
    const visible = [];
    for (const el of document.querySelectorAll('[data-testid]')) {
      const id = el.getAttribute('data-testid');
      if (!id) continue;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (!el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && (rect.width > 0 || rect.height > 0)) {
        if (visible.length < 40) visible.push(id);
      }
    }
    return { overflow: document.documentElement.scrollWidth > window.innerWidth + 1, visible };
  }).catch(() => ({ overflow: false, visible: [] }));
}

function isProbeReportOk(report, allStepsOk) {
  return Boolean(allStepsOk && !report.overflow && report.pageErrors.length === 0 && report.consoleErrors.length === 0 && report.failedRequests.length === 0);
}

async function executeBrowserProbeSession(browser, runtime, { safePath, safeViewport, clampedSteps, signal, report }) {
  const size = safeViewport === 'mobile' ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  const context = await browser.newContext({ viewport: size, locale: 'zh-CN' });
  const page = await context.newPage();
  await attachProbeListeners(page, new URL(runtime.url).origin, report);
  await gotoAndSettle(page, new URL(safePath, runtime.url).href, 12_000);

  const allStepsOk = await runProbeStepSequence(page, clampedSteps, signal, report);
  const finalDom = await collectProbeFinalDom(page);
  report.overflow = report.overflow || finalDom.overflow;
  report.visibleTestIds = finalDom.visible;
  await context.close().catch(() => null);

  report.ok = isProbeReportOk(report, allStepsOk);
  if (!report.ok && !report.error) report.error = summarizeProbeError(report, safeViewport);
}

export async function runDeclarativeBrowserProbe({
  workspace,
  executable,
  startRuntime = startWebRuntime,
  viewport = 'desktop',
  initialPath = '/',
  steps = [],
  signal,
  timeoutMs = 35_000,
}) {
  const { safePath, safeViewport, clampedSteps } = normalizeProbeConfig(viewport, initialPath, steps);
  const report = { ok: false, viewport: safeViewport, steps: [], pageErrors: [], consoleErrors: [], failedRequests: [], overflow: false, visibleTestIds: [], error: null };
  if (!clampedSteps.length) {
    report.error = 'probe_browser requires at least 1 step.';
    return report;
  }

  let runtime = null;
  let browser = null;
  try {
    await wipeTmpSqlite(workspace);
    runtime = await startRuntime({ workspace, executable, signal, timeoutMs, requestTimeoutMs: Math.min(8000, timeoutMs) });
    browser = await launchHeadlessEdge(timeoutMs);
    await executeBrowserProbeSession(browser, runtime, { safePath, safeViewport, clampedSteps, signal, report });
  } catch (cause) {
    report.error = scrubHostPaths(cause?.message || 'probe_browser failed', workspace);
  } finally {
    if (browser) await browser.close().catch(() => null);
    if (runtime) await runtime.stop().catch(() => null);
    await wipeTmpSqlite(workspace);
  }
  return report;
}
