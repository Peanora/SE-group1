import { setTimeout as delay } from 'node:timers/promises';

const AUTH_PATH = /\/(?:login|logout)\/?$/iu;
const MULTI_USER = /多角色|切换(?:用户|账号|账户)|(?:两|两类|不同|多个)(?:种|个|类)?(?:演示|预置|测试)?(?:角色|账户|账号|用户)|multi[- ]?(?:role|user)|switch (?:accounts|users)|different (?:roles|accounts|users)/iu;

function needsSessionProbe(ctx) {
  if (!ctx.browserSmoke || !MULTI_USER.test(ctx.requirements)) return false;
  const routes = (ctx.spec?.apiRoutes || []).map(r => typeof r === 'string' ? r : (r.method + ' ' + (r.path ?? r.route)));
  const writes = routes.map(r => /^\s*(?:POST|PUT|PATCH|DELETE)\s+(\/api\/[^\s?#]+)/iu.exec(r)?.[1]).filter(Boolean);
  return writes.some(r => /\/login\/?$/iu.test(r)) && writes.some(r => /\/logout\/?$/iu.test(r))
    && writes.some(r => !AUTH_PATH.test(r) && !r.startsWith('/api/auth/'));
}

// A normal smoke check or the same steps before source edits are not sufficient.
export function sessionEvidence(ctx, sourceHash) {
  if (ctx.switchCheck?.sourceHash === sourceHash) return ctx.switchCheck;
  if (!needsSessionProbe(ctx)) return null;
  return { ok: false, error: 'Multi-role write flow: run probe_browser on this revision. Login via UI, assertText on the active username, fill a valid record, saveAndLogout with logoutTestId, login as a different user and assertText on the new username. Use the same identity control. Do not reload or dismiss messages. Then run_self_check.' };
}

function blockedControls(button) {
  const form = button.form;
  if (!form) return [];
  return [...form.elements].filter(el => el.matches(':invalid')).slice(0, 5).map(el => {
    const id = (el.dataset.testid || el.id || el.name || el.tagName).replace(/[^\w.-]/gu, '').slice(0, 44);
    let why = 'invalid';
    if (el.validity.valueMissing) why = 'required';
    if (el.validity.valueMissing && el.tagName === 'SELECT' && ![...el.options].some(o => o.value && !o.disabled)) {
      why = 'no selectable records on a fresh database. Sign in as a role that can create the first record. Do not change seed data';
    }
    if (el.validity.rangeUnderflow) why = 'min=' + el.min;
    if (el.validity.rangeOverflow) why = 'max=' + el.max;
    if (el.validity.patternMismatch) why = 'pattern mismatch';
    return id + ' (' + why + ')';
  });
}

function mutationResponse(page, element, logout) {
  const origin = new URL(page.url()).origin;
  return Promise.all([
    page.waitForResponse(res => {
      const url = new URL(res.url());
      if (url.origin !== origin || !['POST', 'PATCH', 'DELETE', 'PUT'].includes(res.request().method())) return false;
      return logout ? /\/logout\/?$/iu.test(url.pathname) : !AUTH_PATH.test(url.pathname) && url.pathname.startsWith('/api/');
    }, { timeout: 6000 }),
    element.click({ timeout: 5000 }),
  ]).then(([res]) => {
    if (!res.ok()) throw new Error('HTTP ' + res.status() + ' on ' + new URL(res.url()).pathname);
    return res;
  }, async error => {
    if (logout || error.name !== 'TimeoutError') throw error;
    const fields = await element.evaluate(blockedControls, undefined, { timeout: 500 }).catch(() => []);
    if (!fields.length) throw error;
    throw new Error('No save response. Fill invalid fields before saveAndLogout: ' + fields.join(', ') + '. Keep validation enabled.');
  });
}

// Delay old refreshes only. All writes, authentication and new-account reads
// go through to the real runtime unchanged. There are no mocked responses.
async function delayRefreshes(page, stats, interact) {
  const origin = new URL(page.url()).origin;
  const pending = new Set();
  const settle = req => pending.delete(req);
  page.on('requestfinished', settle);
  page.on('requestfailed', settle);
  const holdRead = async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin && req.method() === 'GET' && url.pathname.startsWith('/api/')
      && ['fetch', 'xhr'].includes(req.resourceType())) {
      stats.delayedReads++;
      pending.add(req);
      await delay(stats.latencyMs);
    }
    await route.fallback();
  };
  await page.route('**/*', holdRead);
  try {
    await interact();
  } finally {
    await page.unroute('**/*', holdRead);
  }
  return async () => {
    const end = Date.now() + 6000;
    while (pending.size && Date.now() < end) await delay(20);
    page.off('requestfinished', settle);
    page.off('requestfailed', settle);
    if (pending.size) throw new Error('Old reads are still pending after switching accounts.');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  };
}

export function saveAndLogout(page, save, logout, entry, report) {
  const stats = { ok: false, delayedReads: 0, latencyMs: 750, window: report.switchWindow ?? 'overlap' };
  report.sessionSwitch = stats;
  return delayRefreshes(page, stats, async () => {
    await mutationResponse(page, save, false);
    await mutationResponse(page, logout, true);
    entry.ok = true;
  });
}

// Exercise a list refresh, if the page exposes one, without entering a write
// form or inventing a filter value. Never replay the original mutation.
const visibleFilter = 'select:is([data-testid*="filter" i], [id*="filter" i]):visible';
const filterSelector = visibleFilter + ':enabled';

// A username may appear before the account's data finishes loading. Give an
// existing disabled filter time to become usable before recording the action.
async function readyFilter(page) {
  if (!await page.locator(visibleFilter).first().isVisible()) return;
  await page.locator(filterSelector).first().waitFor({ state: 'visible', timeout: 2500 }).catch(error => {
    if (error.name !== 'TimeoutError') throw error;
  });
}

export function activeFilter(page) {
  return page.locator(visibleFilter).first().evaluateAll(nodes => {
    const el = nodes[0];
    return el ? { key: el.dataset.testid || el.id, value: el.value } : null;
  });
}

async function changeFilter(page) {
  const filter = page.locator(filterSelector).first();
  const choice = await filter.evaluateAll(nodes => {
    const select = nodes[0];
    if (!select || select.form) return null;
    const value = [...select.options].find(o => o.value && !o.disabled && !o.hidden && !o.selected)?.value;
    return value ? { key: select.dataset.testid || select.id, value } : null;
  });
  if (!choice) return null;
  await filter.selectOption(choice.value, { timeout: 2500 });
  return choice;
}

// Type only the account field from the supplied login steps, and only when the
// application has already made it editable. Do not submit credentials until the
// outstanding logout has settled. No input value is saved in the report.
async function startTypingDuringLogout(page, login, stats) {
  if (!login) return null;
  const { locator, value } = login;
  const editable = await locator.evaluateAll(nodes => {
    const input = nodes[0];
    return input instanceof HTMLInputElement && ['text', 'email'].includes(input.type)
      && input.getClientRects().length > 0 && !input.readOnly && !input.matches(':disabled');
  });
  if (!editable) return null;
  await locator.fill(value, { timeout: 1200 });
  if (await locator.inputValue() !== value) return null;
  stats.editableDuringLogout = true;
  return async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
    if (await locator.inputValue({ timeout: 1500 }) !== value) {
      throw new Error('The late logout response cleared an already editable login input. Finish logout before showing the login form or preserve new input. Reset the form only once and serialize account transitions.');
    }
  };
}

async function logoutWithEarlyInput(page, logout, login, stats) {
  if (!login) return mutationResponse(page, logout, true);
  const origin = new URL(page.url()).origin;
  const target = url => url.origin === origin && /\/logout\/?$/iu.test(url.pathname);
  let verify = null;
  let failure = null;
  const beforeLogout = async route => {
    if (route.request().method() === 'POST') {
      try { verify = await startTypingDuringLogout(page, login, stats); }
      catch (error) { failure = error; }
    }
    return route.fallback();
  };
  await page.route(target, beforeLogout);
  try {
    const response = await mutationResponse(page, logout, true);
    if (failure) throw failure;
    if (verify) {
      await response.finished();
      await verify();
    }
  } finally {
    await page.unroute(target, beforeLogout);
  }
}

export async function returnToFirstAccount(page, logout, stats, repeatLogin, session, originalFilter, login) {
  const pending = { delayedReads: 0, latencyMs: stats.latencyMs };
  stats.roundTrip = false;
  await readyFilter(page);
  let changed;
  const drain = await delayRefreshes(page, pending, async () => {
    changed = await changeFilter(page);
    stats.changedFilter = Boolean(changed);
    await logoutWithEarlyInput(page, logout, login, stats);
  });
  stats.returnDelayedReads = pending.delayedReads;
  if (stats.window === 'gap') await drain();
  await repeatLogin();
  if (stats.window !== 'gap') await drain();
  const current = session();
  if (!current.active || current.logins !== 3 || current.generation !== 5) {
    throw new Error('Return login failed. Reset busy flags and invalidate old reads on logout.');
  }
  await checkStaleNotice(page);
  if (changed && changed.key === originalFilter?.key && changed.value !== originalFilter.value) {
    const after = await activeFilter(page);
    if (after?.key === changed.key && after.value === changed.value) {
      throw new Error('Filter selection carried over from the other account. Reset both the active query and the visible filter on logout before loading private data.');
    }
  }
  stats.roundTrip = true;
}

function staleNotice() {
  const notices = document.querySelectorAll('[role="status"],[role="alert"],[aria-live],.toast,.banner,[data-testid]');
  for (const node of notices) {
    if (!node.matches('[role="status"],[role="alert"],[aria-live],.toast,.banner')
        && !/(?:toast|banner|notice|message|success|alert|flash|error)/iu.test(node.dataset.testid)) continue;
    if (!node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') continue;
    const text = (node.innerText || '').trim();
    if (/登录失败|登录状态已失效|加载失败|数据读取失败|sign.in failed|login failed|failed to (?:load|fetch)/iu.test(text)) {
      return 'authenticated-load-error';
    }
    if (/已(?:成功)?(?:创建|更新|新增|保存|删除|修改|提交|添加|归还|批准|驳回)|(?:保存|创建|更新|新增|删除|修改|提交|添加|归还|批准|驳回)(?:成功|失败)|\b(?:saved|created|added|updated|submitted|deleted|approved|rejected) successfully\b/iu.test(text)) return text.slice(0, 140);
  }
  return null;
}

export async function checkSwitchedPage(page, report, session) {
  const boundary = report.steps.findIndex(s => s.action === 'saveAndLogout');
  const match = step => step.action === 'assertText' && step.ok;
  const first = report.steps.slice(0, boundary).filter(match).at(-1);
  const next = report.steps.slice(boundary + 1).find(s => match(s) && s.target === first?.target);
  if (!first || !next || first.value === next.value || !session.active || session.logins !== 2 || session.generation !== 3) {
    throw new Error('Expected two distinct logins and assertText on the same identity element before and after saveAndLogout.');
  }
  await checkStaleNotice(page);
}

async function checkStaleNotice(page) {
  const notice = await page.evaluate(staleNotice);
  if (notice === 'authenticated-load-error') {
    throw new Error('已登录的界面仍提示登录失败或数据加载失败。Compare actual JSON response keys with rendering code. Do not swallow exceptions as login errors. Restore usable controls on every exit.');
  }
  if (notice) throw new Error('Stale mutation feedback after switching accounts: ' + notice + '. Check identity after every await, including success, catch, form reset and finally.');
}

// Hold only the *reply* to the first session lookup, so a login may overtake
// it. Reuse the actual same-origin response (status, headers, body) verbatim.
// A UI that disables login until bootstrap completes remains valid.
export async function delayInitialSession(page, origin) {
  const check = { delayMs: 0, overlap: false };
  let loginStarted = false, held = null, error = null, complete = false;
  const intercept = async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.fallback();
    if (request.method() === 'POST' && /\/login\/?$/iu.test(url.pathname)) {
      loginStarted = true;
      check.overlap = Boolean(held && !complete);
    }
    const candidate = /^\/api\/(?:auth\/)?(?:me|current-user|session)\/?$/iu.test(url.pathname);
    if (held || loginStarted || request.method() !== 'GET' || !candidate) return route.fallback();
    check.delayMs = 750;
    held = (async () => {
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 6000 });
        await delay(check.delayMs);
        await route.fulfill({ response });
      } catch (cause) {
        if (request.failure()?.errorText !== 'net::ERR_ABORTED') error = cause;
        await route.abort().catch(() => null);
      } finally {
        complete = true;
      }
    })();
    return held;
  };
  await page.route('**/*', intercept);
  return async () => {
    await page.unroute('**/*', intercept);
    await held;
    if (error) throw error;
    if (check.delayMs) await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
    return check;
  };
}

// Run entirely inside the browser. Return a boolean only, never credentials.
// Match explicit, unmasked demo pairs for the submitted account. A separate
// successful login observation is required before treating a mismatch as real.
export function mismatchedDemoHint() {
  const visible = field => Boolean(field.getClientRects().length && getComputedStyle(field).visibility !== 'hidden');
  const fields = [...document.querySelectorAll('input[type="password"]')].filter(visible);
  if (fields.length !== 1 || !fields[0].value) return false;
  const password = fields[0];
  const ids = [...(password.form || document).querySelectorAll('input')].filter(field =>
    ['email', 'text'].includes(field.type) && visible(field) && field.value.trim());
  if (ids.length !== 1) return false;
  const account = ids[0].value.trim();
  const pairs = document.body.innerText.matchAll(/(?:^|[\s：:，,；;、（(])([a-z\d_.@+-]+)\s*[/／]\s*([a-z\d_.@!#+-]+)(?=$|[\s）)，,；;、。])/giu);
  for (const [, user, hint] of pairs) {
    if (user === account && /[\d@!#+]|pass(?:word)?/iu.test(hint) && hint !== password.value) return true;
  }
  return false;
}
