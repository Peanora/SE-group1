import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]))
  : new URL('./public/index.html', import.meta.url);
const errors = [];
async function open(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 850 },
    offline: true,
  });
  page.setDefaultTimeout(3000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('request', (r) => {
    if (/^https?:/.test(r.url())) errors.push(r.url());
  });
  await page.goto(entry.href);
  return page;
}
async function drag(page, handle, dx) {
  await handle.evaluate((el) =>
    el.scrollIntoView({ block: 'center', inline: 'center' }),
  );
  const box = await handle.boundingBox();
  assert.ok(box && box.width && box.height);
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 12 });
  await page.mouse.up();
}
async function compose(input) {
  await input.focus();
  await input.dispatchEvent('compositionstart', { data: 'pin' });
  await input.dispatchEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    isComposing: true,
    bubbles: true,
  });
  await input.dispatchEvent('compositionend', { data: '拼' });
  assert.ok(await input.evaluate((el) => el === document.activeElement));
}
const task = (id, group = '甲') => ({
  id,
  name: id,
  group,
  start: '2028-02-27',
  end: '2028-02-29',
});
const read = (page) =>
  page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
async function seed(page, data) {
  await page.evaluate(
    ([k, v]) => localStorage.setItem(k, v),
    [key, typeof data === 'string' ? data : JSON.stringify(data)],
  );
  await page.reload();
}
async function add(page, name) {
  await page.click('#new-task');
  await page.fill('#task-name', name);
  await page.fill('#task-start', '2028-02-27');
  await page.fill('#task-end', '2028-02-29');
  await page.click('#save-task');
  await page.locator('#editor').waitFor({ state: 'hidden' });
}
async function history(page) {
  for (const name of ['A', 'B', 'C']) await add(page, name);
  await page.keyboard.press('Control+z');
  await page.click('#undo');
  assert.deepEqual(
    (await read(page)).tasks.map((t) => t.name),
    ['A'],
  );
  await add(page, 'D');
  assert.ok(await page.isDisabled('#redo'));
  await page.keyboard.press('Control+y');
  assert.deepEqual(
    (await read(page)).tasks.map((t) => t.name),
    ['A', 'D'],
  );
  await page.click('#undo');
  await page.reload();
  assert.equal(await page.textContent('#stat-total'), '1');
  assert.deepEqual(
    (await read(page)).tasks.map((t) => t.name),
    ['A'],
  );
  await page.locator('.task-title').dblclick();
  await compose(page.locator('.inline-name'));
  await page.keyboard.press('Escape');
  await compose(page.locator('#search'));
  await page.click('#new-task');
  await page.fill('#task-name', '拼音');
  await compose(page.locator('#task-name'));
  assert.ok(await page.isVisible('#editor'));
  await page.keyboard.press('Escape');
  assert.equal((await read(page)).tasks.length, 1);
}
async function backupText(page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#storage-export'),
  ]);
  const chunks = [];
  for await (const chunk of await download.createReadStream())
    chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
async function storage(page) {
  const literal = '<b>计划</b>';
  await seed(page, [{ ...task('literal'), name: literal }]);
  assert.equal(await page.locator('.task-title').textContent(), literal);
  assert.equal(await page.locator('.task-title b').count(), 0);
  await seed(page, '{broken');
  assert.ok(await page.isVisible('#storage-dialog'));
  for (const button of ['#storage-export', '#storage-reset'])
    assert.ok(await page.isEnabled(button));
  assert.equal(await backupText(page), '{broken');
  await page.click('#storage-close');
  await seed(page, [task('旧任务')]);
  const doc = await read(page);
  assert.ok(doc.schemaVersion);
  assert.deepEqual(doc.tasks[0].dependencies, []);
  for (const [k, v] of Object.entries(task('旧任务')))
    assert.equal(doc.tasks[0][k], v);
  await seed(page, chain());
  const expected = await read(page);
  assert.deepEqual(expected.tasks[2].dependencies, ['B']);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#export'),
  ]);
  const chunks = [];
  for await (const chunk of await download.createReadStream())
    chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), expected);
}
const row = (page, name) => page.locator('.task-row').filter({ hasText: name });
const dates = async (page) =>
  (await read(page)).tasks.map((t) => [t.start, t.end]);
async function resize(page) {
  await seed(page, [task('R')]);
  const r = row(page, 'R');
  await drag(page, r.locator('.bar-cell').nth(1), 32);
  assert.deepEqual(await dates(page), [['2028-02-28', '2028-03-01']]);
  await drag(page, r.locator('.edge.left'), -32);
  assert.deepEqual(await dates(page), [['2028-02-27', '2028-03-01']]);
  await drag(page, r.locator('.edge.right'), 32);
  assert.deepEqual(await dates(page), [['2028-02-27', '2028-03-02']]);
  await page.keyboard.press('Control+z');
  assert.deepEqual(await dates(page), [['2028-02-27', '2028-03-01']]);
  await page.keyboard.press('Control+y');
  await page.reload();
  assert.deepEqual(await dates(page), [['2028-02-27', '2028-03-02']]);
}
async function filter(page) {
  await seed(
    page,
    [1, 2, 3, 4, 5].map((i) => task('T' + i, [3, 5].includes(i) ? '乙' : '甲')),
  );
  const before = await read(page);
  await page.selectOption('#group-filter', { label: '乙' });
  await page.selectOption('#sort', 'name');
  assert.equal(await page.locator('.task-row').count(), 2);
  await row(page, 'T3')
    .locator('.grip')
    .dragTo(row(page, 'T5').locator('.task-title'));
  assert.deepEqual(await page.locator('.task-title').allTextContents(), [
    'T5',
    'T3',
  ]);
  const reordered = await read(page);
  for (const i of [0, 1, 3])
    assert.deepEqual(reordered.tasks[i], before.tasks[i]);
  await page.click('#undo');
  await page.selectOption('#sort', 'name');
  const target = row(page, 'T5');
  await drag(page, target.locator('.bar-cell').nth(1), 32);
  const shifted = await read(page);
  assert.equal(shifted.tasks[4].start, '2028-02-28');
  assert.deepEqual(shifted.tasks.slice(0, 4), before.tasks.slice(0, 4));
  await target.locator('input[type=checkbox]').check();
  await page.click('#delete-selected');
  await page.click('#confirm-delete');
  await page.selectOption('#group-filter', '');
  assert.deepEqual((await read(page)).tasks, before.tasks.slice(0, 4));
  await page.click('#undo');
  assert.deepEqual(await read(page), shifted);
  await page.click('#redo');
  assert.equal(await page.locator('.task-row').count(), 4);
}
function chain(locked = false) {
  return [
    task('A'),
    {
      ...task('B'),
      dependencies: ['A'],
      start: '2028-03-01',
      end: '2028-03-01',
    },
    {
      ...task('C'),
      dependencies: ['B'],
      start: '2028-03-02',
      end: '2028-03-02',
      locked,
    },
  ];
}
async function cascade(page) {
  const move = () => drag(page, row(page, 'A').locator('.bar-cell').nth(1), 32);
  await seed(page, chain());
  await move();
  assert.deepEqual(await dates(page), [
    ['2028-02-28', '2028-03-01'],
    ['2028-03-02', '2028-03-02'],
    ['2028-03-03', '2028-03-03'],
  ]);
  await seed(page, chain(true));
  const before = await read(page);
  await move();
  assert.match(await page.innerText('#banner'), /锁定/);
  assert.deepEqual(await read(page), before);
}
const key = 'xuke-gantt-document';
async function invalid(page) {
  await seed(page, chain());
  const prev = await read(page);
  await row(page, 'A').getByText('编辑').click();
  await page.check('#deps-list input[value=C]');
  await page.click('#save-task');
  assert.match(await page.innerText('#form-error'), /环/);
  await page.keyboard.press('Escape');
  const cycle = chain();
  cycle[0].dependencies = ['C'];
  for (const data of [
    cycle,
    [task('X'), task('X')],
    [{ ...task('X'), start: '2027-02-29' }],
  ]) {
    await page.setInputFiles('#import-file', {
      name: 'invalid.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(data)),
    });
    await page.waitForFunction(
      () => !document.querySelector('#import-file').value,
    );
    assert.match(await page.innerText('#banner'), /失败|无效|重复|环/);
    assert.deepEqual(await read(page), prev);
  }
  await page.setInputFiles('#import-file', {
    name: 'valid.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([task('X')])),
  });
  await page.waitForFunction(
    () => document.querySelector('#stat-total').textContent === '1',
  );
  await page.click('#undo');
  assert.deepEqual(await read(page), prev);
}
async function quota(page) {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
  });
  await add(page, '未保存');
  const backup = JSON.parse(await backupText(page));
  assert.equal(backup.schemaVersion, 2);
  assert.deepEqual(
    backup.tasks.map((t) => t.name),
    ['未保存'],
  );
  assert.equal(await read(page), null);
  assert.ok(await page.isVisible('#storage-dialog'));
  assert.match(await page.innerText('#storage-message'), /空间|配额|存储/);
  assert.ok(
    await page.evaluate(
      () =>
        !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    ),
  );
}
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  console.log('Edge', browser.version());
  const checks = [history, storage, filter, cascade, invalid, resize, quota];
  for (const [check, width] of [
    ...checks.map((fn) => [fn, 1280]),
    [resize, 390],
  ]) {
    const page = await open(browser, width);
    try {
      if (errors.length) throw Error(errors.join(' '));
      await check(page);
      console.log('PASS', check.name, width);
    } catch (e) {
      console.error(check.name, width, e.stack.slice(0, 700));
      process.exitCode = 1;
    } finally {
      await page.close();
    }
    if (errors.length) break;
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
const profile = await mkdtemp(resolve(tmpdir(), 'p6-edge-'));
try {
  for (const first of [true, false]) {
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'msedge',
      headless: true,
      offline: true,
    });
    try {
      const page = context.pages()[0];
      await page.goto(entry.href);
      if (first) {
        await add(page, '新建');
        await page.getByTestId('task-edit-button').click();
        await page.fill('#task-name', '重启验证');
        await page.click('#save-task');
        assert.equal((await read(page)).tasks[0].name, '重启验证');
      } else
        assert.deepEqual(await page.locator('.task-title').allTextContents(), [
          '重启验证',
        ]);
    } finally {
      await context.close();
    }
  }
  console.log('PASS restart');
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
