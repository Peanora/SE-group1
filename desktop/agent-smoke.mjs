import { _electron } from 'playwright-core';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { digest } from '../lib/agentic/workspace/library.mjs';
import { parseWorkbook } from '../lib/agentic/workspace/tables.mjs';
import { chatReply, checkChat } from './chat-scenarios.mjs';

import { coreReply, checkCore } from './core-scenarios.mjs';

const coreOnly=process.argv.includes('--core');
const chatOnly = process.argv.includes('--chat');
const temp = await mkdtemp(path.join(tmpdir(), 'tf-unified-smoke-'));
const folder = path.join(temp, 'survey'),
  profile = path.join(temp, 'profile');
const screen = process.env.TF_SCREENSHOTS;
const output = path.join(temp, '结果.csv');
const model = 'local-survey-fixture';
const errors = [];
const mcpEvents = [];
const calls = [];
let developmentRequests;
const original = '样点,数量,图像\n池塘,17,a.jpg\n河岸,23,b.jpg\n';
const goal = '分析这个目录，把缺少配图的记录写到 结果.csv，只交付这一个文件。';
const next = '把刚才结果的地点做成一个离线查询页，点展开能看到数量。';
const html =
  '<!doctype html><html lang="zh"><meta charset="utf-8"><title>观测记录</title><body><h1>河岸</h1><button onclick="this.nextElementSibling.hidden=false">展开</button><p hidden>23 条记录</p></body></html>';
function reply(body) {
  assert.equal(body.model, model);
  const text = body.messages.at(-1).content;
  const data = JSON.parse(body.messages[1].content.split('\n').slice(1).join('\n'));
  assert.ok(!JSON.stringify(data).includes('no-secret-data'));
  if (coreOnly) return coreReply(text, data);
  if (chatOnly) return chatReply(text, data);
  if (text.includes('缺少配图')) {
    if (!data.latest.length) return { plan: '先核对表格与文件名', actions: [{ tool: 'read', path: '记录.csv' }] };
    assert.match(JSON.stringify(data.latest), /河岸/);
    return {
      actions: [
        {
          tool: 'compute',
          paths: ['记录.csv'],
          script:
            "const [head,...rows]=data.files['记录.csv'];const out=rows.filter(r=>!data.paths.includes(r[2]));return {result:out.length,files:{'结果.csv':[head,...out].map(r=>r.join(',')).join('\\n')}};",
        },
      ],
      answer: '核对过文件清单，河岸缺少配图。',
    };
  }
  if (text.includes('离线查询页')) {
    assert.ok(data.history.some((h) => h.goal === goal));
    if (!data.latest.length) return { actions: [{ tool: 'read', path: '@/结果.csv' }] };
    assert.match(JSON.stringify(data.latest), /河岸/);
    return {
      actions: [
        { tool: 'write', path: 'index.html', content: html },
        { tool: 'browser', path: 'index.html', steps: [{ text: '展开', click: true }, { text: '23 条记录' }] },
      ],
      answer: '查询页已生成，点击展开可以查看数量。[打开查询页面](@/index.html)',
    };
  }
  if (text.includes('开始一个软件项目'))
    return { actions: [{ tool: 'develop', request: '将上一版观测清单做成支持多人录入的应用。' }] };
  if (text.includes('协作演练')) return collaboration(data);
  if (text.includes('提交整理')) {
    assert.deepEqual(
      data.attachments.map((f) => f.path),
      ['attachment:extra.tsv', 'attachment:note.txt'],
    );
    if (!data.latest.length) return { actions: data.attachments.map((f) => ({ tool: 'read', path: f.path })) };
    assert.match(JSON.stringify(data.latest), /收件簿/);
    return {
      actions: [
        {
          tool: 'write',
          path: '收件簿.xlsx',
          cells: [
            ['组别', '数量'],
            ['甲', 37],
          ],
        },
        { tool: 'write', path: '记录.docx', content: '# 收件簿\n甲组有 37 件' },
      ],
      answer: '完成附件整理。',
    };
  }
  if (text.includes('查询样例服务')) {
    if (!data.latest.length)
      return { actions: [{ tool: 'mcp', serverId: 'test', name: 'lookup', arguments: { city: '杭州' } }] };
    assert.match(JSON.stringify(data.latest), /样例查到 18 项/);
    return { answer: '样例查到 18 项' };
  }
  throw Error('unexpected fixture request');
}
function collaboration(data) {
  if (data.assignment === '数据整理')
    return {
      actions: [{ tool: 'write', path: '清单.md', content: '# 观测记录\n河岸缺少 b.jpg' }],
      answer: '候选稿已生成。',
    };
  if (data.assignment === '独立复核') return { answer: '核对清单后，河岸缺图。' };
  if (!data.latest.length)
    return {
      actions: [
        {
          tool: 'delegate',
          tasks: [
            { name: '数据整理', role: 'planning', goal: '协作演练，生成清单', calls: 1, outputs: ['清单.md'] },
            { name: '独立复核', role: 'review', goal: '协作演练，独立复核', calls: 1 },
          ],
        },
      ],
    };
  assert.match(JSON.stringify(data.latest), /候选稿已生成/);
  if (data.latest.length === 1) return { actions: [{ tool: 'candidate', workerId: 1, path: '清单.md' }] };
  assert.match(JSON.stringify(data.latest), /河岸缺少 b.jpg/);
  return { actions: [{ tool: 'adopt', workerId: 1 }], answer: '已采用数据整理的清单。' };
}
const server = createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const buffer of req) parts.push(buffer);
    const data = JSON.parse(Buffer.concat(parts).toString());
    if (req.url === '/mcp') {
      mcpEvents.push(data.method);
      const result =
        data.method === 'initialize'
          ? { serverInfo: { name: 'local' } }
          : data.method === 'tools/list'
            ? { tools: [{ name: 'lookup', description: '查找模拟记录', inputSchema: { type: 'object' } }] }
            : { content: [{ type: 'text', text: '样例查到 18 项' }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: data.id, result }));
      return;
    }
    if (developmentRequests !== undefined) {
      assert.equal(data.model, model);
      developmentRequests++;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Simulated development failure' } }));
      return;
    }
    calls.push(data.model);
    const value = reply(data);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'test',
        model,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: typeof value === 'string' ? value : JSON.stringify(value) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
      }),
    );
  } catch (e) {
    errors.push(e.message);
    res.writeHead(422);
    res.end();
  }
});
const executablePath = process.argv.slice(2).find((arg) => !['--chat', '--core'].includes(arg));
let app, page;
async function shot(name) {
  if (!screen || !page) return;
  await mkdir(screen, { recursive: true });
  await page.screenshot({ path: path.join(screen, name + '.png'), scale: 'css', animations: 'disabled' });
}
const btn = (name) => page.getByRole('button', { name, exact: true });
async function resize(width, height) {
  const window = await app.browserWindow(page);
  try {
    await window.evaluate(
      (win, size) => {
        if (win.isMaximized()) win.unmaximize();
        win.setSize(...size);
        win.show();
      },
      [width, height],
    );
  } finally {
    await window.dispose();
  }
  await page.waitForFunction((w) => Math.abs(innerWidth - w) < 5, width);
}
async function launch() {
  const env = {
    ...process.env,
    TASKFLOW_NODE: process.execPath,
    TASKFLOW_DESKTOP_HOME: profile,
    LLM_MODEL: model,
    LLM_API_KEY: 'mock-unified-token',
    LLM_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1',
  };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'OPENAI_BASE_URL',
  ])
    delete env[key];
  app = await _electron.launch({
    args: executablePath ? [] : ['desktop/main.mjs'],
    executablePath,
    env,
    timeout: 40000,
  });
  page = await app.firstWindow({ timeout: 35000 });
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(15000);
  await app.evaluate(
    ({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.folder] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.output });
    },
    { folder, output },
  );
}
async function close() {
  if (!app) return;
  await app.evaluate(({ app: main }) => main.quit()).catch(() => {});
  await app.close().catch(() => {});
  app = null;
}
async function send(text) {
  await page.getByLabel('输入需求或指令').fill(text);
  await btn('本轮设置').click();
  await page.getByRole('button', { name: /本次单独确认/ }).click();
  const grant = page.getByRole('dialog', { name: '确认本轮任务' });
  await grant.locator('.agentTargets').getByText(model, { exact: false }).first().waitFor();
  assert.ok(await grant.locator('.agentTargets').isVisible());
  return grant;
}
async function waitDone(status) {
  await page.locator('.agentTurn').last().waitFor();
  await page.waitForFunction(
    (s) => document.querySelector('article.agentTurn:last-of-type')?.dataset.status === s,
    status,
    { timeout: 22000 },
  );
}

async function checkUploads() {
  await resize(1280, 860);
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['组别\t数量\n甲\t37'], 'extra.tsv'));
    dataTransfer.items.add(new File(['请输出收件簿'], 'note.txt'));
    document
      .querySelector('main')
      .dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  });
  await page.getByTitle('移除 extra.tsv').waitFor();
  const grant = await send('提交整理，交付收件簿表格和文档');
  await grant.getByText('note.txt', { exact: true }).waitFor();
  await btn('授权并执行').click();
  await page.locator('.agentTurn').nth(2).waitFor();
  await waitDone('completed');
  await app.evaluate(
    ({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ filePath: target, canceled: false });
    },
    path.join(temp, 'sample.xlsx'),
  );
  await btn('导出 收件簿.xlsx').click();
  await page.locator('.agentTurn').nth(2).locator('.agentSaved').waitFor();
  assert.deepEqual(parseWorkbook(await readFile(path.join(temp, 'sample.xlsx')))[0].rows, [
    ['组别', '数量'],
    ['甲', '37'],
  ]);
  await page.locator('.agentFilename').filter({ hasText: '记录.docx' }).click();
  await page.locator('dialog').getByText('甲组有 37 件', { exact: false }).waitFor();
  await shot('07-document');
  await page.keyboard.press('Escape');
  await btn('会话记录与用量').click();
  await page
    .getByRole('dialog', { name: '会话记录与用量' })
    .getByText('托管请求 6 次', { exact: false })
    .waitFor();
  await shot('08-usage');
  await page.keyboard.press('Escape');
}

async function checkExternal() {
  const saved = await page.evaluate(async (port) => {
    const read = async (path, options) => {
      const res = await fetch('/api/mcp-servers' + path, options);
      if (!res.ok) throw Error(await res.text());
      return res.json();
    };
    const { revision } = await read('');
    const send = (path, method, body) =>
      read(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await send('', 'PUT', {
      revision,
      servers: [
        {
          id: 'test',
          name: '本机模拟查询',
          transport: 'http',
          url: 'http://127.0.0.1:' + port + '/mcp',
          enabled: true,
        },
      ],
    });
    return send('/test', 'POST', { serverId: 'test' });
  }, server.address().port);
  assert.ok(saved.ok, JSON.stringify(saved));
  const grant = await send('查询样例服务，查杭州');
  await grant.getByLabel('使用 MCP 工具', { exact: false }).check();
  await grant.getByText('本机模拟查询', { exact: false }).waitFor();
  await btn('授权并执行').click();
  await page.getByRole('group', { name: '确认外部操作' }).getByText('杭州', { exact: false }).waitFor();
  assert.ok(!mcpEvents.includes('tools/call'));
  await shot('09-confirm');
  await btn('仅允许这一次').click();
  await waitDone('completed');
  assert.equal(mcpEvents.filter((k) => k === 'tools/call').length, 1);
  await page.getByText('样例查到 18 项', { exact: true }).last().waitFor();
}
async function checkCollaboration() {
  const grant = await send('协作演练，安排两个人配合交付清单');
  await grant.getByLabel('本次授权次数').fill('5');
  await btn('授权并执行').click();
  await page.locator('.agentTurn').nth(4).waitFor();
  await waitDone('completed');
  const workers = page.locator('.agentWorkers details');
  assert.equal(await workers.count(), 2);
  await workers.first().locator('summary').click();
  await workers.last().locator('summary').click();
  const candidate = workers.first().getByRole('button', { name: /清单.md.*已纳入/ });
  await candidate.scrollIntoViewIfNeeded();
  await shot('10-team');
  await candidate.click();
  await page.locator('dialog').getByText('河岸缺少 b.jpg', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  await btn('导出 清单.md').waitFor();
  assert.equal(calls.length, 13);
}
async function readSource() {
  return page.evaluate(async () => {
    const { projects } = await (await fetch('/api/projects')).json();
    if (projects.length !== 1) throw Error('Unexpected project count');
    const { project } = await (
      await fetch('/api/projects/' + encodeURIComponent(projects[0].id) + '?compact=1')
    ).json();
    return { source: project.source, version: project.sourceVersion?.revision ?? project.currentSourceRevision };
  });
}
async function checkProposal() {
  const before = await readSource();
  assert.ok(before.source && before.version);
  const locked = await page.evaluate(async () => {
    const { projects } = await (await fetch('/api/projects')).json();
    const path = '/api/projects/' + encodeURIComponent(projects[0].id);
    const result = await fetch(path + '/workflow-versions/lock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: '协作验收' }),
    });
    if (!result.ok) throw Error('Workflow version did not lock');
    return (await result.json()).version;
  });
  await send('开始一个软件项目，做个多人版本');
  await btn('授权并执行').click();
  await page.locator('.agentTurn').nth(5).waitFor();
  await waitDone('approval');
  await btn('核对开发方案').click();
  const dialog = page.getByRole('dialog', { name: '开始开发' });
  await dialog.waitFor();
  const request = dialog.getByLabel('开发方案');
  assert.match(await request.inputValue(), /多人录入/);
  const workflow = dialog.getByLabel('开发工作流');
  await workflow.selectOption('fast');
  assert.equal(await dialog.getByText('需求会议结束后等我确认').count(), 0);
  await workflow.selectOption('standard');
  await dialog.getByText('需求基线生成后等我确认').waitFor();
  const adaptive = dialog.getByLabel('让主 Agent 按任务规模安排开发');
  assert.equal(await adaptive.isChecked(), true);
  await adaptive.scrollIntoViewIfNeeded();
  assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await shot('11a-adaptive');
  await adaptive.uncheck();
  await dialog.getByText('需求会议结束后等我确认').waitFor();
  await adaptive.check();
  await workflow.selectOption(locked.id);
  assert.equal(await adaptive.count(), 0);
  await dialog.getByText('已锁定 ' + locked.versionTag, { exact: false }).waitFor();
  await shot('11-locked-workflow');
  assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
  await request.fill('本次取消，不应该覆盖原始需求');
  await dialog.getByRole('button', { name: '取消', exact: true }).last().click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await readSource(), before);
  assert.equal(calls.length, 14);
  await checkDevelopmentReturn(locked, before);
}

async function checkDevelopmentReturn(locked, before) {
  // A failed formal run must remain linked after relaunch, without charging
  // for a second development run or unlocking the follow-up work.
  await btn('核对开发方案').click();
  const dialog = page.getByRole('dialog', { name: '开始开发' });
  await dialog.getByLabel('开发工作流').selectOption(locked.id);
  await dialog.getByLabel('开发方案').fill('新增观测点登记和查询，原始 CSV 不得改写。');
  developmentRequests = 0;
  await dialog.getByRole('button', { name: '授权并开始开发', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const card = () => page.locator('.agentTurn[data-status="handed"] .development');
  await card().locator('[data-stage="failed"]').first().waitFor({ timeout: 30000 });
  assert.ok(developmentRequests > 0);
  assert.match(await card().innerText(), new RegExp(locked.versionTag));
  const current = await readSource();
  assert.notEqual(current.version, before.version);
  assert.match(JSON.stringify(current.source), /新增观测点登记/u);
  const count = developmentRequests;
  await close();
  await launch();
  await card().getByRole('button', { name: '更新记录' }).click();
  await card().locator('[data-stage="failed"]').first().waitFor();
  await card().getByText('节点与验收记录', { exact: true }).click();
  await shot('12-development-return');
  assert.equal(await btn('确认用量并继续后续工作').count(), 0);
  assert.equal(developmentRequests, count);
}
async function checkTeamSettings(grant) {
  const prefs = () => page.evaluate(async () => (await window.taskflow.call('prefs', {})).value);
  const before = (await prefs()).modelSelection;
  async function open() {
    await grant.getByRole('button', { name: '执行模式' }).click();
    await page.getByRole('menuitem', { name: /配置协作模型/ }).click();
    const dlg = page.getByRole('dialog', { name: '配置协作模型' });
    await dlg.waitFor();
    return dlg;
  }
  const first = await open();
  assert.equal(await first.locator('.stepRows .stepRow').count(), 4);
  await first.getByLabel('主 Agent执行方').selectOption('managed/env');
  await page.keyboard.press('Escape');
  await first.waitFor({ state: 'hidden' });
  assert.ok(await grant.isVisible());
  const next = await open();
  await next.getByLabel('复核执行方').selectOption('managed/env');
  await next.getByText(model, { exact: true }).first().waitFor();
  await shot('02b-team-settings');
  await next.getByRole('button', { name: '应用配置' }).click();
  await next.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.agentGrant .primary')?.disabled);
  const after = await prefs();
  assert.equal(after.assistantSelection.overrides.review.targetId, 'env');
  assert.deepEqual(after.modelSelection, before);
  assert.equal(calls.length, 0);
}
async function run() {
  await launch();
  await page.getByText('今天想完成什么？').waitFor();
  assert.equal(await page.getByLabel('对话模式').inputValue(), 'auto');
  await resize(1440, 920);
  await shot('01-start');
  await btn('打开目录').click();
  await page.getByText('记录.csv', { exact: true }).first().waitFor();
  const grant = await send(goal);
  await grant.getByText('指定验收条件', { exact: false }).click();
  await grant.getByLabel('必须交付的文件').fill('结果.csv');
  await grant.getByLabel('总行数').fill('2');
  await grant.getByLabel('合计列名').fill('数量');
  await grant.getByLabel('预期合计').fill('23');
  await resize(880, 660);
  await page.waitForFunction(() => !document.querySelector('.agentGrant .primary')?.disabled);
  await shot('02-grant-small');
  const cap = grant.getByLabel('本次授权次数');
  await grant.locator('.agentOptions').evaluate((el) => (el.scrollTop = el.scrollHeight));
  assert.ok(await cap.evaluate((el) => el.closest('footer') && el.getBoundingClientRect().bottom < innerHeight));
  await cap.fill('0');
  await grant
    .getByRole('alert')
    .filter({ hasText: /请输入 1 到 100/ })
    .waitFor();
  assert.ok(await btn('授权并执行').isDisabled());
  await cap.fill('6');
  await page.waitForFunction(() => !document.querySelector('.agentGrant .primary')?.disabled);
  await shot('02a-scroll');
  await checkTeamSettings(grant);
  assert.ok(
    await grant.evaluate(
      (el) => el.contains(document.activeElement) && el.getBoundingClientRect().bottom <= innerHeight,
    ),
  );
  await page.keyboard.press('Escape');
  await grant.waitFor({ state: 'hidden' });
  assert.equal(calls.length, 0);
  assert.equal(await page.getByLabel('输入需求或指令').inputValue(), goal);
  await resize(1440, 920);
  await send(goal);
  await grant.getByText('指定验收条件', { exact: false }).click();
  await grant.getByLabel('必须交付的文件').fill('结果.csv');
  await grant.getByLabel('总行数').fill('2');
  await grant.getByLabel('合计列名').fill('数量');
  await grant.getByLabel('预期合计').fill('23');
  await page.waitForFunction(() => !document.querySelector('.agentGrant .primary')?.disabled);
  await shot('03-grant');
  await btn('授权并执行').click();
  await waitDone('completed');
  await btn('导出 结果.csv').click();
  await page.locator('.agentSaved').waitFor();
  assert.equal(await readFile(output, 'utf8'), '样点,数量,图像\n河岸,23,b.jpg');
  assert.equal(calls.length, 2);
  await page.locator('.agentTrace>summary').click();
  await shot('04-result');
  await close();
  await launch();
  await btn('导出 结果.csv').waitFor();
  const savedRole = await page.evaluate(
    async () => (await window.taskflow.call('prefs', {})).value.assistantSelection.overrides.review.targetId,
  );
  assert.equal(savedRole, 'env');
  const webGrant = await send(next);
  await webGrant.getByText('指定验收条件', { exact: false }).click();
  await webGrant.getByLabel('必须交付的文件').fill('index.html');
  await webGrant.getByLabel('点击的文字').fill('展开');
  await webGrant.getByLabel('点击后新出现的文字').fill('23 条记录');
  await btn('授权并执行').click();
  await page.locator('.agentTurn').nth(1).waitFor();
  await waitDone('completed');
  await shot('05-web');
  const window = app.waitForEvent('window');
  await btn('打开查询页面').click();
  const popup = await window;
  await popup.getByText('展开').click();
  await popup.getByText('23 条记录').waitFor();
  assert.equal(await popup.evaluate(() => typeof globalThis.taskflow), 'undefined');
  const closed = popup.waitForEvent('close');
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((item) => item.webContents.getURL().includes('taskflow-preview.invalid'))
      ?.close(),
  );
  await closed;
  await resize(880, 660);
  await btn('390px 截图').click();
  await page.locator('.agentDetail img').waitFor();
  await page.waitForFunction(() => document.querySelector('.agentDetail img')?.naturalWidth === 390);
  await page.keyboard.press('Escape');
  await btn('切换到深色主题').click();
  await btn('切换到浅色主题').waitFor();
  await shot('06-small');
  await btn('切换到浅色主题').click();
  assert.equal(calls.length, 4);
  await checkUploads();
  await checkExternal();
  await checkCollaboration();
  await checkProposal();
  assert.equal(await readFile(path.join(folder, '记录.csv'), 'utf8'), original);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      test: 'desktop assistant',
      simulation: calls.length,
      developmentRequests,
      verifiedExport: digest(await readFile(output)),
      errors,
    }),
  );
}
try {
  await mkdir(folder);
  await writeFile(path.join(folder, '记录.csv'), original);
  await writeFile(path.join(folder, 'a.jpg'), 'fixture picture');
  await writeFile(path.join(folder, '.env'), 'no-secret-data');
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  if (chatOnly || coreOnly) {
    const check = coreOnly ? checkCore : checkChat;
    await check({
      send,
      launch: async () => {
        await launch();
        return page;
      },
      close,
      btn,
      shot,
      calls,
      resize,
      waitDone,
    });
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ test: coreOnly ? 'desktop agent core' : 'desktop quick chat', simulation: calls.length, errors }));
  } else await run();
} catch (error) {
  await shot('error').catch(() => {});
  console.error('Fixture calls:', calls, 'Errors:', errors);
  console.error(
    (
      await page
        ?.locator('body')
        .innerText()
        .catch(() => '')
    )?.slice(-1300),
  );
  throw error;
} finally {
  await close();
  server.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
