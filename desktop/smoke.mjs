import assert from 'node:assert/strict';
import { _electron } from 'playwright-core';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';
import { buildMockMeetingReply } from '../tests/helpers/meeting-fixtures.mjs';

const home = await mkdtemp(path.join(tmpdir(), 'taskflow-desktop-test-'));
const repo = path.join(home, 'fixture');
await mkdir(repo);
function git(...args) {
  execFileSync('git', args, { cwd: repo, windowsHide: true });
}
git('init', '-q');
await writeFile(path.join(repo, 'main.js'), '// before\n');
git('add', 'main.js');
git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
await writeFile(path.join(repo, 'main.js'), '// after\n');
let calls = 0,
  refused = 0;
let acceptMeeting = false,
  meetingCalls = 0;
const meetingContent = JSON.stringify(
  Object.assign(
    {},
    ...['meeting_seat_demo', 'meeting_critique_demo', 'meeting_moderator_converge', 'meeting_vote_demo'].map(
      (purpose) =>
        buildMockMeetingReply(purpose, {
          projectTitle: '校园活动报名系统',
          summary: '允许学生报名和取消，管理员可以设置名额。',
          items: [
            { id: 'PRD-001', title: '校园活动报名系统', requirement: '允许学生报名和取消，管理员可以设置名额。' },
          ],
        }),
    ),
  ),
);
const llm = http.createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  if (!JSON.parse(body).stream) {
    if (acceptMeeting) {
      meetingCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: meetingContent }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 15, completion_tokens: 20 },
        }),
      );
      return;
    }
    refused++;
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'offline developer fixture' } }));
    return;
  }
  calls++;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const part = (text) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n';
  res.write(part('本地测试主管'));
  setTimeout(() => res.end(part('回复完成') + 'data: [DONE]\n\n'), 160);
});
await new Promise((resolve) => llm.listen(0, '127.0.0.1', resolve));
const env = {
  ...process.env,
  TASKFLOW_DESKTOP_HOME: path.join(home, 'profile'),
  TASKFLOW_NODE: process.execPath,
  LLM_API_KEY: 'local-fixture-secret',
  LLM_MODEL: 'fixture',
  LLM_BASE_URL: 'http://127.0.0.1:' + llm.address().port + '/v1',
};
delete env.ELECTRON_RUN_AS_NODE;
const exe = process.argv[2];
const png = async (page, file) => {
  if (process.env.TF_SCREENSHOTS)
    await page.screenshot({ path: path.join(process.env.TF_SCREENSHOTS, file + '.png'), scale: 'css' });
};
const errors = [];
async function launch() {
  const app = await _electron.launch({
    executablePath: exe || undefined,
    args: exe ? [] : ['desktop/main.mjs'],
    env,
    timeout: 16000,
  });
  app.process().stderr.on('data', (b) => {
    if (/Error|error|\[server\]/.test(b.toString())) console.error(b.toString().slice(0, 500));
  });
  const page = await app.firstWindow({ timeout: 14000 });
  page.setDefaultTimeout(6500);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('renderer', msg.text());
  });
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}
async function close(app) {
  await app.evaluate(({ app: main }) => main.quit()).catch(() => {});
  await app.close().catch(() => {});
}
let app, page;
try {
  ({ app, page } = await launch());
  console.log('desktop', page.url());
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const draft = page.getByLabel('输入需求或指令');
  await draft.waitFor();
  await page.getByText('想做个什么项目？').waitFor();
  await png(page, 'welcome');
  assert.equal((await fetch(new URL('/api/projects', page.url()))).status, 403);
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, repo);
  await btn('打开目录').click();
  await page.getByText('main.js', { exact: true }).click();
  await page.getByText('// after', { exact: false }).waitFor();
  await btn('差异').click();
  await page.locator('.source .add').filter({ hasText: 'after' }).waitFor();
  await btn('终端').click();
  await page.getByLabel('终端命令').fill('git status');
  await page.getByLabel('终端命令').press('Enter');
  await page.locator('.term pre').filter({ hasText: 'main.js' }).waitFor();
  await draft.fill('校园活动报名系统。允许学生报名和取消，管理员可以设置名额。');
  await btn('发送').click();
  await btn('开始开发').click();
  await page.getByRole('dialog').getByText('基于这个 Git 仓库', { exact: false }).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).last().click();
  assert.equal(calls, 0);
  await draft.fill('名额用完后可以加入候补队列。');
  await draft.press('Enter');
  await page.getByText('需求已更新', { exact: false }).waitFor();
  await btn('流程').click();
  await page.getByLabel('对话模式').selectOption('ask');
  await draft.fill('如何测试候补？');
  await btn('发送').click();
  assert.equal(calls, 0);
  await btn('授权并咨询主管').click();
  await page.getByText('本地测试主管回复完成', { exact: false }).waitFor();
  assert.equal(calls, 1);
  await png(page, 'session');
  await btn('文件').click();
  await page.getByText('main.js', { exact: true }).click();
  await page.getByText('// after', { exact: false }).waitFor();
  await png(page, 'files');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 680));
  await btn('流程').click();
  await png(page, 'narrow');
  const next = app.waitForEvent('window', { timeout: 8000 });
  await page.getByTitle('打开完整工作台').click();
  const studio = await next;
  await studio.waitForLoadState('domcontentloaded');
  await studio.waitForFunction(() => document.body.innerText.includes('校园活动'));
  assert.equal(await studio.evaluate(() => typeof window.taskflow), 'undefined');
  await studio.close();
  await page.getByTitle('切换侧栏 (Ctrl+B)').click();
  await btn('模型设置').waitFor();
  const settingsWindow = app.waitForEvent('window', { timeout: 8000 });
  await btn('模型设置').click();
  const settings = await settingsWindow;
  await settings.waitForLoadState('domcontentloaded');
  await settings.waitForFunction(() => document.body.innerText.includes('API'));
  assert.equal(await settings.evaluate(() => typeof window.taskflow), 'undefined');
  await settings.getByRole('link', { name: 'Agent 角色', exact: true }).click();
  await settings.locator('#agent-role-spec').waitFor();
  const codex = await settings.evaluate(async () => (await (await fetch('/api/agent-settings')).json()).codex);
  if (codex) {
    console.log('Local Codex option detected by the controller, available:', codex.configured);
    const option = settings.locator('#agent-role-spec option[value="codex-local"]');
    assert.equal(await option.count(), 1);
    assert.equal(await option.evaluate((o) => o.disabled), !codex.configured);
    if (codex.configured) {
      await settings.locator('#agent-role-spec').selectOption('codex-local');
      assert.equal(await settings.locator('#agent-role-spec').inputValue(), 'codex-local');
      await settings.locator('#save-agent-settings').click();
      await settings.locator('#agent-settings-save-state').filter({ hasText: '已应用配置版本 1' }).waitFor();
      await png(settings, 'roles');
      await settings.locator('#agent-role-spec').selectOption('env');
      await settings.locator('#save-agent-settings').click();
      await settings.locator('#agent-settings-save-state').filter({ hasText: '已应用配置版本 2' }).waitFor();
      assert.equal(await settings.locator('#agent-role-spec').inputValue(), 'env');
    }
  }
  await settings.close();
  await page.waitForTimeout(300);
  await close(app);
  ({ app, page } = await launch());
  await page.getByText('本地测试主管回复完成', { exact: false }).waitFor();
  await page.getByText('名额用完后', { exact: false }).first().waitFor();
  await page.getByText('fixture', { exact: true }).first().waitFor();
  console.log(
    'Restart, repository, diff, terminal, private origin, stream, consent, workbench OK. Local fixture calls:',
    calls,
  );
  await page.getByTitle('解除目录关联').click();
  await btn('打开目录').waitFor();
  await btn('开始开发').click();
  await btn('授权并开始开发').click();
  await page.locator('.activity').waitFor({ timeout: 12000 });
  await btn('返工').waitFor({ timeout: 17000 });
  assert.ok(refused > 0);
  const firstRun = refused;
  await page.getByLabel('输入需求或指令').fill('请补充候补满员的边界测试。');
  await btn('发送').click();
  assert.equal(await page.getByLabel('补充意见').inputValue(), '请补充候补满员的边界测试。');
  await page.getByLabel('影响范围').filter({ hasText: '需求会议' }).waitFor();
  assert.match(await page.getByLabel('影响范围').innerText(), /复验/);
  await png(page, 'retry');
  acceptMeeting = true;
  await btn('授权并提交返工').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByText('待确认第 1 轮需求').waitFor({ timeout: 14000 });
  assert.ok(meetingCalls > 0);
  const firstRound = meetingCalls;
  await btn('批准继续').scrollIntoViewIfNeeded();
  await png(page, 'gate');
  await page.getByLabel('输入需求或指令').fill('修订报名名额的边界条件。');
  await btn('发送').click();
  await btn('授权并退回修订').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByText('待确认第 2 轮需求').waitFor({ timeout: 14000 });
  assert.ok(meetingCalls > firstRound);
  acceptMeeting = false;
  await btn('批准继续').click();
  await page.getByLabel('补充意见').fill('已核对模拟需求，继续到设计节点。');
  await btn('授权并批准当前版本').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await btn('返工').waitFor({ timeout: 17000 });
  console.log('Meeting reopened, revised and approved. Local meeting replies:', meetingCalls);
  assert.ok(refused > firstRun);
  console.log('Offline workflow failure and feedback retry OK. Rejected local requests:', refused);
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(errors);
  if (page && !page.isClosed()) {
    await png(page, 'error');
    console.error((await page.locator('body').innerText()).slice(0, 800));
  }
  throw error;
} finally {
  if (app) await close(app);
  llm.close();
  if (path.dirname(home) === path.resolve(tmpdir()))
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
