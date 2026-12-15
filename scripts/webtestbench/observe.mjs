// Explore just this isolated, static copy. No source, storage or reference data.
// Each top-level click starts with a fresh browser context.
const controls = 'button, [role=button], [role=tab], [role=combobox], [draggable=true], [aria-haspopup], [title]';

function readControls(elements) {
  const clean = s => (s || '').trim().replace(/\s+/gu, ' ').slice(0, 98);
  const buttons = Array.from(document.querySelectorAll('button'));
  function nearestHeading(el) {
    for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
      const heading = node.querySelector('h1,h2,h3,h4,[role=heading]');
      if (heading) return clean(heading.innerText);
    }
    return '';
  }
  return elements.slice(0, 150).flatMap((el, index) => {
    if (!el.getClientRects().length || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        || el.matches(':disabled, [aria-disabled=true], [type=submit], a, a *, form button:not([type=button])')) return [];
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const label = clean(el.getAttribute('aria-label') || el.title || el.innerText);
    const group = nearestHeading(el);
    const popup = el.getAttribute('aria-haspopup');
    const card = el.draggable || Boolean(el.querySelector('h2,h3,h4,[role=heading]'));
    const buttonIndex = !label ? buttons.indexOf(el) : -1;
    return [{ index, role, label, group, popup, card, buttonIndex }];
  });
}

function priority({ role, label, card, popup, group }) {
  if (/\b(delete|remove|reset|confirm|submit|send|pay|purchase|save|logout|discard|clear)\b|删除|提交|付款|清空/iu.test(label)) return '';
  if (/^(?:\+|new\b|create\b|add\b|新增|新建|添加)/iu.test(label)) return '1 new ' + label;
  if (card || label.length > 60) return '2 card';
  if (role === 'combobox' || popup) return '3 popup ' + (popup || role);
  if (role === 'tab' || /\b(view|details|open|edit|more|filter|settings)\b/iu.test(label)) return '4 ' + role;
  if (role === 'button' && !label && group) return '5 icon ' + group;
  return '';
}

function choices(items) {
  const seen = new Set();
  const candidates = [];
  for (const item of items) {
    const kind = priority(item);
    if (!kind || seen.has(kind)) continue;
    seen.add(kind);
    candidates.push({ ...item, kind });
  }
  return candidates.sort((a, b) => a.kind.localeCompare(b.kind)).slice(0, 6);
}

const describe = item => item.role + ' ' + JSON.stringify(item.label) + (item.group ? ' near ' + JSON.stringify(item.group) : '')
  + (item.buttonIndex >= 0 ? ' (page.locator("button").nth(' + item.buttonIndex + ') in this exact state)' : '');
const difference = (lines, before) => lines.filter(line => !before.has(line.trim())).join('\n').slice(0, 2400);

async function visiblePage(page) {
  const [snapshot, items, fields] = await Promise.all([
    page.locator('body').ariaSnapshot({ timeout: 2000 }),
    page.locator(controls).evaluateAll(readControls),
    page.locator('input:visible,textarea:visible,select:visible').evaluateAll(elements => elements.slice(0, 24).map(el =>
      [el.tagName.toLowerCase(), ...['id', 'type', 'placeholder', 'name', 'aria-label'].flatMap(name => {
        const val = el.getAttribute(name);
        return val && !val.startsWith('radix-') ? [name + '=' + JSON.stringify(val.slice(0, 70))] : [];
      })].join(' '))),
  ]);
  const lines = snapshot.split('\n').filter(line => line.trim()).concat(fields);
  return { items, lines, known: new Set(lines.map(line => line.trim())) };
}

async function click(page, item) {
  const target = page.locator(controls).nth(item.index);
  const [current] = await target.evaluateAll(readControls);
  if (!current || describe(current) !== describe(item)) return null;
  await target.click({ timeout: 1200 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  return visiblePage(page);
}

async function observePath(page, initial, item) {
  const next = await click(page, item);
  if (!next) return '';
  const delta = difference(next.lines, initial.known);
  if (!delta) return '';
  const rows = ['After clicking ' + describe(item) + ' (new visible content only)', delta];
  const existing = new Set(initial.items.map(describe));
  const added = next.items.filter(c => !existing.has(describe(c)) && priority(c));
  const child = added.find(c => c.popup === 'dialog' || c.popup === 'grid')
    ?? added.find(c => c.role === 'combobox' || c.popup === 'listbox');
  if (child) {
    const nested = await click(page, child);
    const extra = nested && difference(nested.lines, next.known);
    if (extra) rows.push('Then clicking ' + describe(child), extra);
  }
  return rows.join('\n');
}

async function openPage(browser, baseUrl, callback) {
  const origin = new URL(baseUrl).origin;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', acceptDownloads: false });
  try {
    await context.route('**/*', route => {
      const req = route.request();
      return new URL(req.url()).origin === origin && ['GET', 'HEAD'].includes(req.method()) ? route.continue() : route.abort();
    });
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.goto(baseUrl, { waitUntil: 'load', timeout: 10000 });
    await page.locator(controls).first().waitFor({ state: 'attached', timeout: 1200 }).catch(() => {});
    return await callback(page);
  } finally {
    await context.close();
  }
}

export async function observeInteractions({ wsEndpoint, baseUrl, signal }) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.connect(wsEndpoint, { timeout: 10000 });
  const sections = [];
  const missed = [];
  try {
    signal?.throwIfAborted();
    const home = await openPage(browser, baseUrl, visiblePage);
    sections.push('Initial accessible names and fields', home.lines.join('\n').slice(0, 5000));
    for (const item of choices(home.items)) {
      signal?.throwIfAborted();
      try {
        const info = await openPage(browser, baseUrl, page => observePath(page, home, item));
        if (info) sections.push(info);
      } catch (err) {
        signal?.throwIfAborted();
        missed.push({ control: describe(item), error: err.name });
      }
    }
    return { text: sections.join('\n\n').slice(0, 18000), missed };
  } finally {
    await browser.close();
  }
}
