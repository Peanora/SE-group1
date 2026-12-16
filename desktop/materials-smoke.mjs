import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright-core';
import { digest, inventory } from '../lib/agentic/workspace/library.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'taskflow-materials-'));
const output = path.join(root, 'exported.zip');
const exe = process.argv[2];
const folder = process.env.TF_MATERIAL_FIXTURE || path.join(root, '城市观察');
const captures = process.env.TF_SCREENSHOTS;
const env = {
  ...process.env,
  TASKFLOW_DESKTOP_HOME: path.join(root, 'prefs'),
  TASKFLOW_NODE: process.execPath,
  LLM_BASE_URL: 'http://127.0.0.1:1/v1',
  LLM_API_KEY: 'offline-test',
  LLM_MODEL: 'fixture',
};
delete env.ELECTRON_RUN_AS_NODE;
const errors = [];
const button = (page, name) => page.getByRole('button', { name, exact: true });
const click = (page, name) => button(page, name).click();

async function fixture() {
  if (process.env.TF_MATERIAL_FIXTURE) return;
  await mkdir(folder);
  await writeFile(
    path.join(folder, '记录.csv'),
    '标题,年份,图片,数量,类别\n街区,2022,街区.png,12,城市\n水岸,2024,,16,风景',
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  for (const name of ['街区', '街路']) await writeFile(path.join(folder, name + '.png'), png);
}

async function launch() {
  const app = await _electron.launch({
    executablePath: exe || undefined,
    args: exe ? [] : ['desktop/main.mjs'],
    env,
    timeout: 25000,
  });
  app.process().stderr.on('data', (data) => {
    if (/Error|error|\[server\]/u.test(data.toString())) console.error(String(data).slice(0, 400));
  });
  const page = await app.firstWindow({ timeout: 24000 });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (entry) => {
    if (entry.type() === 'error') console.error('renderer', entry.text().slice(0, 300));
  });
  page.setDefaultTimeout(24000);
  await app.evaluate(
    ({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.folder] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.output });
    },
    { folder, output },
  );
  await click(page, '资料创作');
  return { app, page };
}
async function quit(app) {
  if (!app) return;
  await app.evaluate(({ app: main }) => main.quit()).catch(() => undefined);
  await app.close().catch(() => undefined);
}
async function shot(page, name) {
  if (!captures) return;
  await mkdir(captures, { recursive: true });
  await page.screenshot({ path: path.join(captures, name + '.png'), scale: 'css', animations: 'disabled' });
}
async function measure(page) {
  const overflow = await page
    .locator('.mf-core,.mf-side-content,.mf-rail')
    .evaluateAll((items) => items.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className));
  assert.deepEqual(overflow, []);
}
async function preview({ app, page }, label, name) {
  const win = app.waitForEvent('window', { timeout: 20000 });
  await click(page, label);
  const popup = await win;
  await popup.waitForSelector('#collection[data-ready]');
  assert.equal(await popup.evaluate(() => typeof window.taskflow), 'undefined');
  await shot(popup, name);
  await popup.close();
}
async function initial({ app, page }) {
  await shot(page, '01-welcome');
  await click(page, '选择资料文件夹');
  await page.getByLabel('创作要求').fill('根据资料制作一份图文展览，按年份和类别浏览，并保留每一条出处。');
  await page.getByLabel('资料类型').selectOption('table');
  await shot(page, '02-input');
  await page.locator('.mf-file').first().click();
  await page.locator('.mf-sheet td').first().waitFor();
  await page.locator('.mf-fields summary').first().click();
  if (!process.env.TF_MATERIAL_FIXTURE) await page.getByLabel('字段 · 标题').first().selectOption('标题');
  await shot(page, '03-table');
  await click(page, '文件清单');
  await page.getByLabel('资料类型').selectOption('image');
  await page.locator('.mf-file').first().click();
  await page.waitForFunction(() => document.querySelector('.mf-photo')?.naturalWidth > 0);
  await click(page, '文件清单');
  const criteria = page.locator('.mf-criteria');
  await criteria.locator('summary').click();
  await criteria.getByLabel('至少几条记录').fill('2');
  await criteria.getByLabel('至少几张不同图片').fill('1');
  await criteria.getByLabel('可按年浏览', { exact: false }).check();
  if (!process.env.TF_MATERIAL_FIXTURE) {
    await criteria.getByLabel('对账列名').fill('数量');
    await criteria.getByLabel('预期合计').fill('29');
    await criteria.getByLabel('可按类别比较', { exact: false }).check();
    await criteria.getByLabel('必须收录的文件').fill('记录.csv');
  }
  await criteria.scrollIntoViewIfNeeded();
  await measure(page);
  await shot(page, '03-criteria');
  await criteria.locator('summary').click();
  await click(page, '分配模型');
  await page.getByLabel('规划师', { exact: false }).check();
  await click(page, '核对用量');
  await button(page, '确认并启动 1 个角色').waitFor();
  await shot(page, '04-estimate');
  await click(page, '返回调整');
  await click(page, '全部改用本地');
  await click(page, '分配模型');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(880, 660));
  await measure(page);
  await shot(page, '05-small');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 910));
  await click(page, '开始创作');
  await button(page, '确认范围并继续').waitFor();
  await shot(page, '06-review');
  console.log('Imported table and image, checked model confirmation without sending. At human decision.');
}
async function resumed(session) {
  const { page } = session;
  await button(page, '确认范围并继续').waitFor();
  if (!process.env.TF_MATERIAL_FIXTURE)
    await page.locator('.mf-conflict select').first().selectOption({ index: 1 });
  await click(page, '确认范围并继续');
  if (!process.env.TF_MATERIAL_FIXTURE) {
    await page.locator('.mf-results').waitFor();
    assert.match(await page.locator('.mf-results').innerText(), /未满足 · 28/);
    assert.match(await page.locator('.mf-side-content').innerText(), /1\s*可用图片/);
    await shot(page, '06-mismatch');
    await click(page, '复制要求并重新配置');
    await page.locator('.mf-criteria summary').click();
    assert.equal(await page.getByLabel('预期合计').inputValue(), '29');
    assert.equal(await page.locator('.mf-criteria').getByRole('checkbox', { checked: true }).count(), 2);
    await page.getByLabel('预期合计').fill('28');
    await click(page, '开始创作');
    await page.locator('.mf-conflict select').first().selectOption({ index: 1 });
    await click(page, '确认范围并继续');
  }
  await button(page, '选用 A').waitFor();
  await measure(page);
  await shot(page, '07-choice');
  await click(page, '依赖图');
  await page.locator('.mf-map button').first().click();
  await page.locator('.mf-proof').waitFor();
  await page.locator('.mf-map').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await shot(page, '07-map');
  await click(page, '列表');
  await click(page, '运行总览');
  await preview(session, '预览 B', '08-alternative');
  await click(page, '选用 A');
  await button(page, '打开作品').waitFor({ timeout: 75000 });
  await shot(page, '09-complete');
  await preview(session, '打开作品', '10-final');
  await page
    .getByRole('button', { name: /^导出 ZIP/ })
    .first()
    .click();
  await page.getByText('已导出并复核', { exact: false }).waitFor();
  const initialHash = digest(await readFile(output));
  const first = await page.locator('.mf-delivery code').first().textContent();
  assert.ok(first.includes(initialHash));
  await click(page, '切换主题');
  await click(page, '核对原始记录');
  await page.locator('.mf-record').first().waitFor();
  await shot(page, '11-records');
  await click(page, '切换主题');
  await click(page, '调整作品');
  const revision = page.getByRole('dialog', { name: '确认调整' });
  await revision.waitFor();
  assert.ok(await revision.evaluate((el) => el.contains(document.activeElement)));
  await page.keyboard.press('Escape');
  await revision.waitFor({ state: 'hidden' });
  await click(page, '调整作品');
  await page.getByLabel('作品标题').fill('再次翻阅');
  await page.getByLabel('配色').selectOption('plum');
  await shot(page, '12-revision');
  await click(page, '确认返工');
  await button(page, '选用 B').waitFor();
  await click(page, '选用 B');
  await page.getByText('版本 2', { exact: false }).first().waitFor({ timeout: 75000 });
  await page.getByText('查看历史作品').click();
  assert.equal(await page.locator('.mf-delivery').count(), 2);
  assert.equal(await page.locator('.mf-delivery code').last().textContent(), first);
  await shot(page, '13-history');
  await click(page, '动态');
  await page.locator('.mf-log details').waitFor();
  assert.ok((await page.locator('.mf-log').innerText()).includes('重做'));
  const details = await page.evaluate(async (f) => {
    const get = async (verb, rest = {}) =>
      (await window.taskflow.call('workspace', { verb, folder: f, useProject:true, ...rest })).value;
    const item = (await get('list'))[0];
    return get('status', { runId: item.id });
  }, folder);
  assert.equal(details.calls.length, 0);
  assert.equal(details.criteria.timeline, true);
  assert.equal(details.tasks.find((t) => t.id === 'criteria').attempt, 1);
  assert.equal(details.tasks.find((t) => t.id === 'criteria').status, 'completed');
  if (!process.env.TF_MATERIAL_FIXTURE) assert.equal(details.mappings[0].fields.title, '标题');
  assert.equal(details.statistics.images, details.versions[1].replay.decoded);
  if (!process.env.TF_MATERIAL_FIXTURE) assert.equal(details.statistics.matched, 1);
  assert.equal(details.tasks.find((t) => t.id === 'join').attempt, 1);
  assert.equal(details.tasks.find((t) => t.id === 'editor').attempt, 2);
  assert.equal(details.versions.length, 2);
  assert.equal(details.versions[1].edition, 'B');
  assert.equal(details.versions[1].title, '再次翻阅');
  assert.equal(details.versions[0].hash, initialHash);
  console.log(
    JSON.stringify({
      id: details.id,
      versions: details.versions.map((v) => v.hash),
      modelCalls: details.calls.length,
    }),
  );
}
async function smoke() {
  await fixture();
  const before = await inventory(folder);
  let session;
  try {
    session = await launch();
    await initial(session);
    await quit(session.app);
    session = null;
    session = await launch();
    await resumed(session);
    assert.deepEqual(errors, []);
    assert.equal((await inventory(folder)).digest, before.digest);
    console.log('MATERIALS_DESKTOP_PASS', root);
  } catch (error) {
    if (session) {
      await shot(session.page, 'error').catch(() => undefined);
      console.error(
        (
          await session.page
            .locator('.mf')
            .innerText({ timeout: 1000 })
            .catch(() => '')
        ).slice(0, 950),
      );
    }
    throw error;
  } finally {
    await quit(session?.app);
  }
}
await smoke();
