import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron } from 'playwright-core';
import { digest, inventory } from '../lib/agentic/workspace/library.mjs';
import { zipEntries } from '../lib/agentic/workspace/office.mjs';

// Always generate the input locally. Never use an actual project as the
// fixture for an automatic click on the model consent button.
const root = await mkdtemp(path.join(tmpdir(), 'taskflow-roles-'));
const folder = path.join(root, '工坊记录');
const output = path.join(root, 'export.zip');
const model = 'fixture-' + randomUUID().slice(0, 12);
const token = randomUUID();
const privateValue = 'private-' + randomUUID();
const focus = '按工坊核对模拟数据';
const title = '模拟活动报告';
const calls = [];
const errors = [];
let confirmed = false,
  chosen = false;

function respond({ messages, model: requested }) {
  assert.equal(requested, model);
  assert.equal(confirmed, true);
  const [system, user] = messages;
  const facts = JSON.parse(user.content);
  const instructions = system.content;
  if (instructions.includes('"analyses"')) {
    assert.equal(facts.recordCount, 4);
    return ['plan', { format: 'report', focus, analyses: ['numbers', 'timeline'] }];
  }
  assert.equal(facts.plan.focus, focus);
  if (instructions.includes('"items"')) {
    return ['research', { items: facts.examples.slice(0, 2).map(({ id }) => ({ id })), note: '对照两条来源' }];
  }
  if (instructions.includes('"rationale"')) {
    return ['design', { theme: 'jade', lead: '模拟资料，点类别查看来源。', rationale: '分类对比' }];
  }
  if (instructions.includes('"order"')) {
    assert.equal(facts.research.items.length, 2);
    assert.equal(facts.design.theme, 'jade');
    return [
      'editor',
      { title, theme: facts.design.theme, intro: facts.design.lead, order: facts.research.items.map((r) => r.id) },
    ];
  }
  assert.ok(instructions.includes('"approved"'));
  assert.ok(chosen);
  assert.equal(facts.editor.title, title);
  assert.ok(facts.interactions.includes('分组合计与明细'));
  return ['review', { approved: true, reason: '模拟评阅收到了分组核验结果。' }];
}

const fixture = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const raw = Buffer.concat(parts).toString();
    assert.ok(!raw.includes(privateValue));
    const [id, answer] = respond(JSON.parse(raw));
    assert.ok(!calls.includes(id));
    calls.push(id);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'simulation-' + id,
        object: 'chat.completion',
        model,
        choices: [
          { index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  } catch (error) {
    errors.push(error.message);
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '本机测试接口收到意外请求' } }));
  }
});

async function openDesktop(exe) {
  const env = {
    ...process.env,
    TASKFLOW_DESKTOP_HOME: path.join(root, 'prefs'),
    TASKFLOW_NODE: process.execPath,
    LLM_BASE_URL: 'http://127.0.0.1:' + fixture.address().port + '/v1',
    LLM_MODEL: model,
    LLM_API_KEY: token,
  };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
  ])
    delete env[key];
  return _electron.launch({
    executablePath: exe || undefined,
    args: exe ? [] : ['desktop/main.mjs'],
    env,
    timeout: 25000,
  });
}

async function checkConsent(page, app) {
  const modal = page.getByRole('dialog', { name: '核对模型用量' });
  await modal.waitFor();
  for (const [width, height] of [
    [1440, 920],
    [880, 660],
  ]) {
    await app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size),
      [width, height],
    );
    await page.waitForFunction((w) => Math.abs(window.innerWidth - w) < 5, width);
    const box = await modal.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: window.innerHeight - rect.bottom,
        containsFocus: el.contains(document.activeElement),
        scrollTop: el.scrollTop,
      };
    });
    assert.ok(box.top >= 0 && box.bottom >= 0, '核对框超出窗口 ' + JSON.stringify(box));
    assert.equal(box.scrollTop, 0);
    assert.ok(box.containsFocus, '键盘焦点必须在确认框内');
    if (process.env.TF_SCREENSHOTS) {
      await mkdir(process.env.TF_SCREENSHOTS, { recursive: true });
      await page.screenshot({
        path: path.join(process.env.TF_SCREENSHOTS, 'confirm-' + width + '.png'),
        scale: 'css',
      });
    }
  }
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert.equal(calls.length, 0);
}

async function exercise(app) {
  const page = await app.firstWindow({ timeout: 24000 });
  page.setDefaultTimeout(24000);
  page.on('pageerror', (err) => errors.push(err.message));
  await app.evaluate(
    ({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.folder] });
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.output });
    },
    { folder, output },
  );
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  await click('资料创作');
  await click('选择资料文件夹');
  await page.getByLabel('创作要求').fill('制作模拟工坊的数据报告，按类别和年份比较参加人数。');
  await page.locator('.mf-criteria summary').click();
  await page.getByLabel('对账列名').fill('人数');
  await page.getByLabel('预期合计').fill('34');
  await page.getByLabel('可按年浏览', { exact: false }).check();
  await page.getByLabel('可按类别比较', { exact: false }).check();
  await page.locator('.mf-criteria summary').click();
  await click('分配模型');
  await click('全选角色');
  await page.locator('.mf-core').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await click('核对用量');
  await checkConsent(page, app);
  await click('核对用量');
  await page.getByRole('dialog', { name: '核对模型用量' }).waitFor();
  const rows = await page.locator('.mf-confirm-row').allTextContents();
  assert.equal(rows.length, 5);
  assert.ok(
    rows.every((text) => text.includes(model)),
    '仅允许本轮模拟接口。',
  );
  assert.equal(calls.length, 0);
  confirmed = true;
  await click('确认并启动 5 个角色');
  await page.getByRole('button', { name: '选用 A', exact: true }).waitFor();
  assert.deepEqual(calls.slice(1, 3).sort(), ['design', 'research']);
  assert.equal(calls[0], 'plan');
  assert.equal(calls[3], 'editor');
  assert.equal(calls.length, 4);
  chosen = true;
  await click('选用 A');
  await page.getByRole('button', { name: '打开作品', exact: true }).waitFor();
  await page
    .getByRole('button', { name: /^导出 ZIP/ })
    .first()
    .click();
  await page.getByText('已导出并复核', { exact: false }).waitFor();
}

async function verify(source) {
  const bytes = await readFile(output);
  const files = zipEntries(bytes, () => true, 12 * 1024 * 1024);
  const proof = JSON.parse(files.get('核验.json'));
  const records = JSON.parse(files.get('data/records.json'));
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1), 'review');
  assert.equal(proof.calls.length, 5);
  assert.ok(
    proof.calls.every((c) => c.model === model && !c.unknown && c.attempts === 1 && c.status === 'completed'),
  );
  assert.equal(proof.source, source);
  assert.equal(proof.criteria.total.value, 34);
  assert.equal(proof.chosen, 'A');
  assert.equal(records.title, title);
  assert.equal(records.records.length, 4);
  assert.deepEqual(
    Object.fromEntries(records.charts.find((c) => c.metric === '人数').items.map((i) => [i.name, i.sum])),
    { 编织: 15, 木工: 19 },
  );
  for (const content of files.values()) {
    assert.ok(!content.includes(privateValue));
    assert.ok(!content.includes(token));
  }
  assert.equal((await inventory(folder)).digest, source);
  assert.deepEqual(errors, []);
  console.log(
    'MATERIALS_API_SMOKE_PASS',
    JSON.stringify({
      runId: proof.runId,
      zip: digest(bytes),
      source,
      localFixture: calls,
      realModelRequests: 0,
    }),
    root,
  );
}

await mkdir(folder);
await writeFile(
  path.join(folder, '模拟.tsv'),
  [
    '名称\t类别\t日期\t人数\t内部电话',
    '第一期\t编织\t2024-01-02\t8\t' + privateValue,
    '第二期\t木工\t2024-04-05\t10\t' + privateValue,
    '第三期\t编织\t2025-05-01\t7\t' + privateValue,
    '第四期\t木工\t2025-07-01\t9\t' + privateValue,
  ].join('\n'),
);
const source = (await inventory(folder)).digest;
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
let app;
try {
  app = await openDesktop(process.argv[2]);
  await exercise(app);
  await verify(source);
} finally {
  if (app) {
    await app.evaluate(({ app: main }) => main.quit()).catch(() => {});
    await app.close().catch(() => {});
  }
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
  if (errors.length) console.error(errors);
}
