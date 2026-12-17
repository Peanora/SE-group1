import { inspectEdge } from './edge-process.mjs';
import { evaluateNarrowScreenOcclusion } from '../acceptance/request-diagnostics.mjs';
import { addProbeDiagnostics, observeProbeResponses } from './probe-diagnostics.mjs';
import { invalidMetricOutputs } from '../display-integrity.mjs';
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
    if (new URL(reqUrl).origin === origin || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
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

// Report paths and status counts only, never cookies or request query strings.
// A single initial /me 401 is expected. A repeating 401 is not a ready page.
function startupNetwork(page, origin) {
  const counts = new Map();
  const pending = new Set();
  const headersReceived = new WeakSet();
  const path = req => {
    const target = new URL(req.url());
    return target.origin === origin ? target.pathname.slice(0, 100) : '<external>';
  };
  let fail;
  const unhealthy = new Promise((_, reject) => { fail = reject; });
  page.on('request', req => pending.add(req));
  page.on('requestfinished', req => pending.delete(req));
  page.on('requestfailed', req => pending.delete(req));
  page.on('response', res => {
    const code = res.status();
    headersReceived.add(res.request());
    const key = code + ' ' + path(res.request());
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (code === 401 && count >= 4) fail(new Error('Repeated unauthenticated requests: ' + key + ' × ' + count));
  });
  return {
    unhealthy,
    summary() {
      const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([key, n]) => key + ' × ' + n);
      const live = [...pending].slice(0, 3);
      const hint = live.some(r => headersReceived.has(r) && r.resourceType() === 'fetch') ?
        ['Consume fetch bodies (await response.text()) even on 401 before returning.'] : [];
      return [...hint, ...top, ...live.map(req => 'pending ' + path(req))].join(', ');
    },
  };
}

async function inspectSmokeViewport(browser, { url, origin, name, viewport, timeoutMs, result }) {
  const context = await browser.newContext({ viewport, locale: 'zh-CN' });
  try {
    const page = await context.newPage();
    await attachSmokeListeners(page, origin, name, result);
    const network = startupNetwork(page, origin);
    try {
      await Promise.race([network.unhealthy, page.goto(new URL('/', url).href, {
        waitUntil: 'networkidle', timeout: Math.min(12_000, timeoutMs),
      })]);
    } catch (error) {
      const message = String(error?.message ?? 'Page load failed').split('\n')[0];
      throw new Error(message + ' | Startup traffic: ' + network.summary(), { cause: error });
    }
    const dom = await evaluateSmokeDom(page);
    result.pageErrors.push(...await page.evaluate(invalidMetricOutputs));
    const overflow = dom.scrollWidth > dom.innerWidth + 1;
    result.desktopOverflow = overflow;
    result.visibleTestIds = dom.visibleTestIds;
    result.hiddenTestIds = dom.hiddenTestIds;
    result.styleSheetsLoaded = dom.styleSheetsLoaded;
    result.interactiveControls = dom.interactiveControls;
    return dom.textLen > 0;
  } finally {
    await context.close().catch(() => {});
  }
}

function isSmokeResultOk(result, desktopHasText) {
  return Boolean(
    desktopHasText
    && result.pageErrors.length === 0
    && result.consoleErrors.length === 0
    && result.failedRequests.length === 0
    && !result.desktopOverflow,
  );
}

function summarizeSmokeError(result, desktopHasText) {
  const reasons = [];
  if (result.pageErrors.length) reasons.push(`pageErrors: ${result.pageErrors.slice(0, 3).join('; ')}`);
  if (result.consoleErrors.length) reasons.push(`consoleErrors: ${result.consoleErrors.slice(0, 3).join('; ')}`);
  if (result.failedRequests.length) reasons.push(`failedRequests: ${result.failedRequests.slice(0, 3).join('; ')}`);
  if (result.desktopOverflow) reasons.push('desktop horizontal overflow');
  if (!desktopHasText) reasons.push('empty page body');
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
    visibleTestIds: [],
    hiddenTestIds: [],
    error: null,
  };

  try {
    return await inspectEdge({ mode: 'smoke', url, timeoutMs, report: result }, signal);
  } catch (cause) {
    result.error = String(cause?.message || 'browser smoke failed').slice(0, 400);
    return result;
  }
}

export async function performEdgeInspection({ mode, url, timeoutMs, report, ...options }) {
  let browser = null;
  try {
    browser = await launchHeadlessEdge(timeoutMs);
    if (mode === 'smoke') {
      const desktopHasText = await inspectSmokeViewport(browser, {
        url, origin: new URL(url).origin, name: 'desktop', viewport: { width: 1280, height: 800 },
        timeoutMs, result: report,
      });
      report.ok = isSmokeResultOk(report, desktopHasText);
      if (!report.ok && !report.error) report.error = summarizeSmokeError(report, desktopHasText);
    } else {
      await executeBrowserProbeSession(browser, { url }, { ...options, report });
    }
  } catch (cause) {
    report.ok = false;
    report.error = String(cause?.message || 'Edge inspection failed').slice(0, 600);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
  return report;
}

async function attachProbeListeners(page, origin, report) {
  await page.route('**/*', route => {
    const reqUrl = route.request().url();
    if (new URL(reqUrl).origin === origin || reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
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

function locateProbeAll(page, step) {
  if (typeof step.testId === 'string' && step.testId.trim()) return page.getByTestId(step.testId.trim());
  if (typeof step.selector === 'string' && step.selector.trim()) return page.locator(step.selector.trim());
  throw new Error(`Step action "${step.action}" requires testId or selector.`);
}

function locateProbeTarget(page, step) {
  return locateProbeAll(page, step).first();
}

// Executed inside the probe page. Never return the text or input values of
// covering elements, and count hits on descendants of the control as valid.
function measureControlHits(control) {
  const box = control.getBoundingClientRect();
  if (!box.width || !box.height) return null;
  let clickablePoints = 0;
  let centerHitMatchesTarget = false;
  let blocker = null;
  for (let row = 0; row < 9; row++) {
    for (let col = 0; col < 9; col++) {
      const x = box.left + (col + 0.5) * box.width / 9;
      const y = box.top + (row + 0.5) * box.height / 9;
      const hit = document.elementFromPoint(x, y);
      const center = row === 4 && col === 4;
      if (control.contains(hit)) {
        clickablePoints++;
        if (center) centerHitMatchesTarget = true;
      } else if (center || !blocker) {
        blocker = hit;
      }
    }
  }
  const tag = blocker?.localName || 'outside_viewport';
  const id = blocker?.id;
  const blockingElement = /^[a-z][\w-]{0,40}$/iu.test(id || '') ? tag + '#' + id : tag;
  return { viewportWidth: window.innerWidth, centerHitMatchesTarget, clickablePoints, totalSamplePoints: 81, blockingElement };
}

async function sampleClickTarget(el, entry) {
  const hit = await el.evaluate(measureControlHits, undefined, { timeout: 1000 }).catch(() => null);
  if (!hit) return null;
  return { ...hit, ...evaluateNarrowScreenOcclusion({ ...hit, targetSelector: entry.target }) };
}

const PROBE_STEP_HANDLERS = {
  async click(page, step, entry, report) {
    const el = locateProbeTarget(page, step);
    await el.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => null);
    if (report.viewport === 'mobile') entry.occlusion = await sampleClickTarget(el, entry);
    try {
      await el.click({ timeout: 5000 });
    } catch (cause) {
      if (report.viewport === 'mobile') entry.occlusion = await sampleClickTarget(el, entry);
      if (entry.occlusion?.reason) throw new Error(entry.occlusion.reason, { cause });
      throw cause;
    }
    entry.ok = true;
  },
  async fill(page, step, entry) {
    await locateProbeTarget(page, step).fill(String(step.value ?? ''), { timeout: 5000 });
    entry.ok = true;
  },
  async select(page, step, entry) {
    const target = locateProbeTarget(page, step);
    try {
      await target.selectOption(String(step.value ?? ''), { timeout: 5000 });
    } catch (cause) {
      const options = await target.locator('option').evaluateAll(nodes =>
        nodes.slice(0, 15).map(node => [node.value, node.label?.slice(0, 80)])).catch(() => []);
      throw new Error('Could not select ' + JSON.stringify(step.value) + '. Current [value,label] options: ' +
        JSON.stringify(options) + '. ' + cause.message, { cause });
    }
    entry.ok = true;
  },
  async assertText(page, step, entry) {
    const expected = String(step.value ?? '').trim();
    if (!expected) throw new Error('assertText requires the expected text.');
    const base = locateProbeAll(page, step);
    const el = base.filter({ hasText: expected }).first();
    try {
      await el.waitFor({ state: 'visible', timeout: 5000 });
    } catch (cause) {
      const matchedCount = await base.count().catch(() => 0);
      const actualTexts = matchedCount > 0
        ? await base.evaluateAll(nodes => nodes.slice(0, 5).map(n => String(n.innerText || n.textContent || '').trim().slice(0, 120))).catch(() => [])
        : [];
      const bodyPreview = matchedCount === 0
        ? await page.evaluate(() => String(document.body?.innerText || '').trim().slice(0, 200)).catch(() => '')
        : '';
      const detail = matchedCount > 0
        ? `Matched ${matchedCount} target(s) but none contained ${JSON.stringify(expected)}; actual texts: ${JSON.stringify(actualTexts)}`
        : `Target selector matched 0 elements while waiting for ${JSON.stringify(expected)}; visible page text preview: ${JSON.stringify(bodyPreview)}`;
      throw new Error(`${detail}. ${cause.message}`, { cause });
    }
    entry.value = (await el.innerText({ timeout: 1500 })).trim().slice(0, 160);
    if (!entry.value.toLowerCase().includes(expected.toLowerCase())) throw new Error('Visible text did not contain ' + expected);
    entry.ok = true;
  },
  async assertHidden(page, step, entry) {
    if (await locateProbeTarget(page, step).isVisible()) throw new Error('Expected this control to be hidden.');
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
    await page.reload({ waitUntil: 'networkidle', timeout: 12_000 });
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

const PROBE_ACTION_ALIASES = Object.freeze({
  type: 'fill',
  input: 'fill',
  selectOption: 'select',
  select_option: 'select',
  assertVisible: 'waitFor',
  wait: 'waitFor',
  assert_text: 'assertText',
  assert_hidden: 'assertHidden',
  assert_no_overflow: 'assertNoOverflow',
});
const SUPPORTED_PROBE_ACTIONS = Object.freeze(Object.keys(PROBE_STEP_HANDLERS));

function normalizeProbeAction(step) {
  const raw = String(step?.action || step?.type || step?.op || '').trim();
  return PROBE_ACTION_ALIASES[raw] || raw;
}

function validateProbeSteps(clampedSteps) {
  if (!clampedSteps.length) {
    return `probe_browser requires at least 1 step. Supported actions: ${SUPPORTED_PROBE_ACTIONS.join(', ')}.`;
  }
  for (let i = 0; i < clampedSteps.length; i += 1) {
    const action = normalizeProbeAction(clampedSteps[i]);
    if (!Object.hasOwn(PROBE_STEP_HANDLERS, action)) {
      return `Invalid probe_browser step #${i + 1}: unsupported action "${action}". Supported actions: ${SUPPORTED_PROBE_ACTIONS.join(', ')}.`;
    }
  }
  return null;
}

async function executeProbeStep(page, step, idx, report) {
  const action = normalizeProbeAction(step);
  const entry = { index: idx + 1, action, target: step.testId || step.selector || step.sourceTestId || null, ok: false, value: null, error: null };
  try {
    const handler = PROBE_STEP_HANDLERS[action];
    if (handler) {
      await handler(page, step, entry, report);
    } else {
      entry.error = `Unsupported probe action: ${action}. Supported actions: ${SUPPORTED_PROBE_ACTIONS.join(', ')}`;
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
  const origin = new URL(runtime.url).origin;
  const stopResponses = observeProbeResponses(page, origin, report);
  try {
    await inspectProbePage(page, { origin, safePath, safeViewport, clampedSteps, signal, report, runtime });
  } finally {
    stopResponses();
    await context.close().catch(() => null);
    if (report.ok && !isProbeReportOk(report, true)) {
      report.ok = false;
      report.error = summarizeProbeError(report, safeViewport);
    }
    if (report.ok) delete report.responses;
  }
}

async function inspectProbePage(page, { origin, safePath, safeViewport, clampedSteps, signal, report, runtime }) {
  await attachProbeListeners(page, origin, report);
  const response = await page.goto(new URL(safePath, runtime.url).href, { waitUntil: 'networkidle', timeout: 12_000 });
  const type = response?.headers()['content-type'] ?? '';
  if (!/^text\/html(?:\s*;|$)/iu.test(type)) {
    throw new Error('Browser received ' + (type || 'no Content-Type') + '. Resolve / to public/index.html first, then serve the UI with text/html.');
  }

  const allStepsOk = await runProbeStepSequence(page, clampedSteps, signal, report);
  const finalDom = await collectProbeFinalDom(page);
  report.pageErrors.push(...await page.evaluate(invalidMetricOutputs));
  report.overflow = report.overflow || finalDom.overflow;
  report.visibleTestIds = finalDom.visible;
  report.ok = isProbeReportOk(report, allStepsOk);
  if (!report.ok && !report.error) report.error = summarizeProbeError(report, safeViewport);
  if (!report.ok) await addProbeDiagnostics(page, clampedSteps, report);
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
  const validationError = validateProbeSteps(clampedSteps);
  if (validationError) {
    report.invalidArguments = true;
    report.error = validationError;
    return report;
  }

  let runtime = null;
  try {
    await wipeTmpSqlite(workspace);
    runtime = await startRuntime({ workspace, executable, signal, timeoutMs, requestTimeoutMs: Math.min(8000, timeoutMs) });
    const result = await inspectEdge({
      mode: 'probe', url: runtime.url, timeoutMs, safePath, safeViewport, clampedSteps, report,
    }, signal);
    if (result.error) result.error = scrubHostPaths(result.error, workspace);
    return result;
  } catch (cause) {
    report.ok = false;
    report.error = scrubHostPaths(cause?.message || 'probe_browser failed', workspace);
  } finally {
    if (runtime) await runtime.stop().catch(() => null);
    await wipeTmpSqlite(workspace);
  }
  return report;
}
