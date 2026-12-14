import { clipTextHeadTail } from '../context-budget.mjs';
import { safeTrace } from '../diagnostics.mjs';

const UI_FILE_PATTERNS = [
  /^public\/.+\.(?:html|htm|m?js|jsx|ts|tsx)$/iu,
  /^(?:src\/client|frontend|client|web)\/.+\.(?:html|htm|m?js|jsx|ts|tsx)$/iu,
  /^index\.html$/iu,
];

const IGNORED_UI_PATTERNS = [
  /(?:^|\/)(?:vendor|dist|build|node_modules)\//iu,
  /\.min\.(?:js|mjs|css)$/iu,
  /\.test\.|\.spec\./iu,
];

/**
 * Executed inside the browser page (must remain self-contained, zero closures)
 * to capture a concise, real-DOM inventory including data-testid, parent container
 * testid, interactive controls, select options, and visible text.
 */
export function collectLiveDomInPage() {
  const clean = text => String(text ?? '').replace(/\s+/gu, ' ').trim();
  const attr = (el, name) => el.getAttribute(name) || '';
  const isVisible = el => {
    if (!el || el.hidden) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  };
  const nearestContainerTestId = el => {
    for (let cur = el.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
      const id = cur.getAttribute('data-testid');
      if (id) return id;
    }
    return '';
  };
  const readOptions = el => [...el.querySelectorAll('option')].slice(0, 20).map(opt => ({
    value: String(opt.value ?? '').slice(0, 48),
    label: clean(opt.textContent).slice(0, 48),
  }));
  const readControl = el => {
    const tag = el.tagName.toLowerCase();
    const item = {
      tag,
      visible: isVisible(el),
      testId: attr(el, 'data-testid'),
      id: el.id || '',
      name: attr(el, 'name'),
      type: attr(el, 'type'),
      role: attr(el, 'role'),
      label: clean(attr(el, 'aria-label') || el.textContent).slice(0, 72),
      placeholder: clean(attr(el, 'placeholder')).slice(0, 48),
      disabled: Boolean(el.disabled || attr(el, 'aria-disabled') === 'true'),
      required: Boolean(el.required || attr(el, 'aria-required') === 'true'),
      parentTestId: nearestContainerTestId(el),
    };
    if (['input', 'textarea', 'select'].includes(tag) && el.type !== 'password') {
      const rawVal = clean(el.value);
      if (rawVal) item.value = rawVal.slice(0, 48);
    }
    if (tag === 'select') item.options = readOptions(el);
    return item;
  };
  const readTestIds = () => [...document.querySelectorAll('[data-testid]')].slice(0, 70)
    .map(el => ({ testId: attr(el, 'data-testid'), tag: el.tagName.toLowerCase(), visible: isVisible(el), text: clean(el.textContent).slice(0, 90) }))
    .filter(x => x.testId);
  const readHeadings = () => [...document.querySelectorAll('h1, h2, h3, [role="alert"], [role="status"]')]
    .filter(isVisible).slice(0, 20)
    .map(el => ({ tag: attr(el, 'role') || el.tagName.toLowerCase(), testId: attr(el, 'data-testid'), text: clean(el.textContent).slice(0, 100) }));

  const controlSelector = 'button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="checkbox"], [role="combobox"]';
  const controls = [...document.querySelectorAll(controlSelector)].slice(0, 80).map(readControl);
  return {
    pathname: window.location.pathname || '/',
    title: clean(document.title).slice(0, 100),
    headings: readHeadings(),
    controls,
    testIds: readTestIds(),
    visibleText: clean(document.body?.innerText).slice(0, 1800),
  };
}

function sanitizeRequestPath(pathname) {
  return String(pathname || '/').split('/').map((seg, idx, arr) => (
    /^[a-z][a-z0-9_-]{0,35}$/iu.test(seg) && !/^(?:token|password|reset|invite|secret|session)$/iu.test(arr[idx - 1])
      ? seg
      : (seg ? ':id' : '')
  )).join('/') || '/';
}

/**
 * Connects to the already-launched headless browser to inspect the live initial
 * page DOM at zero LLM cost. Returns real data-testid tree, controls, select options,
 * headings, rendered text, and startup network/console diagnostics.
 */
export async function probeAppDom({ wsEndpoint, baseUrl, signal, timeoutMs = 15_000 }) {
  signal?.throwIfAborted();
  const { chromium } = await import('playwright-core');
  const browser = await chromium.connect(wsEndpoint, { timeout: Math.min(10_000, timeoutMs) });
  const origin = new URL(baseUrl).origin;
  const pageErrors = [];
  const consoleErrors = [];
  const requests = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' });
    try {
      const page = await context.newPage();
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin || ['data:', 'blob:', 'about:'].includes(url.protocol)) {
          return route.continue();
        }
        return route.abort();
      });
      page.on('pageerror', err => pageErrors.push(safeTrace(err?.message || String(err)).slice(0, 240)));
      page.on('console', msg => {
        if (msg.type() === 'error' && !/^Failed to load resource: the server responded with a status of 4\d\d\b/u.test(msg.text())) {
          consoleErrors.push(safeTrace(msg.text()).slice(0, 240));
        }
      });
      page.on('response', res => {
        try {
          const url = new URL(res.url());
          if (url.origin !== origin || url.pathname === '/favicon.ico') return;
          if (requests.length < 16) {
            requests.push(`${res.request().method()} ${sanitizeRequestPath(url.pathname)} ${res.status()}`);
          }
        } catch {
          // ignore malformed response URLs
        }
      });
      await page.goto(new URL('/', baseUrl).href, { waitUntil: 'domcontentloaded', timeout: Math.min(12_000, timeoutMs) });
      await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => null);
      const dom = await page.evaluate(collectLiveDomInPage);
      return {
        ok: pageErrors.length === 0 && consoleErrors.length === 0,
        ...dom,
        pageErrors,
        consoleErrors,
        requests,
      };
    } finally {
      await context.close().catch(() => null);
    }
  } finally {
    await browser.close().catch(() => null);
  }
}

function formatControlLine(ctrl) {
  const parts = [ctrl.tag];
  if (ctrl.testId) parts.push(`data-testid="${ctrl.testId}"`);
  if (ctrl.type) parts.push(`type=${ctrl.type}`);
  if (ctrl.name) parts.push(`name="${ctrl.name}"`);
  if (ctrl.id) parts.push(`#${ctrl.id}`);
  if (ctrl.label) parts.push(`text="${ctrl.label}"`);
  if (ctrl.placeholder) parts.push(`placeholder="${ctrl.placeholder}"`);
  if (ctrl.value) parts.push(`value="${ctrl.value}"`);
  if (ctrl.parentTestId) parts.push(`in=[${ctrl.parentTestId}]`);
  if (ctrl.disabled) parts.push('[disabled]');
  if (ctrl.required) parts.push('[required]');
  if (!ctrl.visible) parts.push('[hidden]');
  if (ctrl.options?.length) {
    parts.push(`options=[${ctrl.options.map(o => `${o.value}:${o.label}`).join(', ')}]`);
  }
  return '- ' + parts.join(' ');
}

function formatTestIdLine(entry) {
  const vis = entry.visible ? '' : ' [hidden]';
  const text = entry.text ? ` => "${entry.text}"` : '';
  return `- ${entry.tag}[data-testid="${entry.testId}"]${vis}${text}`;
}

function appendSnapshotDiagnostics(lines, snapshot) {
  if (snapshot.pageErrors?.length) lines.push('Page errors: ' + snapshot.pageErrors.join(' ; '));
  if (snapshot.consoleErrors?.length) lines.push('Console errors: ' + snapshot.consoleErrors.join(' ; '));
  if (snapshot.requests?.length) lines.push('Recent same-origin requests: ' + snapshot.requests.join(' | '));
  if (snapshot.headings?.length) {
    lines.push('Headings/Status: ' + snapshot.headings.map(h => (
      `${h.tag}${h.testId ? `[${h.testId}]` : ''}:"${h.text}"`
    )).join(' ; '));
  }
}

function appendSnapshotElements(lines, snapshot) {
  if (snapshot.controls?.length) {
    lines.push('Interactive controls:', ...snapshot.controls.slice(0, 60).map(formatControlLine));
  }
  if (snapshot.testIds?.length) {
    lines.push('Elements with data-testid:', ...snapshot.testIds.slice(0, 50).map(formatTestIdLine));
  }
  if (snapshot.visibleText) {
    lines.push('Visible page text excerpt:\n' + snapshot.visibleText.slice(0, 1200));
  }
}

/**
 * Formats either an initial DOM probe or a failure-instant DOM snapshot into
 * compact, high-signal plain text for LLM prompts.
 */
export function formatDomSnapshot(snapshot, { maxChars = 4800, label = 'dom_snapshot' } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const lines = [`Page: ${snapshot.pathname || '/'} | Title: "${snapshot.title || ''}"`];
  appendSnapshotDiagnostics(lines, snapshot);
  appendSnapshotElements(lines, snapshot);
  return clipTextHeadTail(safeTrace(lines.join('\n')), maxChars, label);
}

function isWhiteboxUiFile(filePath) {
  if (typeof filePath !== 'string') return false;
  if (IGNORED_UI_PATTERNS.some(re => re.test(filePath))) return false;
  return UI_FILE_PATTERNS.some(re => re.test(filePath));
}

function uiFilePriority(filePath) {
  if (/index\.html$/iu.test(filePath)) return 0;
  if (/\/(?:app|main|index)\.(?:m?js|tsx?|jsx)$/iu.test(filePath)) return 1;
  if (/\.html?$/iu.test(filePath)) return 2;
  return 3;
}

/**
 * Extracts bounded whitebox frontend UI source (HTML + client JS/TS) so the model
 * sees exact data-testid attributes, dynamic rendering, form handlers, API routes,
 * and UI feedback copy without guessing selectors from a blackbox ARIA tree.
 */
export function extractWhiteboxUiContext(candidateFiles = [], { maxChars = 12_000 } = {}) {
  const uiFiles = (Array.isArray(candidateFiles) ? candidateFiles : [])
    .filter(f => f && typeof f.content === 'string' && isWhiteboxUiFile(f.path))
    .sort((a, b) => uiFilePriority(a.path) - uiFilePriority(b.path) || a.path.localeCompare(b.path));

  if (!uiFiles.length) return '';

  const sections = [];
  let remaining = maxChars;
  for (const file of uiFiles) {
    if (remaining < 240) break;
    const header = `### File: ${file.path}\n`;
    const budget = Math.min(remaining - header.length, file.content.length <= remaining ? file.content.length : Math.max(1200, Math.floor(remaining * 0.65)));
    const body = clipTextHeadTail(file.content, budget, file.path);
    const block = header + body;
    sections.push(block);
    remaining -= block.length + 2;
  }
  return sections.join('\n\n');
}
