import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { freezeDeliveryDesign } from '../lib/delivery-workflow-contract.mjs';
import { readDeliveryJournal } from '../lib/delivery-run-journal.mjs';
import { createApp } from '../server.mjs';

const native = process.platform === 'win32' && process.env.TASKFLOW_TEST_REAL_SANDBOX === '1'
  && process.env.EXECUTION_SANDBOX_EXE;
const source = '首页显示可点击的「公告」按钮，点击后显示「今晚开会」。';
const files = [
  { path: 'src/app.mjs', content: `import { readFile } from 'node:fs/promises';
const assets = { '/': ['index.html', 'text/html'], '/notice.js': ['notice.js', 'text/javascript'] };
export function createApp() {
  return { async handle({ path }) {
    const asset = assets[path];
    if (!asset) return { status: 404, body: '' };
    return { status: 200, headers: { 'content-type': asset[1] + '; charset=utf-8' },
      body: await readFile(new URL('../public/' + asset[0], import.meta.url), 'utf8') };
  } };
}` },
  { path: 'public/index.html', content: `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>公告</title><button data-testid="notice-button">公告</button><p data-testid="notice" hidden>今晚开会</p><script src="/notice.js" defer></script></html>` },
  { path: 'public/notice.js', content: `document.querySelector('[data-testid="notice-button"]').onclick = () => {
  document.querySelector('[data-testid="notice"]').hidden = false;
};` },
];
const design = { summary: '先实现公告页面，再接入项目单元测试。', requirements: [{ id: 'R1', sourceQuote: source, criterion: '点击公告后显示约定文字。' }],
  tasks: [{ id: 'BASE', title: '公告交互', requirementIds: ['R1'], dependsOn: [] },
    { id: 'TEST', title: '验证公告入口', requirementIds: ['R1'], dependsOn: ['BASE'] }] };
const plan = { requirements: [{ id: 'R1', criterion: design.requirements[0].criterion, evidence: ['browser'] }], http: [], artifacts: [],
  browser: [{ id: 'announcement', sessions: ['user'], steps: [
    { id: 'open', session: 'user', requirementIds: ['R1'], op: 'goto', path: '/' },
    { id: 'click', session: 'user', requirementIds: ['R1'], op: 'click', testId: 'notice-button' },
    { id: 'message', session: 'user', requirementIds: ['R1'], op: 'text', testId: 'notice', value: '今晚开会' },
  ] }] };

test('design freezes traceability and refuses fictional source or unready task dependencies', () => {
  const frozen = freezeDeliveryDesign(design, source);
  assert.equal(freezeDeliveryDesign(design, source).revision, frozen.revision);
  assert.throws(() => freezeDeliveryDesign({ ...design, tasks: [...design.tasks].reverse() }, source), { code: 'design_invalid' });
  assert.throws(() => freezeDeliveryDesign({ ...design, requirements: [{ ...design.requirements[0], sourceQuote: '额外需求' }] },
    source), { code: 'design_invalid' });
});

test('one Edge consent runs real design, implementation, independent browser checks, review and cold ZIP release', {
  skip: !native, timeout: 120_000,
}, async t => {
  const temp = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temp, 'tf-dw-edge-'));
  const calls = [];
  const handlers = [
    data => { assert.equal(data.requirements, source); return design; },
    data => { assert.equal(data.task.id, 'BASE'); return { files }; },
    data => {
      assert.equal(data.task.id, 'TEST');
      assert.match(data.candidateCommit, /^[a-f0-9]{40}$/u);
      return { files: [{ path: 'tests/notice.test.mjs', content: `import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.mjs';
test('公告首页', async () => {
  const { handle } = createApp();
  const reply = await handle({ path: '/' });
  assert.equal(reply.status, 200);
  assert.match(reply.body, /今晚开会/u);
});` }] };
    },
    data => { assert.match(data.candidateCommit, /^[a-f0-9]{40}$/u); return { plan }; },
    data => {
      assert.equal(data.checks.browser.passed, data.checks.browser.total);
      assert.ok(data.checks.browser.total >= 2);
      return { issues: [], resolutions: [] };
    },
  ];
  let app, browser, succeeded = false;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    const relative = path.relative(temp, directory);
    assert.ok(relative.startsWith('tf-dw-edge-') && path.basename(relative) === relative);
    if (succeeded && !t.signal.aborted) await rm(directory, { recursive: true, force: true });
    else t.diagnostic(directory);
  });
  app = await createApp({ dataDir: directory, candidateDeliveryEnabled: true, candidateDeliveryProtocol: 'workflow', teamEnabled: false,
    agentEnvironment: { LLM_BASE_URL: 'https://fixture.invalid/v1', LLM_MODEL: 'fixture', LLM_API_KEY: 'offline-workflow-workbench' },
    candidateDeliveryModelFetch: async (_url, options) => {
      const request = JSON.parse(options.body), data = JSON.parse(request.messages.at(-1).content);
      const handler = handlers[calls.length];
      assert.ok(handler, 'only expected fixture calls');
      calls.push(data);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(handler(data)) } }],
        usage: { prompt_tokens: 20, completion_tokens: 10 } });
    },
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const health = (await (await fetch(origin + '/api/health')).json()).automaticDelivery;
  assert.equal(health.protocol, 'workflow');
  assert.equal(health.ready, true);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const posted = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/runs')) posted.push(request.postDataJSON());
  });
  await page.goto(origin);
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  await page.locator('#file-input').setInputFiles({ name: 'announcement.md', mimeType: 'text/markdown', buffer: Buffer.from(source) });
  await page.locator('#create-project-button').click();
  await page.locator('#start-automatic').click();
  await page.locator('#automatic-consent').check();
  const started = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/runs'));
  await page.locator('#confirm-automatic').click();
  const response = await started;
  assert.equal(response.status(), 201, await response.text());
  const { run } = await response.json();
  const base = `${origin}/api/projects/${run.projectId}/runs/${run.id}/automatic-delivery`;
  assert.equal(run.workflowVersion, 4);
  let status;
  const by = Date.now() + 90_000;
  do {
    const response = await page.request.get(base);
    assert.equal(response.status(), 200, await response.text());
    status = await response.json();
    if (['completed', 'failed', 'interrupted', 'stopped'].includes(status.status)) break;
    await delay(400, undefined, { signal: t.signal });
  } while (Date.now() < by);
  assert.equal(status.status, 'completed', JSON.stringify(status));
  assert.equal(status.downloadAvailable, true);
  assert.deepEqual(calls.length, handlers.length);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].automaticDelivery.modelUsageConfirmed, true);
  assert.equal(posted[0].expectedSourceRevision, run.sourceRevision);
  const download = page.waitForEvent('download');
  await page.locator('#automatic-download').click();
  const archive = await readFile(await (await download).path());
  const hash = createHash('sha256').update(archive).digest('hex');
  const root = path.join(directory, 'candidate-delivery', run.projectId, run.id);
  const [candidateDir] = (await readdir(root)).filter(name => name.startsWith('run-'));
  const authoritative = readDeliveryJournal(path.join(root, candidateDir));
  assert.equal(authoritative.status, 'delivered');
  assert.deepEqual(authoritative.calls.map(call => call.role), ['design', 'development', 'development', 'acceptance', 'review']);
  assert.equal(authoritative.attempts[1].baseCommit, authoritative.attempts[0].candidateCommit);
  const parentCommit = execFileSync('git', ['-C', authoritative.attempts[1].workspace, 'rev-parse', 'HEAD^'],
    { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(parentCommit, authoritative.attempts[0].candidateCommit);
  assert.equal(authoritative.releaseVerification.coldStart.httpStatus, 200);
  assert.equal(authoritative.releaseVerification.coldStart.terminationConfirmed, true);
  assert.equal(authoritative.releaseVerification.archiveHash, hash);
  assert.equal(status.delivery.candidateCommit, authoritative.attempts[1].candidateCommit);
  succeeded = true;
});
