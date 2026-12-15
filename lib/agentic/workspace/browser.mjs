import { chromium } from 'playwright-core';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { minimalEnv } from '../../runtime/managed-process.mjs';

function ensure(ok, message) {
  if (!ok) throw Error('浏览器核验未通过 · ' + message);
}
async function inspectImages(page, urls) {
  const broken = [];
  for (let start = 0; start < urls.length; start += 8) {
    const slice = urls.slice(start, start + 8);
    const flags = await page.evaluate(
      async (paths) =>
        Promise.all(
          paths.map(async (src) => {
            const img = new Image();
            img.src = src;
            try {
              await img.decode();
              return img.naturalWidth > 0 && img.naturalHeight > 0;
            } catch {
              return false;
            }
          }),
        ),
      slice,
    );
    flags.forEach((ok, i) => {
      if (!ok) broken.push(slice[i]);
    });
  }
  ensure(!broken.length, '无法解码的图片 ' + broken.slice(0, 3).join('、'));
}

async function checkDetail(page, view) {
  const item = page.locator('.record').first();
  await item.waitFor();
  const id = await item.getAttribute('data-record');
  const record = view.records.find((r) => r.id === id) ?? view.images.find((i) => i.id === id);
  await item.click();
  const where = page.locator('dialog[open] .where');
  ensure((await where.getAttribute('data-source')) === id, '记录与详情不一致');
  if (record) {
    const actual = await where.textContent();
    ensure(actual.includes(record.source ?? record.path), '来源不匹配');
    if (record.row)
      ensure(
        actual.includes('第 ' + record.row + (/\.json$/iu.test(record.source) ? ' 条' : ' 行')),
        '原始行号或记录序号不匹配',
      );
    ensure((await page.locator('dialog h2').textContent()) === record.title, '题名不匹配');
    if (record.quote) ensure((await page.locator('dialog .quote').textContent()) === record.quote, '原文不匹配');
  }
  await page.keyboard.press('Escape');
  const search = page.getByRole('searchbox');
  await search.fill('tf-no-hit-' + view.source);
  ensure((await page.locator('.record').count()) === 0, '搜索空结果未清除旧记录');
  await search.clear();
  ensure((await page.locator('.record').count()) > 0, '清空搜索后没有恢复');
  const filter = page.getByLabel('选择年份');
  if (await filter.isVisible()) {
    const year = await filter.selectOption({ index: 1 });
    const count = view.records.filter((r) => String(r.year) === year[0]).length;
    ensure((await page.locator('.matches').getAttribute('data-count')) === String(count), '年份筛选数量不符');
    await filter.selectOption({ index: 0 });
  }
  if (view.timeline.length >= 2) {
    const sample = view.timeline.at(-1);
    const pick = page.locator('.timeline button').last();
    await pick.click();
    const ids = await page.locator('.record').evaluateAll((elements) => elements.map((el) => el.dataset.record));
    ensure(ids.length > 0 && ids.every((id) => sample.ids.includes(id)), '编年索引指向了不同年份');
    ensure(
      (await page.locator('.matches').getAttribute('data-count')) === String(sample.ids.length),
      '年份记录分组不符',
    );
    await pick.click();
  }
}

async function fitViewport(page, width) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  ensure(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    '页面横向溢出 · ' + width,
  );
}

async function testCaution(page, view) {
  const marked = view.records.filter((r) => r.notice);
  if (!marked.length) return [];
  await page.getByRole('button', { name: '只看待核', exact: true }).click();
  ensure(
    (await page.locator('.matches').getAttribute('data-count')) === String(marked.length),
    '待核记录数量不符',
  );
  const first = page.locator('.record').first();
  const id = await first.getAttribute('data-record');
  const record = marked.find((r) => r.id === id);
  ensure(record && !record.image && !(await first.locator('img').count()), '待核记录使用了未确认配图');
  await first.click();
  ensure(
    (await page.locator('dialog .notice-detail').textContent()).includes(record.notice.text),
    '缺少原始疑问备注',
  );
  await page.keyboard.press('Escape');
  await page.locator('.reset').click();
  return ['待核标注与配图排除'];
}

async function testTrace(page, view) {
  if (!view.links) return [];
  const first = ['people', 'places', 'topics'].map((id) => view.links[id][0]).find(Boolean);
  if (!first) return [];
  const panel = page.locator('#trails');
  const center = panel.locator('.center-node');
  ensure((await center.innerText()) === first.value, '原文线索与索引不符');
  await center.click();
  const linked = await page.locator('.record').evaluateAll((items) => items.map((el) => el.dataset.record));
  const count = await page.locator('.matches').getAttribute('data-count');
  ensure(
    linked.length > 0 && linked.every((id) => first.refs.includes(id)) && Number(count) === first.refs.length,
    '线索无法回到原文',
  );
  await page.locator('.reset').click();
  return ['线索回查'];
}

async function testCharts(page, view) {
  if (!view.charts.length) return [];
  const chart = view.charts[0];
  const table = view.tables.find((t) => t.source === chart.source && t.sheet === chart.sheet);
  const field = table.columns.indexOf(chart.column);
  const amount = table.columns.indexOf(chart.metric);
  const lines = table.rows.filter(
    (r) => r.cells[amount] && (r.cells[field].slice(0, 60) || '未分类') === chart.items[0].name,
  );
  ensure(lines.length === chart.items[0].count, '参与合计的明细数量不符');
  const total = lines.reduce((a, r) => a + Number(r.cells[amount]), 0);
  ensure(Math.abs(total - chart.items[0].sum) < 1e-8, '分组数值与来源不同');
  const bar = page.locator('.bar-line').first();
  ensure((await bar.locator('span').textContent()) === chart.items[0].name, '图表标签不一致');
  await bar.click();
  ensure((await page.locator('.matches').getAttribute('data-count')) === String(lines.length), '分组明细数量不符');
  await page.locator('.reset').click();
  const measure = page.getByLabel('比较指标');
  if (view.charts.length > 1) {
    await measure.selectOption('1');
    ensure(
      await page
        .locator('.chart-overview')
        .first()
        .textContent()
        .then((s) => s.includes(view.charts[1].metric)),
      '切换指标后未更新',
    );
  }
  return ['分组合计与明细'];
}

async function testReader(page, view) {
  if (view.kind !== 'reader' || !view.records.length) return [];
  const lines = view.records.filter((r) => r.source === view.records[0].source);
  const book = page.locator('#reader');
  if (lines.length > 1) await book.getByText('下一段', { exact: false }).click();
  const expected = lines.length > 1 ? lines[1] : lines[0];
  ensure(
    (await book.locator('.book-text').textContent()) === (expected.quote || expected.title),
    '分段阅读未对应原文',
  );
  await book.locator('.all-links').click();
  ensure((await page.locator('dialog .where').getAttribute('data-source')) === expected.id, '阅读出处定位失败');
  await page.keyboard.press('Escape');
  return ['分段阅读'];
}

async function testGallery(page, view) {
  const stage = page.locator('.hero');
  if (!(await stage.count())) return [];
  const next = stage.getByRole('button', { name: '下一幅' });
  const step = (await next.isVisible()) ? 1 : 0;
  if (step) await next.click();
  const expected = view.order[step] || view.images[step].id;
  await stage.locator('.picture').click();
  ensure((await page.locator('dialog .where').getAttribute('data-source')) === expected, '轮播图与来源不一致');
  await page.locator('.art-detail').click();
  ensure(
    await page.locator('.zoom img').evaluate((img) => img.decode().then(() => img.naturalWidth > 0)),
    '原图无法展开',
  );
  await page.locator('.back-to-detail').click();
  await page.keyboard.press('Escape');
  return ['配图来源与放大'];
}

async function browse(browser, dir, view, files, signal, shot, preview) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const allowed = new Set(files.map((name) => pathToFileURL(path.join(dir, name)).href));
  const errors = [];
  page.setDefaultTimeout(9000);
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 160)));
  await page.route('**/*', (route) => {
    if (allowed.has(route.request().url())) return route.continue();
    errors.push('未登记的资源请求');
    return route.abort();
  });
  await page.goto(pathToFileURL(path.join(dir, 'index.html')).href, { waitUntil: 'load' });
  signal.throwIfAborted();
  ensure(
    (await page.locator('#collection').getAttribute('data-ready')) === String(view.records.length),
    '页面未就绪 ' + errors.join(' / '),
  );
  ensure((await page.locator('h1').textContent()) === view.title, '标题不一致');
  await fitViewport(page, 1440);
  await page.evaluate(() =>
    Promise.all(Array.from(document.querySelectorAll('.picture img'), (img) => img.decode())),
  );
  if (shot) await page.screenshot({ path: shot, animations: 'disabled' });
  if (preview) {
    ensure(!errors.length, errors.join(' / '));
    return;
  }
  await checkDetail(page, view);
  const interactions = ['明细来源', '搜索与恢复'];
  if (view.timeline.length > 1) interactions.push('按年定位与条数核对');
  for (const check of [testCaution, testTrace, testCharts, testReader, testGallery])
    interactions.push(...(await check(page, view)));
  await page.locator('#scope').click();
  ensure((await page.locator('dialog[open] .audit').textContent()).includes(view.source), '资料版本不一致');
  await page.keyboard.press('Escape');
  await fitViewport(page, 390);
  await page.getByRole('searchbox').fill('no-match-' + view.source);
  await page.locator('.reset').click();
  ensure((await page.locator('.record').count()) > 0, '小屏重置失败');
  await inspectImages(
    page,
    view.images.map((i) => i.src),
  );
  signal.throwIfAborted();
  ensure(!errors.length, errors.join(' / '));
  return {
    widths: [1440, 390],
    recordCount: view.records.length,
    decoded: view.images.length,
    engine: browser.version(),
    interactions,
    summary:
      '已检查搜索、详情、出处和两种屏幕宽度' +
      (view.images.length ? '，解码 ' + view.images.length + ' 张图片' : '') +
      '。',
  };
}

// Only trusted local viewer code is executable. Requests outside the sealed
// package are denied. Both the preview and a freshly extracted ZIP use file://.
export async function verifyInBrowser({ dir, view, files, signal, shot, preview = false }) {
  signal.throwIfAborted();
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
  const close = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    return await browse(browser, dir, view, files, signal, shot, preview);
  } finally {
    signal.removeEventListener('abort', close);
    await browser.close();
  }
}
