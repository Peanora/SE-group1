import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';

const roleIds = ['spec', 'engineering', 'verification', 'coding', 'review'];
const fixtureKey = 'browser-fixture-api-key-not-real';
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-agent-settings-browser-'));
  let app, browser;
  t.after(async () => {
    await browser?.close(); await app?.close();
    assert.equal(path.dirname(directory), os.tmpdir());
    await rm(directory, { recursive: true, force: true });
  });
  app = await createApp({ dataDir: directory, teamEnabled: false, executionService: null, agentEnvironment: {},
    verificationPlanningService: null, plannedExecutionService: null, sourceChangeService: null });
  await listen(app.server);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const settings = async () => (await fetch(`${base}/api/agent-settings`)).json();
  return { app, browser, base, settings };
}
async function ready(page, base, kind) {
  await page.goto(`${base}/${kind === 'api' ? 'api' : 'agent'}-settings.html`);
  await page.locator(kind === 'api' ? '#api-services-section' : '#agent-settings-form').waitFor();
}
const dialog = page => page.getByRole('dialog');
const saveApi = async page => {
  await dialog(page).getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'API 服务已保存并应用' }).waitFor();
};
const saveRoles = async page => {
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '角色分配已保存并应用' }).waitFor();
};
async function add(page, { name, url, model, key = '' }) {
  await page.getByRole('button', { name: '添加服务', exact: true }).click();
  await dialog(page).getByLabel('服务名称', { exact: true }).fill(name);
  await dialog(page).getByLabel('API 基础地址', { exact: true }).fill(url);
  await dialog(page).getByLabel('模型名称', { exact: true }).fill(model);
  if (key) await dialog(page).getByLabel('API 密钥', { exact: true }).fill(key);
}

test('独立 API 与 Agent 页面在桌面及窄屏配置服务和角色，保留密钥与各页职责', { timeout: 60000 }, async t => {
  const { browser, base, settings } = await fixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [], sent = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
  page.on('request', request => { if (request.method() === 'PUT' && request.url().endsWith('/api/agent-settings')) sent.push(request.postDataJSON()); });
  await ready(page, base, 'api');
  assert.equal(await page.locator('[data-agent-role]').count(), 0);
  await add(page, { name: '规划服务', url: 'https://model.invalid/v1', model: 'planner-fixture', key: fixtureKey });
  assert.equal(await dialog(page).getByLabel('API 密钥', { exact: true }).getAttribute('type'), 'password');
  await dialog(page).getByText('接口参数', { exact: true }).click();
  await dialog(page).getByLabel('JSON 输出', { exact: true }).selectOption('false');
  await dialog(page).getByLabel('思考参数', { exact: true }).selectOption('disabled');
  await dialog(page).getByText('模型单价', { exact: true }).click();
  await dialog(page).getByLabel('货币代码', { exact: true }).fill('cny');
  await dialog(page).getByLabel('每百万输入 token 单价', { exact: true }).fill('0');
  await dialog(page).getByLabel('每百万输出 token 单价', { exact: true }).fill('4.5');
  await saveApi(page);
  let snapshot = await settings(), providerId = snapshot.providers[0].id;
  assert.ok(roleIds.every(role => snapshot.roles[role] === 'env'), '添加 API 不自行改角色映射');
  assert.equal(snapshot.providers[0].hasKey, true);
  assert.equal(snapshot.providers[0].jsonMode, false);
  assert.equal(snapshot.providers[0].thinking, 'disabled');
  const pricing = { currency: 'CNY', inputPerMillion: 0, outputPerMillion: 4.5 };
  assert.deepEqual(snapshot.providers[0].pricing, pricing);
  assert.ok(!JSON.stringify(snapshot).includes(fixtureKey));
  await page.getByRole('link', { name: 'Agent 角色', exact: true }).click();
  await page.locator('[data-agent-role="review"]').waitFor();
  assert.equal(await page.locator('[data-agent-role]').count(), 5);
  assert.equal(await page.locator('input[type=password], #provider-dialog').count(), 0, '角色页只有服务元数据与绑定，不含密钥表单');
  assert.equal(await page.locator('.settings-role').last().evaluate(element => element.getBoundingClientRect().bottom <= innerHeight), true);
  for (const role of roleIds) await page.locator(`[data-agent-role="${role}"]`).selectOption(providerId);
  await saveRoles(page);
  assert.ok(!JSON.stringify(sent.at(-1)).includes('apiKey'), '角色页不提交或覆盖已有密钥');
  snapshot = await settings();
  assert.ok(roleIds.every(role => snapshot.roles[role] === providerId));
  assert.equal(snapshot.providers[0].hasKey, true);
  assert.equal(snapshot.providers[0].jsonMode, false);
  assert.equal(snapshot.providers[0].thinking, 'disabled');
  assert.deepEqual(snapshot.providers[0].pricing, pricing);
  await page.getByRole('link', { name: '管理 API 服务', exact: true }).click();
  await page.getByRole('button', { name: '编辑 规划服务', exact: true }).click();
  assert.equal(await dialog(page).getByLabel('API 密钥', { exact: true }).inputValue(), '');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#provider-dialog').evaluate(element => element.open), false);
  assert.equal(await page.getByRole('button', { name: '编辑 规划服务', exact: true }).evaluate(element => element === document.activeElement), true, 'Escape 将焦点还给编辑入口');
  await page.getByRole('button', { name: '删除 规划服务', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '请先在「Agent 角色」更换服务并保存' }).waitFor();
  assert.equal(await page.locator('[data-provider-id]').count(), 1);
  await page.getByRole('button', { name: '编辑 规划服务', exact: true }).click();
  await dialog(page).getByLabel('服务名称', { exact: true }).fill('重命名的规划服务');
  await saveApi(page);
  snapshot = await settings();
  assert.equal(snapshot.providers[0].hasKey, true);
  assert.ok(roleIds.every(role => snapshot.roles[role] === providerId), '编辑 API 原样保留角色映射');

  await page.setViewportSize({ width: 390, height: 844 });
  await add(page, { name: '本机审查', url: 'http://127.0.0.1:5101/v1', model: 'review-fixture', key: 'local-fixture-key-not-real' });
  await dialog(page).getByText('模型单价', { exact: true }).click();
  await dialog(page).getByLabel('货币代码', { exact: true }).fill('USD');
  await dialog(page).getByRole('button', { name: '保存并应用', exact: true }).click();
  await dialog(page).getByRole('alert').filter({ hasText: '请同时填写货币及两项单价' }).waitFor();
  await dialog(page).getByLabel('每百万输入 token 单价', { exact: true }).fill('1.25');
  await dialog(page).getByLabel('每百万输出 token 单价', { exact: true }).fill('2.75');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const drawerBox = await dialog(page).boundingBox();
  assert.ok(drawerBox.x >= 0 && drawerBox.width <= 390 && drawerBox.y >= 0 && drawerBox.height <= 844);
  await saveApi(page);
  snapshot = await settings(); const localId = snapshot.providers.find(provider => provider.name === '本机审查').id;
  assert.deepEqual(snapshot.providers.find(provider => provider.id === localId).pricing, { currency: 'USD', inputPerMillion: 1.25, outputPerMillion: 2.75 });
  await page.getByRole('link', { name: 'Agent 角色', exact: true }).click();
  await page.locator('[data-agent-role="review"]').selectOption(localId);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await saveRoles(page);
  await page.getByRole('link', { name: 'API 服务', exact: true }).click();
  await page.getByRole('button', { name: '编辑 本机审查', exact: true }).click();
  await dialog(page).getByLabel('清除已有密钥', { exact: true }).check();
  await saveApi(page);
  snapshot = await settings();
  assert.equal(snapshot.providers.find(provider => provider.id === localId).hasKey, false);
  assert.equal(snapshot.roles.review, localId);
  await page.getByRole('link', { name: 'Agent 角色', exact: true }).click();
  await page.locator('[data-agent-role="review"]').selectOption('env');
  await saveRoles(page);
  await page.getByRole('link', { name: 'API 服务', exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '删除 本机审查', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'API 服务已删除' }).waitFor();
  assert.equal(await page.locator('[data-provider-id]').count(), 1);
  assert.equal(await page.getByRole('button', { name: '添加服务', exact: true }).evaluate(element => element === document.activeElement), true);
  await page.reload(); await page.locator('#api-services-section').waitFor();
  snapshot = await settings();
  assert.equal(snapshot.roles.review, 'env');
  assert.deepEqual(await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)]), [[], []]);
  assert.deepEqual(errors, []);
});

test('配置 CAS 冲突保留 API 抽屉密码及角色草稿，跨页保存不覆盖另一职责', { timeout: 60000 }, async t => {
  const { browser, base, settings } = await fixture(t);
  const first = await browser.newPage(), second = await browser.newPage();
  for (const page of [first, second]) {
    await ready(page, base, 'api');
    await add(page, { name: page === first ? '先保存' : '后保存草稿', url: 'https://model.invalid/v1', model: 'fixture-model', key: fixtureKey });
  }
  await saveApi(first);
  await dialog(second).getByRole('button', { name: '保存并应用', exact: true }).click();
  await dialog(second).getByRole('alert').filter({ hasText: '当前修改仍保留' }).waitFor();
  assert.equal(await dialog(second).getByLabel('服务名称', { exact: true }).inputValue(), '后保存草稿');
  assert.equal(await dialog(second).getByLabel('API 密钥', { exact: true }).inputValue(), fixtureKey);
  let snapshot = await settings();
  assert.equal(snapshot.providers.length, 1);
  assert.equal(snapshot.providers[0].name, '先保存');
  const providerId = snapshot.providers[0].id;
  second.once('dialog', dialog => dialog.accept());
  await ready(second, base, 'agents');
  assert.equal(await second.locator('input[type=password]').count(), 0, '导航到角色页不带去密钥输入');
  assert.ok(!(await second.content()).includes(fixtureKey));
  assert.deepEqual(await second.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)]), [[], []]);
  await first.getByRole('button', { name: '编辑 先保存', exact: true }).click();
  await dialog(first).getByLabel('服务名称', { exact: true }).fill('更新后的服务');
  await saveApi(first);
  await second.locator('[data-agent-role="review"]').selectOption(providerId);
  await second.getByRole('button', { name: '保存并应用', exact: true }).click();
  await second.getByRole('alert').filter({ hasText: '当前修改仍保留' }).waitFor();
  assert.equal(await second.locator('[data-agent-role="review"]').inputValue(), providerId);
  snapshot = await settings();
  assert.equal(snapshot.providers[0].name, '更新后的服务');
  assert.equal(snapshot.roles.review, 'env');
  second.once('dialog', dialog => dialog.accept());
  const reloaded = second.waitForResponse(response => response.url().endsWith('/api/agent-settings') && response.request().method() === 'GET');
  await second.getByRole('button', { name: '重新载入配置', exact: true }).click();
  await reloaded;
  await second.locator('[data-agent-role="review"]').selectOption(providerId);
  await first.getByRole('button', { name: '编辑 更新后的服务', exact: true }).click();
  await dialog(first).getByLabel('模型名称', { exact: true }).fill('新模型草稿');
  await dialog(first).getByLabel('API 密钥', { exact: true }).fill('replacement-fixture-key');
  await saveRoles(second);
  await dialog(first).getByRole('button', { name: '保存并应用', exact: true }).click();
  await dialog(first).getByRole('alert').filter({ hasText: '当前修改仍保留' }).waitFor();
  assert.equal(await dialog(first).getByLabel('模型名称', { exact: true }).inputValue(), '新模型草稿');
  assert.equal(await dialog(first).getByLabel('API 密钥', { exact: true }).inputValue(), 'replacement-fixture-key');
  snapshot = await settings();
  assert.equal(snapshot.providers[0].model, 'fixture-model');
  assert.equal(snapshot.roles.review, providerId);
  first.once('dialog', dialog => dialog.accept());
  await ready(first, base, 'agents');
  await first.goBack();
  await first.locator('#api-services-section').waitFor();
  assert.equal(await first.locator('#provider-key').inputValue(), '');
});

test('首次读取失败可重试，未保存角色导航可取消，长列表删除拒绝在当前服务旁可见', { timeout: 45000 }, async t => {
  const { browser, base, settings } = await fixture(t);
  const initial = await settings();
  const providers = Array.from({ length: 20 }, (_, index) => ({ id: `fixture-${index}`, name: `本机服务 ${index}`, baseUrl: `http://127.0.0.1:${5100 + index}/v1`, model: `fixture-model-${index}`, jsonMode: true, thinking: '' }));
  const seeded = await fetch(`${base}/api/agent-settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: initial.revision, providers, roles: { ...initial.roles, review: providers.at(-1).id } }) });
  assert.equal(seeded.status, 200);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let writes = 0;
  page.on('request', request => { if (request.method() === 'PUT' && request.url().endsWith('/api/agent-settings')) writes++; });
  let firstGet = true;
  await page.route('**/api/agent-settings', route => {
    if (route.request().method() === 'GET' && firstGet) { firstGet = false; return route.fulfill({ status: 503, json: { error: '配置暂时不可用，请重试。' } }); }
    return route.continue();
  });
  await page.goto(`${base}/agent-settings.html`);
  await page.getByRole('alert').filter({ hasText: '配置暂时不可用' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '重新载入配置', exact: true }).isEnabled(), true);
  await page.getByRole('button', { name: '重新载入配置', exact: true }).click();
  await page.locator('[data-agent-role="spec"]').selectOption(providers[0].id);
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('link', { name: 'API 服务', exact: true }).click();
  assert.equal(new URL(page.url()).pathname, '/agent-settings.html');
  assert.equal(await page.locator('[data-agent-role="spec"]').inputValue(), providers[0].id);
  assert.equal((await settings()).roles.spec, 'env');
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: '重新载入配置', exact: true }).click();
  assert.equal(await page.locator('[data-agent-role="spec"]').inputValue(), providers[0].id);
  await page.locator('[data-agent-role="spec"]').selectOption('env');
  assert.match(await page.locator('#agent-settings-save-state').textContent(), /已应用配置版本/);
  await page.getByRole('link', { name: 'API 服务', exact: true }).click();
  const row = page.locator(`[data-provider-id="${providers.at(-1).id}"]`), remove = row.getByRole('button', { name: '删除 本机服务 19', exact: true });
  await remove.click();
  const error = row.getByRole('alert');
  await error.filter({ hasText: '请先在「Agent 角色」更换服务并保存' }).waitFor();
  const box = await error.boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= 844, '删除拒绝在当前长列表操作位置可读');
  assert.equal(await remove.evaluate(element => element === document.activeElement), true, '拒绝不抢走当前按钮焦点');
  assert.equal((await settings()).providers.length, 20);
  page.once('dialog', dialog => { assert.match(dialog.message(), /本机服务 0/); return dialog.dismiss(); });
  await page.getByRole('button', { name: '删除 本机服务 0', exact: true }).click();
  assert.equal(writes, 0, '取消删除及绑定拒绝均不提交配置');
  assert.equal((await settings()).providers.length, 20);
});

test('设置明确区分已保存角色映射与自动交付预检，保存后重新核对旧字段和阻塞原因', { timeout: 45000 }, async t => {
  const { browser, base, settings } = await fixture(t);
  const initial = await settings();
  const provider = { id: 'local-fixture', name: '本机模型', baseUrl: 'http://127.0.0.1:5101/v1', model: 'configured-model', jsonMode: true, thinking: '' };
  const seeded = await fetch(`${base}/api/agent-settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: initial.revision, providers: [provider], roles: initial.roles }) });
  assert.equal(seeded.status, 200);

  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const reason = '本机执行环境尚未可用 <img src=x>';
  let automaticDelivery = { available: true, ready: false, reason };
  let healthReads = 0;
  const mutations = [];
  page.on('request', request => {
    if (request.method() !== 'GET') mutations.push([request.method(), new URL(request.url()).pathname]);
  });
  await page.route('**/api/health', route => {
    healthReads++;
    return route.fulfill({ json: { ok: true, automaticDelivery } });
  });
  await ready(page, base, 'agents');

  const readiness = page.locator('#settings-startup-status');
  const role = page.locator('.settings-role').filter({ has: page.locator('[data-agent-role="review"]') });
  const applied = role.locator('.settings-role-applied');
  await readiness.filter({ hasText: '启动受阻' }).waitFor();
  assert.match(await readiness.textContent(), /本机执行环境尚未可用 <img src=x>/u);
  assert.equal(await readiness.locator('img').count(), 0);
  assert.match(await applied.textContent(), /环境默认.*尚未配置环境模型/su);

  await role.locator('[data-agent-role="review"]').selectOption(provider.id);
  assert.match(await applied.textContent(), /尚未配置环境模型/u, '未保存的选择不会替代后端已应用映射');
  assert.equal(healthReads, 1);
  assert.deepEqual(mutations, []);

  automaticDelivery = { available: true, ready: true };
  await saveRoles(page);
  await readiness.filter({ hasText: '启动前置已满足' }).waitFor();
  assert.match(await applied.textContent(), /本机模型.*configured-model/su);
  assert.equal((await settings()).roles.review, provider.id);
  assert.equal(healthReads, 2, '保存后重新读取真实就绪接口');

  automaticDelivery = { available: true };
  await page.getByRole('button', { name: '重新载入配置', exact: true }).click();
  await readiness.filter({ hasText: '状态未核对' }).waitFor();
  automaticDelivery = { available: false, ready: false, reason: '当前工作台未开放自动交付。' };
  await page.getByRole('button', { name: '重新载入配置', exact: true }).click();
  await readiness.filter({ hasText: '当前未开放' }).waitFor();
  assert.match(await readiness.textContent(), /当前工作台未开放自动交付/u);
  assert.equal(healthReads, 4);
  assert.deepEqual(mutations, [['PUT', '/api/agent-settings']]);
});

test('主流大模型快捷预设、一键连通测试与一键分配全部角色流程闭环', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-agent-settings-preset-'));
  let app, browser;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  });
  let pingCalls = 0;
  app = await createApp({
    dataDir: directory,
    teamEnabled: false,
    executionService: null,
    agentEnvironment: {},
    verificationPlanningService: null,
    plannedExecutionService: null,
    sourceChangeService: null,
    agentSettingsTestFetch: async (url, init) => {
      pingCalls += 1;
      assert.match(String(url), /generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions$/u);
      const auth = init?.headers?.Authorization ?? '';
      assert.equal(auth, `Bearer ${fixtureKey}`);
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
        usage: { prompt_tokens: 6, completion_tokens: 2 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  await listen(app.server);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

  await ready(page, base, 'api');
  // Click Google Gemini preset card -> auto-fills official URL & model and focuses API key
  await page.locator('[data-quick-preset="gemini"]').click();
  assert.equal(await dialog(page).getByLabel('API 基础地址', { exact: true }).inputValue(), 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(await dialog(page).getByLabel('模型名称', { exact: true }).inputValue(), 'gemini-2.5-pro');
  await dialog(page).getByLabel('API 密钥', { exact: true }).fill(fixtureKey);

  // Test connectivity right from drawer before saving
  await dialog(page).locator('#test-provider-connection').click();
  await dialog(page).locator('.settings-test-result.is-ok').waitFor();
  assert.equal(pingCalls, 1);

  // Check "apply to all roles" and save in one step
  await dialog(page).locator('#provider-apply-all').check();
  await dialog(page).getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已保存并应用到全部 Agent 角色' }).waitFor();

  const snapshot = await (await fetch(`${base}/api/agent-settings`)).json();
  assert.equal(snapshot.providers.length, 1);
  assert.equal(snapshot.providers[0].hasKey, true);
  assert.ok(roleIds.every(r => snapshot.roles[r] === snapshot.providers[0].id));
  assert.ok(!JSON.stringify(snapshot).includes(fixtureKey));
  assert.deepEqual(errors, []);
});
