import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createApp } from '../server.mjs';

const requirement = '做一个公开的小组公告网页，访客打开首页可以看到一条固定公告，GET /api/notice 返回同样的公告文字。其他方法返回 405。';
const question = '公告要显示哪一句话？';
const announcement = '明天下午开会';
const requirementIds = ['R-001'];
const spec = {
  title: '小组公告', summary: requirement, goals: ['让成员查看公告'], roles: ['访客'], constraints: [], assumptions: [], questions: [],
  acceptanceScenarios: ['打开首页看到公告，查询接口返回同样的文字'],
  stack: { frontend: 'HTML/CSS/JavaScript', backend: 'Node.js', storage: 'SQLite' },
  requirements: [{ id: requirementIds[0], title: '查看公告', description: '在首页和查询接口显示固定公告。', sourceQuote: requirement,
    acceptance: [`打开首页并看到「${announcement}」`, 'GET /api/notice 返回同样的文字，其他方法返回 405'] }],
};
const plan = {
  version: 1, title: '公告开发计划', summary: '实现首页和公告接口', entities: [],
  routes: [{ id: 'NOTICE', method: 'GET', path: '/api/notice', roles: [], request: '无正文', response: '返回公告文字', errors: [], requirementIds }],
  views: [{ id: 'HOME', path: '/', title: '小组公告', requirementIds, selectors: [{ testId: 'notice', role: 'heading' }] }],
  tasks: [{ id: 'SHOW', title: '实现公告页面与查询', description: '首页和查询接口展示公告', requirementIds, dependsOn: [],
    writePaths: ['src/app.mjs'], inputs: ['已确认规格'], outputs: ['公告首页和查询接口'], acceptance: ['两处显示同一公告'] }],
};
const definition = {
  version: 1, id: 'notice-checks', name: '公告接口和首页', sessions: [], taskScopes: [],
  steps: [{ id: 'read', type: 'request', dependsOn: [], requirementIds, request: {
    id: 'get_notice', method: 'GET', path: '/api/notice', assertions: [
      { id: 'ok', op: 'status', value: 200 }, { id: 'notice_text', op: 'jsonEquals', path: '$.text', value: announcement },
    ],
  } }],
  browser: { version: 1, sessions: ['visitor'], steps: [
    { id: 'visit', session: 'visitor', op: 'goto', path: '/', requirementIds },
    { id: 'read_notice', session: 'visitor', op: 'text', testId: 'notice', value: announcement, requirementIds },
  ] },
};
const methodGuard = "    if (request.method !== 'GET') return { status: 405, headers: {}, body: '' };";
const partialMethodGuard = "    if (request.method === 'POST') return { status: 405, headers: {}, body: '' };";
const code = `export async function createApp() {
  const title = ${JSON.stringify(announcement)};
  return { handle(request) {
${partialMethodGuard}
    if (request.path === '/favicon.ico') return { status: 204, headers: {}, body: '' };
    if (request.path === '/api/notice') return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: title }) };
    const body = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>小组公告</title><h1 data-testid="notice">' + title + '</h1></html>';
    return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body };
  } };
}`;

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = server => `http://127.0.0.1:${server.address().port}`;
const roles = ['spec', 'engineering', 'verification', 'coding', 'review'];
const stopStates = new Set(['completed', 'failed', 'interrupted']);
const native = process.platform === 'win32' && process.env.TASKFLOW_TEST_REAL_SANDBOX === '1' && !!process.env.EXECUTION_SANDBOX_EXE;

async function until(read, message, ms = 40000) {
  const end = Date.now() + ms;
  do {
    const value = await read();
    if (value) return value;
    await delay(300);
  } while (Date.now() < end);
  assert.fail(message);
}

test('Edge can start fresh automatic delivery after a settled checklist rejection', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-automatic-fresh-browser-'));
  let app, browser, modelCalls = 0, checklistRepairCalls = 0;
  const model = createServer(async (request, response) => {
    modelCalls++;
    const input = JSON.parse(JSON.parse(Buffer.concat(await Array.fromAsync(request))).messages.at(-1).content);
    let output;
    if (input.stage === 'checklist') output = { evidence: '本轮未通过阶段定义审查。', findings: [{
      stageId: 'architecture', definitionField: 'independentReview', location: '架构审查标准',
      impact: '模块责任没有达到要求。', condition: '补齐模块责任的验证方式并重新审查。', blocking: true,
    }], resolutions: [] };
    else if (input.stage === 'checklist_repair') output = { amendments: ++checklistRepairCalls === 1 ? null : [] };
    else if (input.artifact && input.selfTest) output = { evidence: '逐项核对规格。', findings: [], resolutions: [] };
    else if (input.role && Array.isArray(input.requirements)) output = { issues: [], reservations: [], rules: input.requirements.map(row => ({
      requirementId: row.id, rule: row.description, exception: '不满足规则时拒绝。', observable: row.acceptance,
    })) };
    else output = spec;
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }));
  });
  await listen(model);
  t.after(async () => {
    await browser?.close();
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      const root = await realpath(os.tmpdir()), target = await realpath(directory);
      assert.equal(path.dirname(target), root);
      assert.ok(path.basename(target).startsWith('tf-automatic-fresh-browser-'));
      await rm(target, { recursive: true, force: true });
    }
  });
  app = await createApp({ dataDir: directory, teamEnabled: false, stepDelayMs: 0,
    agentEnvironment: { LLM_BASE_URL: endpoint(model) + '/v1', LLM_MODEL: 'automatic-fresh-fixture' },
    plannedExecutionService: { start: () => assert.fail('清单拒绝后不应写入候选'), list: async () => ({ executions: [] }),
      withProjectCheckpoint: async (_id, work) => work(), shutdown: async () => {} },
  });
  const project = await app.store.create({ name: '结算后重新启动', source: { filename: 'notice.md', content: requirement } });
  await listen(app.server);
  const origin = endpoint(app.server), runs = `${origin}/api/projects/${project.id}/runs`;
  const first = await fetch(runs, { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ mode: 'model', specificationReview: 'required', automaticDelivery: { modelUsageConfirmed: true } }) });
  assert.equal(first.status, 201);
  const { run: original } = await first.json();
  await until(async () => {
    const { run } = await (await fetch(`${runs}/${original.id}`)).json();
    if (stopStates.has(run.automaticDelivery.status)) {
      assert.equal(run.canStartAutomaticAfterChecklistFailure, true,
        JSON.stringify({ status: run.status, automatic: run.automaticDelivery, review: run.specReview?.rounds.at(-1)?.status }));
    }
    return run.canStartAutomaticAfterChecklistFailure === true;
  }, '未形成可重新启动的已结算清单拒绝', 18000);

  assert.equal(checklistRepairCalls, 2);
  const blocked = app.store.getRun(project.id, original.id).run;
  const round = blocked.specReview.rounds.at(-1);
  assert.deepEqual(round.checklistRepairAttempts.map(attempt => attempt.status), ['failed', 'no_change']);
  const latestRepair = round.checklistRepairAttempts.at(-1), latestLedger = round.modelRequests.attempts.at(-1);
  for (const [target, field, invalid] of [
    [latestRepair, 'status', 'revised'],
    [latestRepair, 'artifactRevision', 'another-artifact'],
    [latestRepair, 'findingIds', ['another-finding']],
    [latestRepair, 'at', 'another-request'],
    [latestLedger, 'used', null],
    [latestLedger.requests[0], 'usage', null],
  ]) {
    const originalValue = target[field];
    try {
      target[field] = invalid;
      assert.equal(app.orchestrator.canStartAutomaticAfterChecklistFailure(project, blocked), false, field);
    } finally { target[field] = originalValue; }
  }

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`${origin}/?project=${project.id}&run=${original.id}`);
  const start = page.locator('#start-automatic');
  await start.click();
  assert.equal(await page.locator('#start-run').isDisabled(), true);
  assert.equal(await page.locator('#confirm-automatic').isDisabled(), true);
  const oldSource = app.store.getSourceVersion(project.id);
  assert.equal(project.currentSourceRevision, undefined);
  assert.equal(oldSource.generation, 0);
  const callsBeforeChange = modelCalls;
  const change = app.sourceChangeService.request({ projectId: project.id, baseRevision: oldSource.revision,
    source: { ...oldSource.source, content: `${requirement}\n首页标题为小组公告。` }, reason: '核验授权打开后的输入换版', kind: 'other', requestKey: 'automatic-source-binding' });
  await app.sourceChangeService.apply({ projectId: project.id, changeId: change.id, baseRevision: change.baseRevision, generation: change.generation });
  await page.locator('#automatic-consent').check();
  const stale = page.waitForResponse(reply => reply.url() === runs && reply.request().method() === 'POST');
  await page.locator('#confirm-automatic').click();
  const rejected = await stale;
  assert.equal(rejected.status(), 409);
  assert.deepEqual(rejected.request().postDataJSON(), { mode: 'model', specificationReview: 'required', automaticDelivery: { modelUsageConfirmed: true },
    expectedSourceRevision: oldSource.revision, expectedSourceGeneration: oldSource.generation });
  assert.equal(project.runs.length, 1);
  assert.equal(modelCalls, callsBeforeChange);

  await page.goto(`${origin}/?project=${project.id}`);
  await start.click();
  await page.locator('#automatic-consent').check();
  const accepted = page.waitForResponse(reply => reply.url() === runs && reply.request().method() === 'POST');
  await page.locator('#confirm-automatic').click();
  const response = await accepted;
  assert.equal(response.status(), 201);
  const currentSource = app.store.getSourceVersion(project.id);
  assert.deepEqual(response.request().postDataJSON(), { mode: 'model', specificationReview: 'required', automaticDelivery: { modelUsageConfirmed: true },
    expectedSourceRevision: currentSource.revision, expectedSourceGeneration: currentSource.generation });
  const { run: fresh } = await response.json();
  assert.notEqual(fresh.id, original.id);
  assert.deepEqual(fresh.sourceSnapshot, currentSource.source);
  assert.equal(app.store.getPersistedRun(project.id, original.id).run.automaticDelivery.status, 'failed');
});

test('Edge uses the server recovery revision to restart only the failed stage after consent', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-automatic-recovery-browser-'));
  let app, browser, settleRetry;
  const retryResponse = new Promise(resolve => { settleRetry = resolve; });
  const providerRequests = [], postRequests = [], pageErrors = [];
  const model = createServer(async (request, response) => {
    for await (const _part of request) { /* Hold the second request after accepting its input. */ }
    providerRequests.push(request.url);
    if (providerRequests.length === 2) await retryResponse;
    response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'temporary provider failure' } }));
  });
  await listen(model);
  t.after(async () => {
    settleRetry();
    await browser?.close();
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      const target = await realpath(directory);
      assert.equal(path.dirname(target), await realpath(os.tmpdir()));
      assert.ok(path.basename(target).startsWith('tf-automatic-recovery-browser-'));
      await rm(target, { recursive: true, force: true });
    }
  });
  app = await createApp({ dataDir: directory, teamEnabled: false, stepDelayMs: 0,
    agentEnvironment: { LLM_BASE_URL: endpoint(model) + '/v1', LLM_MODEL: 'automatic-recovery-fixture' },
    plannedExecutionService: { start: () => assert.fail('规格失败时不能派发开发'), list: async () => ({ executions: [] }),
      withProjectCheckpoint: async (_id, work) => work(), shutdown: async () => {} },
  });
  const project = await app.store.create({ name: '规格失败续跑', source: { filename: 'notice.md', content: requirement } });
  await listen(app.server);
  const origin = endpoint(app.server), runsUrl = `${origin}/api/projects/${project.id}/runs`;
  const started = await fetch(runsUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ mode: 'model', specificationReview: 'required', automaticDelivery: { modelUsageConfirmed: true } }) });
  assert.equal(started.status, 201);
  const { run: initial } = await started.json(), runUrl = `${runsUrl}/${initial.id}`;
  const statusUrl = `${runUrl}/automatic-delivery`;
  const readStatus = async () => (await fetch(statusUrl)).json();
  const readRun = async () => (await (await fetch(runUrl)).json()).run;
  const failed = await until(async () => {
    const status = await readStatus();
    return status.status === 'failed' && status.recovery?.action === 'planning' ? status : null;
  }, '未形成原规格失败的可恢复检查点');
  assert.equal(failed.recovery.stage, 'spec');
  assert.equal(failed.recovery.requiresModelApproval, true);
  assert.match(failed.recovery.revision, /^[a-f0-9]{64}$/u);
  const original = await readRun();
  const inputStage = original.stages.find(stage => stage.id === 'intake');
  assert.equal(inputStage.status, 'succeeded');
  assert.equal(providerRequests.length, 1);

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on('request', request => { if (request.method() === 'POST') postRequests.push(request.url()); });
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${origin}/?project=${project.id}&run=${initial.id}&view=source`);
  await page.getByText('流程总览', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '规格与计划' }).waitFor();
  await page.getByRole('tab', { name: /任务编排/u }).waitFor();
  const recover = page.locator('#workspace-next-root').filter({ hasText: '从失败点重跑' });
  const dialog = page.locator('#automatic-delivery-dialog'), confirm = dialog.locator('#confirm-automatic');
  await recover.click();
  await dialog.getByText('从规划检查点继续', { exact: true }).waitFor();
  await dialog.getByText(/保留当前需求和已经通过的规划阶段/u).waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), false);
  assert.deepEqual(postRequests, []);
  assert.equal(providerRequests.length, 1);

  await recover.click();
  await dialog.locator('#automatic-consent').check();
  const confirmed = page.waitForResponse(reply => reply.url() === `${statusUrl}/retry-from-failure` && reply.request().method() === 'POST');
  await confirm.click();
  const accepted = await confirmed;
  assert.equal(accepted.status(), 202, await accepted.text());
  assert.deepEqual(accepted.request().postDataJSON(), { revision: failed.recovery.revision, modelUsageConfirmed: true });
  await until(() => providerRequests.length === 2, '已授权但未发送同阶段重试');
  const advancing = await readStatus();
  assert.equal(advancing.status, 'running');
  assert.equal(advancing.stage, 'spec');
  const resumed = await readRun();
  assert.equal(resumed.id, initial.id);
  assert.equal(resumed.sourceRevision, original.sourceRevision);
  assert.deepEqual(resumed.stages.find(stage => stage.id === 'intake'), inputStage);
  assert.equal(resumed.stages.find(stage => stage.id === 'spec').attempt, 2);
  assert.deepEqual(postRequests, [`${statusUrl}/retry-from-failure`]);
  assert.deepEqual(providerRequests, ['/v1/chat/completions', '/v1/chat/completions']);
  assert.deepEqual(pageErrors, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  settleRetry();
  await until(async () => (await readStatus()).status === 'failed', '第二次同阶段请求未安全结束');
});

test('Edge can stop automatic advancement while a specification request is still settling', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-automatic-stop-browser-'));
  let app, browser, releaseSpecification;
  const requests = [], modelErrors = [], pageErrors = [];
  const specificationGate = new Promise(resolve => { releaseSpecification = resolve; });
  const model = createServer(async (request, response) => {
    try {
      for await (const _part of request) { /* Consume the fixture request before holding the reply. */ }
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      requests.push(request.url);
      await specificationGate;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(spec) } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    } catch (error) {
      modelErrors.push(error.message);
      response.writeHead(500).end();
    }
  });
  await listen(model);
  t.after(async () => {
    releaseSpecification();
    await browser?.close();
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      const root = await realpath(os.tmpdir()), target = await realpath(directory);
      assert.equal(path.dirname(target), root);
      assert.ok(path.basename(target).startsWith('tf-automatic-stop-browser-'));
      await rm(target, { recursive: true, force: true });
    }
  });

  const unexpected = () => assert.fail('停止演示不得派发后续验收或开发');
  app = await createApp({ dataDir: directory, teamEnabled: false, stepDelayMs: 0,
    agentEnvironment: { LLM_BASE_URL: endpoint(model) + '/v1', LLM_MODEL: 'automatic-stop-fixture' },
    plannedExecutionService: { start: unexpected, list: async () => ({ executions: [], capabilities: { canStart: false } }),
      withProjectCheckpoint: async (_id, work) => work(), shutdown: async () => {} },
  });
  await listen(app.server);
  const origin = endpoint(app.server);
  const created = await fetch(origin + '/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '自动停止浏览器验证', filename: 'notice.md', content: requirement }) });
  assert.equal(created.status, 201);
  const { project } = await created.json();
  const projectUrl = `${origin}/api/projects/${project.id}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') pageErrors.push(`${message.location().url}: ${message.text()}`); });
  await page.goto(origin);
  await page.locator('#start-automatic').click();
  const quote = await page.locator('#automatic-budget').textContent();
  assert.match(quote, /验收清单生成和修复的模型用量按实际记录/u);
  assert.doesNotMatch(quote, /验收清单[^。]*最多|清单修复 Agent[^。]*最多/u);
  assert.equal(await page.locator('#confirm-automatic').isDisabled(), true);
  await page.locator('#automatic-consent').check();
  await page.locator('#confirm-automatic').click();
  await until(() => requests.length === 1, '未发送规格请求');
  const stop = page.locator('#stop-automatic');
  await stop.waitFor();
  page.once('dialog', async dialog => {
    assert.match(dialog.message(), /后续步骤/u);
    await dialog.accept();
  });
  const stopResponse = page.waitForResponse(response => response.url().endsWith('/automatic-delivery/stop'));
  await stop.click();
  const response = await stopResponse;
  assert.equal(response.status(), 202);
  const requested = await response.json();
  assert.equal(requested.status, 'stop_requested');
  assert.equal(requested.usageByStage.specification.totalModelCalls, null);
  await stop.filter({ hasText: /^等待停止自动推进$/u }).waitFor();
  assert.equal(await stop.isDisabled(), true);
  assert.equal(await page.locator('#automatic-download').isVisible(), false);

  releaseSpecification();
  await page.locator('#workspace-context-title').filter({ hasText: /^已停止自动推进$/u }).waitFor();
  const { project: loadedProject } = await (await fetch(projectUrl)).json();
  const [run] = loadedProject.runs;
  const saved = await (await fetch(`${projectUrl}/runs/${run.id}/automatic-delivery`)).json();
  assert.equal(saved.status, 'stopped');
  assert.equal(Object.hasOwn(saved, 'verificationRepairAllowance'), false);
  assert.equal(saved.stopRequestedAt, requested.stopRequestedAt);
  assert.equal(saved.usageByStage.specification.totalModelCalls, 1);
  assert.equal(saved.usageByStage.specification.usage.outputTokens, 2);
  assert.equal(saved.downloadAvailable, false);
  assert.equal(run.approvals.spec, null);
  assert.deepEqual(requests, ['/v1/chat/completions']);
  assert.deepEqual(modelErrors, []);
  assert.deepEqual(pageErrors, []);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('Edge opens the failed checklist retry consent from the affected record without dispatching a request', { timeout: 45000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-automatic-checklist-browser-'));
  const { browser: _checks, ...httpOnly } = definition;
  let app, browser, verificationCalls = 0;
  const model = createServer(async (request, response) => {
    const payload = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const input = JSON.parse(payload.messages.find(message => message.role === 'user').content);
    let output;
    if (input.artifact && input.selfTest) output = { evidence: '逐项核对本版定义。', findings: [], resolutions: [] };
    else if (input.role && Array.isArray(input.requirements)) output = { issues: [], reservations: [], rules: input.requirements.map(row => ({
      requirementId: row.id, rule: row.description, exception: '不满足规则时拒绝。', observable: row.acceptance,
    })) };
    else if (typeof input.document === 'string') output = spec;
    else if (input.spec && input.binding) output = plan;
    else { verificationCalls++; output = { ...httpOnly, limits: { steps: 40 } }; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 } }));
  });
  await listen(model);
  t.after(async () => {
    await browser?.close();
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      const target = await realpath(directory);
      assert.equal(path.dirname(target), await realpath(os.tmpdir()));
      assert.ok(path.basename(target).startsWith('tf-automatic-checklist-browser-'));
      await rm(target, { recursive: true, force: true });
    }
  });
  app = await createApp({ dataDir: directory, teamEnabled: false, stepDelayMs: 0,
    agentEnvironment: { LLM_BASE_URL: endpoint(model) + '/v1', LLM_MODEL: 'automatic-checklist-fixture' },
    plannedExecutionService: { start: () => assert.fail('清单未通过不能派发编码'), list: async () => ({ executions: [], capabilities: { canStart: false } }),
      withProjectCheckpoint: async (_id, work) => work(), shutdown: async () => {} },
  });
  const project = await app.store.create({ name: '清单失败浏览器验证', source: { filename: 'notice.md', content: requirement } });
  await listen(app.server);
  const origin = endpoint(app.server);
  const created = await fetch(`${origin}/api/projects/${project.id}/runs`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'model', automaticDelivery: { modelUsageConfirmed: true } }) });
  assert.equal(created.status, 201);
  const { run } = await created.json();
  const statusUrl = `${origin}/api/projects/${project.id}/runs/${run.id}/automatic-delivery`;
  const failure = await until(async () => {
    const result = await (await fetch(statusUrl)).json();
    return result.stage === 'verification' && result.status === 'failed' ? result : null;
  }, '自动交付没有到达清单失败停点');
  assert.equal(failure.retryVerification.mode, 'generate');
  assert.equal(Object.hasOwn(failure.retryVerification, 'maxAttempts'), false);
  assert.equal(failure.retryVerification.agentRole, 'verification_repair');
  assert.equal(verificationCalls, 2);

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${origin}/?${new URLSearchParams({ project: project.id, run: run.id, view: 'execution' })}`);
  await page.locator('#workspace-context-title').filter({ hasText: /^自动交付未通过$/u }).waitFor();
  await page.locator('#execution-workspace-steps [data-execution-step="verification"]').click();
  const panel = page.locator('#verification-plans-host');
  const retry = panel.getByRole('button', { name: '重试验收清单', exact: true });
  const failureTitle = panel.getByRole('heading', { name: '验收清单修复未完成', exact: true });
  await failureTitle.waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('.vp-failure h3'));
  await retry.click();
  const dialog = page.locator('#automatic-delivery-dialog');
  await dialog.getByText('从验收清单继续', { exact: true }).waitFor();
  await dialog.getByText(/验收清单会沿用当前计划继续生成或修复，产生的模型用量记入本次运行/u).waitFor();
  assert.doesNotMatch(await dialog.locator('#automatic-budget').textContent(), /最多新增|剩余/u);
  await dialog.getByText(/清单修复 Agent 会按上一轮的校验问题继续处理/u).waitFor();
  assert.equal(await dialog.getByRole('button', { name: '重试验收清单', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), false);
  assert.equal(verificationCalls, 2);
  assert.deepEqual(errors, []);
});

test('Edge requires fresh consent to retry one failed development on its existing plan', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-retry-development-browser-'));
  let app, browser;
  t.after(async () => {
    await browser?.close();
    try { await app?.close(); }
    finally {
      const target = await realpath(directory);
      assert.equal(path.dirname(target), await realpath(os.tmpdir()));
      assert.ok(path.basename(target).startsWith('tf-retry-development-browser-'));
      await rm(target, { recursive: true, force: true });
    }
  });
  app = await createApp({ dataDir: directory, teamEnabled: false, stepDelayMs: 0, agentEnvironment: {} });
  const project = await app.store.create({ name: '开发恢复浏览器验证', source: { filename: 'notice.md', content: requirement } });
  const run = await app.orchestrator.createRun(project.id, { mode: 'local' });
  await until(() => run.status !== 'running', '本地规格没有保存');
  const planRevision = 'a'.repeat(64), executionId = 'fixture-failed-development', submitted = [], errors = [];
  let status = { enabled: true, status: 'failed', stage: 'testing', updatedAt: new Date().toISOString(),
    message: '本次开发候选未通过检查。', executionId, retryDevelopment: { executionId } };
  Object.assign(run, { planRevision, automaticDelivery: status });
  await app.store.save(project);
  await listen(app.server);
  const origin = endpoint(app.server);
  const statusUrl = `${origin}/api/projects/${project.id}/runs/${run.id}/automatic-delivery`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.route(statusUrl, route => route.fulfill({ json: status }));
  await page.route(`${statusUrl}/retry-development`, route => {
    assert.equal(route.request().method(), 'POST');
    submitted.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: {} });
  });
  await page.goto(`${origin}/?${new URLSearchParams({ project: project.id, run: run.id, view: 'execution' })}`);
  const dialog = page.locator('#automatic-delivery-dialog'), label = '按原计划重新开发';
  const retryDevelopment = page.locator('[data-workspace-next]').filter({ hasText: label });
  await retryDevelopment.click();
  await dialog.getByRole('heading', { name: label, exact: true }).waitFor();
  await dialog.getByText(/参考已核验的失败记录/u).waitFor();
  assert.equal(await page.locator('#confirm-automatic').isDisabled(), true);
  assert.deepEqual(submitted, []);

  // An already opened consent must not apply to a different failure snapshot.
  status = { ...status, status: 'interrupted', retryDevelopment: { executionId, unknownUsageCalls: 1 },
    updatedAt: new Date(Date.parse(status.updatedAt) + 1000).toISOString() };
  await page.locator('#automatic-consent').check();
  await page.locator('#confirm-automatic').click();
  await page.locator('#error-text').filter({ hasText: /当前开发记录或计划版本已变化/u }).waitFor();
  assert.deepEqual(submitted, []);

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.reload();
  await retryDevelopment.click();
  await dialog.getByText(/1 次模型请求的用量仍未知/u).waitFor();
  await page.locator('#automatic-consent').check();
  await page.locator('#confirm-automatic').click();
  await until(() => submitted.length === 1, '重新开发未提交精确绑定');
  assert.deepEqual(submitted, [{ modelUsageConfirmed: true, executionId, planRevision, updatedAt: status.updatedAt }]);
  assert.deepEqual(errors, []);
});

test('automatic delivery in Edge pauses only for the missing business answer and delivers the repaired candidate', { timeout: 180000, skip: !native }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tf-automatic-delivery-'));
  const calls = [], meetingCalls = [], modelErrors = [], pageErrors = [];
  const observable = '访问公告页后可见一条固定公告。';
  const nativePlan = structuredClone(plan);
  nativePlan.routes.push({ id: 'NOTICE_METHOD_REJECTION', method: 'POST', path: '/api/notice', roles: [], request: '无需请求正文',
    response: '拒绝非查询请求，返回 405', errors: [], requirementIds });
  const nativeDefinition = structuredClone(definition);
  nativeDefinition.steps.push({ id: 'reject_post', type: 'request', dependsOn: [], requirementIds, request: {
    id: 'post_notice', method: 'POST', path: '/api/notice', assertions: [{ id: 'reject_non_get', op: 'status', value: 405 }],
  } });
  nativeDefinition.browser.steps.push({ id: 'count_notice', session: 'visitor', op: 'count', testId: 'notice', value: 1, requirementIds });
  nativeDefinition.behaviorMappings = [
    { behaviorId: 'R-001-B1', scenarioId: 'browser', operationStepIds: ['visit'], assertionStepIds: ['read_notice'] },
    { behaviorId: 'R-001-B2', scenarioId: 'http', operationStepIds: ['step:read'], assertionStepIds: ['check:ok', 'check:notice_text'] },
    { behaviorId: 'R-001-B2', scenarioId: 'http', operationStepIds: ['step:reject_post'], assertionStepIds: ['check:reject_non_get'] },
    { behaviorId: 'R-001-B3', scenarioId: 'browser', operationStepIds: ['visit'], assertionStepIds: ['count_notice'] },
  ];
  let recheckedBlocker = false;
  let app, browser, identity, completed;
  let releaseCoding;
  const waitForProgressAssertion = new Promise(resolve => { releaseCoding = resolve; });
  const model = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const part of req) parts.push(part);
      const payload = JSON.parse(Buffer.concat(parts));
      const role = req.url.match(/^\/([^/]+)\/chat\/completions$/u)?.[1];
      assert.ok(roles.includes(role), req.url);
      assert.equal(payload.model, `automatic-${role}`);
      assert.equal(req.headers.authorization, `Bearer synthetic-automatic-${role}-secret`);
      const input = JSON.parse(payload.messages.at(-1).content);
      const isMeetingReview = input.artifact && input.selfTest && Array.isArray(input.obligations);
      const isMeetingProposal = typeof input.role === 'string' && Array.isArray(input.requirements);
      if (input.stage === 'repair' || isMeetingReview || isMeetingProposal) {
        meetingCalls.push({ role, stage: input.stage });
        let output;
        if (input.stage === 'repair') {
          assert.deepEqual(input.findings[0].requirementIds, requirementIds);
          output = { changes: [{ requirementId: requirementIds[0], acceptance: [...spec.requirements[0].acceptance, observable] }],
            basis: '明确首页显示一条固定公告。' };
        } else if (!input.stage) {
          output = { issues: [], reservations: [], rules: input.requirements.map(item => ({
            requirementId: item.id, rule: item.description, exception: '查询方式非法时返回 405', observable: item.acceptance,
          })) };
        } else {
          const findings = input.stage === 'baseline' && !input.artifact.requirements[0].acceptance.includes(observable)
            ? [{ requirementId: requirementIds[0], location: '公告验收条件', impact: '数量未作为可见行为核对。',
              condition: '补上首页显示一条固定公告。', blocking: true }] : [];
          if (input.stage === 'baseline' && input.obligations.length) recheckedBlocker = true;
          output = { evidence: '对照同版验收条件检查', findings,
            resolutions: input.obligations.map(item => ({ id: item.id, resolved: true, evidence: observable })) };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 } }));
        return;
      }
      calls.push(role);
      const round = calls.filter(call => call === role).length;
      let output = { engineering: nativePlan, verification: nativeDefinition }[role];
      if (role === 'verification') {
        if (round === 1) {
          output = structuredClone(nativeDefinition);
          output.steps[0].dependsOn = ['missing-earlier-step'];
        } else {
          assert.equal(round, 2);
          assert.match(input.retryFeedback, /missing-earlier-step/u);
        }
      }
      if (role === 'spec') {
        if (round === 2) assert.ok(input.document.includes(announcement));
        output = round === 1 ? { ...spec, requirements: [], questions: [question] } : spec;
      }
      if (role === 'coding') {
        let content = code;
        if (round === 1) {
          content = code.replace('data-testid="notice"', 'data-testid="wrong-notice"');
          await waitForProgressAssertion;
        } else if (round === 2) {
          const feedback = JSON.parse(input.feedback);
          assert.equal(feedback.reviewStatus, 'not_started');
          assert.ok(feedback.browser.some(check => check.view === 'MOBILE' && check.testId === 'notice' && check.matches === 0));
        } else {
          assert.equal(round, 3);
          assert.equal(JSON.parse(input.feedback).issues.length, 1);
          content = code.replace(partialMethodGuard, methodGuard);
        }
        output = { files: [{ path: 'src/app.mjs', content }] };
      }
      if (role === 'review') {
        const source = input.files.find(file => file.path === 'src/app.mjs');
        assert.ok(source.lines.some(line => line.text.includes('data-testid="notice"')));
        assert.equal(source.lines.some(line => line.text === partialMethodGuard), round === 1);
        assert.equal(source.lines.some(line => line.text === methodGuard), round === 2);
        assert.equal(input.previousIssues.length, round - 1);
        output = { summary: '固定的本地审查响应', issues: round === 1 ? [{ severity: 'blocking', file: source.path,
          line: source.lines.find(line => line.text === partialMethodGuard).line, message: 'POST 已返回 405，但 DELETE 等其他非 GET 请求仍能读取公告。' }] : [],
        resolutions: input.previousIssues.map(issue => ({ id: issue.id, status: 'resolved', reason: '当前源码在路由执行前拒绝非 GET 请求。' })) };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    } catch (error) {
      modelErrors.push(error.message);
      res.writeHead(500).end();
    }
  });
  await listen(model);
  t.after(async () => {
    releaseCoding();
    await browser?.close();
    let safeToRemove = completed?.status === 'completed' || !calls.includes('coding');
    try {
      if (!safeToRemove && identity) {
        const service = app.plannedExecutionService;
        const { executions } = await service.list(identity);
        for (const execution of executions.filter(item => item.actions.canCancel)) await service.cancel({ ...identity, executionId: execution.id });
        safeToRemove = await until(async () => (await service.list(identity)).executions.every(item => !item.active), 'Worker停止尚未确认', 15000);
      }
    } catch (error) { t.diagnostic(error.message); }
    try { await app?.close(); }
    finally {
      model.closeAllConnections();
      await new Promise(resolve => model.close(resolve));
      const root = await realpath(os.tmpdir()), current = await realpath(directory);
      assert.equal(path.dirname(current), root);
      assert.ok(path.basename(current).startsWith('tf-automatic-delivery-'));
      if (safeToRemove) await rm(current, { recursive: true, force: true });
      else t.diagnostic(`保留停止待核对的测试目录 ${current}`);
    }
  });

  app = await createApp({ dataDir: directory, agentEnvironment: {}, stepDelayMs: 0, teamEnabled: false });
  const pricing = { currency: 'CNY', inputPerMillion: 2, outputPerMillion: 3 };
  await app.agentSettings.save({ revision: 0, roles: Object.fromEntries(roles.map(role => [role, role])),
    providers: roles.map(role => ({ id: role, name: role, baseUrl: `${endpoint(model)}/${role}`, model: `automatic-${role}`,
      apiKey: `synthetic-automatic-${role}-secret`, pricing })) });
  await listen(app.server);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', entry => { if (entry.type() === 'error') pageErrors.push(entry.text()); });
  const origin = endpoint(app.server);
  const responseJson = async resource => {
    const response = await page.request.get(`${origin}${resource}`);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  await page.goto(origin);
  await page.locator('#onboarding-import').click();
  await page.getByRole('textbox', { name: '需求正文' }).fill(requirement);
  await page.getByRole('button', { name: '创建项目', exact: true }).click();
  await page.locator('#start-automatic').click();
  assert.equal(await page.locator('#confirm-automatic').isDisabled(), true);
  await page.locator('#automatic-consent').check();
  await page.locator('#confirm-automatic').click();
  const { projects: [project] } = await responseJson('/api/projects');
  const projectUrl = `/api/projects/${project.id}`;
  const { project: { runs: [run] } } = await until(async () => {
    const state = await responseJson(projectUrl);
    return state.project.runs.length > 0 && state;
  }, '自动交付未创建规划运行');
  identity = { projectId: project.id, runId: run.id };
  const runUrl = `${projectUrl}/runs/${run.id}`;
  const deliveryUrl = `${runUrl}/automatic-delivery`;
  await until(async () => {
    const state = await responseJson(deliveryUrl);
    assert.ok(!stopStates.has(state.status), JSON.stringify({ state, modelErrors }));
    return state.status === 'needs_clarification';
  }, '未进入需求澄清');
  assert.deepEqual(calls, ['spec']);
  assert.equal(await page.locator('#automatic-download').isVisible(), false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.locator('#delivery-current-state').getByText('等待补充需求', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#workspace-next-root').click();
  await page.getByRole('textbox', { name: question }).fill(announcement);
  await page.getByRole('button', { name: '提交本轮回答', exact: true }).click();
  let lastDeliveryState;
  const inFlight = await until(async () => {
    const state = await responseJson(deliveryUrl);
    lastDeliveryState = state;
    assert.ok(!stopStates.has(state.status), JSON.stringify({ state, modelErrors }));
    return state.status === 'running' && state.executionId && calls.includes('coding') && state;
  }, '回答后未自动通过规格、计划和清单并进入编码').catch(error => {
    t.diagnostic(JSON.stringify({ state: lastDeliveryState, calls, meetingCalls, modelErrors }));
    throw error;
  });
  const executionUrl = `${runUrl}/development-executions`;
  assert.equal(inFlight.usageByStage.development.totalModelCalls, null);
  assert.equal((await responseJson('/api/health')).automaticDelivery.developmentTimeoutMs, 3_600_000);
  const { capabilities, executions: [running] } = await responseJson(executionUrl);
  assert.equal(capabilities.budget.timeoutMs, 3_600_000);
  assert.equal(running.budget.timeoutMs, 3_600_000);
  const beforeDelivery = await page.request.get(`${origin}${executionUrl}/${inFlight.executionId}/download`);
  assert.equal(beforeDelivery.status(), 409);
  assert.equal(await page.locator('#automatic-download').isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  releaseCoding();

  completed = await until(async () => {
    const state = await responseJson(deliveryUrl);
    return stopStates.has(state.status) && state;
  }, '真实 Worker 未完成验收', 100000);
  assert.deepEqual(modelErrors, []);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  assert.equal(completed.executionId, inFlight.executionId);
  assert.equal(completed.downloadAvailable, true);
  const { executions: [execution, ...duplicates] } = await responseJson(executionUrl);
  assert.equal(duplicates.length, 0);
  assert.equal(execution.id, completed.executionId);
  assert.equal(execution.executionEngine, 'persistent_worker');
  assert.equal(execution.accepted, true);
  assert.equal(execution.checkpoint.sealed, true);
  assert.equal(execution.workflow.reworkCount, 2);
  assert.equal(execution.checks.review, 'completed');
  assert.ok(execution.checks.http.length > 0 && execution.checks.http.every(item => item.passed));
  assert.ok(execution.checks.http.some(item => item.id === 'reject_non_get' && item.passed));
  assert.ok(execution.checks.http.some(item => item.id === 'notice_text' && item.passed));
  assert.ok(execution.checks.browser.some(item => item.id.startsWith('BROWSER-DESKTOP-')));
  assert.ok(execution.checks.browser.some(item => item.id.startsWith('BROWSER-MOBILE-')));
  for (const view of ['DESKTOP', 'MOBILE']) assert.ok(execution.checks.browser.some(item => item.id === `BROWSER-${view}-count_notice` && item.passed));
  assert.ok(execution.checks.browser.every(item => item.passed));
  const [failedBrowser, blockedReview, valid] = execution.reviewHistory;
  assert.equal(failedBrowser.status, 'not_started');
  assert.equal(blockedReview.issues[0].severity, 'blocking');
  assert.equal(valid.resolutions[0].status, 'resolved');
  assert.equal(valid.candidateCommit, execution.candidateCommit);
  assert.equal(new Set(execution.reviewHistory.map(item => item.candidateCommit)).size, 3);
  assert.deepEqual(calls, ['spec', 'spec', 'engineering', 'verification', 'verification', 'coding', 'coding', 'review', 'coding', 'review']);
  assert.equal(meetingCalls.filter(call => call.stage === 'repair').length, 1);
  assert.equal(recheckedBlocker, true);
  const { run: reviewed } = await responseJson(runUrl);
  assert.equal(reviewed.specReview.rounds[1].confirmation.kind, 'authorized_automatic_confirmation_of_model_review');
  for (const [stage, callCount] of [['specification', 2 + meetingCalls.length], ['engineering', 1], ['verification', 2], ['development', 5]]) {
    const actual = completed.usageByStage[stage];
    assert.equal(actual.totalModelCalls, callCount);
    assert.deepEqual(actual.usage, { inputTokens: callCount * 3, outputTokens: callCount * 2 });
    assert.deepEqual(actual.costEstimate, { known: true, amount: callCount * 0.000012, currency: 'CNY', amounts: [{ amount: callCount * 0.000012, currency: 'CNY' }] });
  }
  assert.doesNotMatch(JSON.stringify(completed), /synthetic-automatic|receiptHash|inputPerMillion|settingsFingerprint/u);
  const settings = app.agentSettings.view();
  await app.agentSettings.save({ revision: settings.revision, roles: settings.roles, providers: settings.providers.map(provider => ({ ...provider, pricing: { ...pricing, inputPerMillion: 9 } })) });
  assert.deepEqual((await responseJson(deliveryUrl)).usageByStage, completed.usageByStage);

  await page.reload();
  await page.locator('#delivery-done-count').getByText(/9\s*\/\s*9/u).waitFor();
  await page.locator('[data-delivery-step="coding"] small').getByText(/调用 5 次.*费用估算 0.00006 CNY/u).waitFor();
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#automatic-download').click();
  const download = await downloadEvent;
  assert.match(download.suggestedFilename(), /\.zip$/u);
  const zip = await readFile(await download.path());
  assert.equal(zip.toString('hex', 0, 4), '504b0304');
  for (const value of ['src/app.mjs', 'delivery/manifest.json', execution.candidateCommit, methodGuard]) assert.ok(zip.includes(Buffer.from(value)), value);
  assert.ok(!zip.includes(Buffer.from('-secret')));
  assert.deepEqual(pageErrors, []);
  t.diagnostic(JSON.stringify({ candidateCommit: execution.candidateCommit, self: execution.checks.self.length,
    http: execution.checks.http.length, browser: execution.checks.browser.length, reviews: 2, calls: calls.length + meetingCalls.length }));
  if (process.env.TASKFLOW_AUTOMATIC_E2E_ARCHIVE) await writeFile(process.env.TASKFLOW_AUTOMATIC_E2E_ARCHIVE, zip, { flag: 'wx' });
});
