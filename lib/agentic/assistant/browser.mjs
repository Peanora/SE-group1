import { chromium } from 'playwright-core';
import { minimalEnv } from '../../runtime/managed-process.mjs';
import { digest, hashJson } from '../workspace/library.mjs';

export const isolatedSite = 'https://taskflow-preview.invalid';
const media = {
  html: 'text/html',
  htm: 'text/html',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  css: 'text/css',
  svg: 'image/svg+xml',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/plain',
};
export function previewAsset(files, raw) {
  let name;
  try {
    const url = new URL(raw);
    if (url.origin !== isolatedSite || url.username || url.password) return null;
    name = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
  const body = files.get(name);
  if (!body) return null;
  return {
    body,
    contentType: (media[name.split('.').at(-1).toLowerCase()] || 'text/plain') + '; charset=utf-8',
    headers: {
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  };
}
export const previewUrl = (name) => isolatedSite + '/' + name.split('/').map(encodeURIComponent).join('/');
export const pageVersion = (files) => hashJson([...files].map(([name, bytes]) => [name, digest(bytes)]));

async function formStep(page, step) {
  const { label, fill, select } = step;
  if (
    typeof label !== 'string' ||
    !label.trim() ||
    label.length > 200 ||
    (fill !== undefined) === (select !== undefined)
  )
    throw Error('需要唯一表单标签和填入值或选项文字。');
  const byLabel = page.getByLabel(label, { exact: true });
  const target = byLabel.filter({ visible: true });
  if (typeof fill === 'string' && fill.length <= 2000) {
    await target.fill(fill);
    return '填写 ' + label;
  }
  if (typeof select === 'string' && select.length <= 200) {
    const byName = page.getByRole('combobox', { name: label, exact: true });
    await target.or(byName).selectOption({ label: select });
    return '选择 ' + label + ' · ' + select;
  }
  throw Error('表单值必须为有限长度的文字。');
}

async function interaction(page, step) {
  if (step?.reload === true) {
    await page.reload({ waitUntil: 'load', timeout: 9000 });
    return '刷新页面';
  }
  if (step?.label !== undefined) return formStep(page, step);
  if (typeof step?.text !== 'string' || !step.text.trim() || step.text.length > 200)
    throw Error('页面检查需要简短的可见文本。');
  const target = page
    .getByText(step.text, { exact: step.exact === true })
    .filter({ visible: true })
    .first();
  if (step.click === true) await target.click();
  else await target.waitFor({ state: 'visible' });
  return (step.click ? '点击 ' : '可见 ') + step.text;
}

async function runChecks(page, interactions, rule) {
  const checked = [];
  if (rule) {
    const result = page.getByText(rule.appears, { exact: true }).filter({ visible: true });
    if (await result.count()) throw Error('“' + rule.appears + '”在点击前已可见，无法证明交互生效。');
    const target = page.getByText(rule.click, { exact: true }).filter({ visible: true });
    if ((await target.count()) !== 1) throw Error('未找到唯一可见的“' + rule.click + '”按钮或文字。');
    await target.click();
    await result
      .first()
      .waitFor({ state: 'visible' })
      .catch(() => {
        throw Error('点击后未出现“' + rule.appears + '”。');
      });
    checked.push('验收：点击“' + rule.click + '”后新出现“' + rule.appears + '”');
  }
  for (const step of interactions) checked.push(await interaction(page, step));
  return checked;
}
async function checkPage(browser, ...args) {
  let timer;
  try {
    // A page can block its renderer even when Playwright locator timeouts are configured.
    return await Promise.race([
      inspectPage(browser, ...args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('页面长时间无响应，已停止本次核验。')), 45000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function inspectPage(browser, files, name, interactions, width, signal, rule) {
  signal?.throwIfAborted();
  const page = await browser.newPage({
    viewport: { width, height: 800 },
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const errors = [];
  page.setDefaultTimeout(3500);
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
  page.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));
  page.on('popup', (popup) => popup.close().catch(() => {}));
  if (page.routeWebSocket) await page.routeWebSocket('**/*', (ws) => ws.close());
  await page.context().route('**/*', async (route) => {
    const result = previewAsset(files, route.request().url());
    if (!result || route.request().method() !== 'GET') {
      if (route.request().resourceType() !== 'other') errors.push('存在未提供或外部资源');
      return route.abort();
    }
    return route.fulfill(result);
  });
  await page.goto(previewUrl(name), { waitUntil: 'load', timeout: 9000 });
  const checked = await runChecks(page, interactions, rule);
  const summary = await page.evaluate(() => ({
    title: document.title,
    body: document.body.innerText.trim().slice(0, 1200),
    overflow: document.documentElement.scrollWidth > innerWidth + 4,
    media: document.querySelectorAll('canvas,svg,img').length,
    broken: [...document.images].filter((x) => x.complete && !x.naturalWidth).length,
  }));
  if (new URL(page.url()).origin !== isolatedSite || (!summary.body && !summary.media))
    errors.push('空白或跳到了外部页面');
  if (summary.broken) errors.push('存在缺失图片');
  if (summary.overflow) errors.push('横向溢出');
  if (errors.length) throw Error(width + 'px 浏览器核验未通过 · ' + errors.slice(0, 3).join('，'));
  const shot = await page.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 });
  await page.close();
  return { width, summary, checked, screenshot: digest(shot), shot };
}

export async function verifyPage(files, name, interactions = [], signal, rules = [], earlier = []) {
  if (!files.has(name) || !/\.(html|htm)$/iu.test(name)) throw Error('未找到 HTML 成果。');
  if ([interactions, ...earlier].some((steps) => !Array.isArray(steps) || steps.length > 10))
    throw Error('每组最多检查 10 个浏览器操作。');
  signal?.throwIfAborted();
  const browser = await chromium.launch({
    channel: 'msedge',
    headless: true,
    chromiumSandbox: true,
    env: minimalEnv(),
    timeout: 15000,
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
    ],
  });
  const close = () => void browser.close().catch(() => {});
  signal?.addEventListener('abort', close, { once: true });
  try {
    const checks = [];
    for (const width of [1280, 390]) {
      const replayed = [];
      for (const steps of earlier) {
        const trial = await checkPage(browser, files, name, steps, width, signal);
        replayed.push(...trial.checked);
      }
      let screen = await checkPage(browser, files, name, interactions, width, signal);
      screen.checked = [...replayed, ...screen.checked];
      for (const rule of rules) {
        const verified = await checkPage(browser, files, name, [], width, signal, rule);
        screen = { ...verified, checked: [...screen.checked, ...verified.checked] };
      }
      checks.push(screen);
    }
    return { checks, engine: browser.version(), version: pageVersion(files) };
  } finally {
    signal?.removeEventListener('abort', close);
    await browser.close();
  }
}
