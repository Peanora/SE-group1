import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectFolder, inspectGitChanges, readAsset, readText, runConsole } from '../desktop/files.mjs';
import { createHtmlPreviewServer } from '../desktop/preview-server.mjs';
import { nextAction, contextFor, consult, retryImpact } from '../desktop/supervisor.mjs';
import { createJournal } from '../desktop/journal.mjs';
import { controllerRuntime } from '../desktop/runtime.mjs';

test('desktop controller prefers a supported system Node and falls back when unavailable', async () => {
  const resources = path.resolve('resources');
  const programFiles = path.resolve('Program Files');
  const resolve = (probe) => controllerRuntime(resources, { programFiles, probe });
  const system = path.join(programFiles, 'nodejs', 'node.exe');
  const bundle = path.join(resources, 'node.exe');
  assert.equal(
    await resolve(async (path) => {
      assert.equal(path, system);
      return 'v22.21.0';
    }),
    system,
  );
  assert.equal(await resolve(async () => 'v24.1.0'), system);
  assert.equal(await resolve(async () => 'v22.20.9'), bundle);
  assert.equal(
    await resolve(async () => {
      throw Error('missing');
    }),
    bundle,
  );
});

async function temporary(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-desk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('desktop directory boundaries, secret files, junctions and console', async (t) => {
  const parent = await temporary(t);
  const dir = path.join(parent, 'repo');
  await mkdir(dir);
  await writeFile(path.join(dir, 'ok.txt'), '文档');
  await writeFile(path.join(dir, '.env'), 'private');
  await symlink(parent, path.join(dir, 'back'), 'junction');
  assert.deepEqual(
    (await inspectFolder(dir, '')).map((f) => f.name),
    ['ok.txt'],
  );
  assert.equal(await readText(dir, 'ok.txt'), '文档');
  await writeFile(path.join(dir, 'page.html'), '<h1>Hello</h1>');
  await writeFile(path.join(dir, 'data.csv'), 'a,b\n1,2\n');
  await writeFile(path.join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.equal((await readAsset(dir, 'page.html')).kind, 'html');
  assert.equal((await readAsset(dir, 'data.csv')).kind, 'table');
  const svgAsset = await readAsset(dir, 'icon.svg');
  assert.equal(svgAsset.kind, 'image');
  assert.ok(svgAsset.dataUrl.startsWith('data:image/svg+xml;base64,'));
  for (const name of ['../other', '.env', 'back/repo/ok.txt', 'C:/test', 'ok.txt:ads']) {
    await assert.rejects(readText(dir, name));
    await assert.rejects(readAsset(dir, name));
  }
  assert.equal(await runConsole(dir, 'cat ok.txt'), '文档');
  await assert.rejects(runConsole(dir, 'git status && echo unsafe'));
  const nonGit = await inspectGitChanges(dir);
  assert.equal(nonGit.state, 'not-repo');
});

test('desktop isolated HTML preview server stages single, multi-file site and disk bundles safely', async (t) => {
  const srv = createHtmlPreviewServer();
  t.after(() => srv.close());
  const { url } = await srv.stage('<h1>Hello</h1><script>window.x=1</script>');
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/p\/[a-f0-9]{32}$/);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', /connect-src 'self'/);
  assert.match(await res.text(), /window\.x=1/);
  const missing = await fetch(url.replace(/\/p\/.+$/, '/p/' + '0'.repeat(32)));
  assert.equal(missing.status, 404);

  // Multi-file untruncated site (>200KB HTML + sibling JSON data)
  const bigHtml = '<!-- ' + 'x'.repeat(240000) + ' --><h1>Full</h1><script src="./app.js"></script>';
  const site = await srv.stageSite(
    [
      ['index.html', Buffer.from(bigHtml, 'utf8').toString('base64')],
      ['app.js', Buffer.from('window.loaded = true;', 'utf8').toString('base64')],
    ],
    'index.html',
  );
  const siteHtmlRes = await fetch(site.url);
  assert.equal(siteHtmlRes.status, 200);
  const fetchedHtml = await siteHtmlRes.text();
  assert.ok(fetchedHtml.length > 240000 && fetchedHtml.includes('app.js'));
  const siblingRes = await fetch(new URL('./app.js', site.url));
  assert.equal(siblingRes.status, 200);
  assert.equal(await siblingRes.text(), 'window.loaded = true;');
});

test('desktop journal survives restart, isolates projects and refuses invalid keys', async (t) => {
  const dir = await temporary(t);
  const journal = createJournal(dir);
  await Promise.all(['a', 'b'].map((text) => journal.append('p1', { role: 'user', text })));
  assert.deepEqual(
    (await createJournal(dir).list('p1')).map((m) => m.text),
    ['a', 'b'],
  );
  assert.deepEqual(await journal.list('p2'), []);
  await assert.rejects(journal.list('../p1'));
});

test('desktop supervisor binds the next operation to the actual run and its gates', () => {
  assert.equal(nextAction(null), 'start');
  assert.equal(nextAction({ status: 'running' }), 'pause');
  assert.equal(nextAction({ status: 'awaiting_prd_approval' }), 'revise');
  assert.equal(nextAction({ status: 'paused' }), 'retry');
  assert.equal(nextAction({ status: 'completed', canIterate: true }), 'iterate');
  assert.equal(nextAction({ status: 'completed', canIterate: false }), 'inspect');
  const ctx = contextFor(
    { name: '日历', source: { content: '预约' } },
    {
      id: 'r1',
      tasks: [{ id: 'T1', title: '预约接口' }],
      automaticDelivery: { status: 'running', progress: { message: '进行中' }, apiKey: 'hidden' },
    },
  );
  assert.match(JSON.stringify(ctx), /预约接口/);
  assert.doesNotMatch(JSON.stringify(ctx), /hidden/);
});

test('retry scope uses the delivery engine rules for a new project and the dependency graph for a Git project', () => {
  const affected = retryImpact({ projectId: 'p1' }, 'api_test');
  assert.ok(affected.length >= 4);
  assert.equal(
    affected.some((label) => label.includes('需求会议')),
    false,
  );
  const nodes = [
    { id: 'write', title: '编写', enabled: true, dependsOn: [] },
    { id: 'test', title: '验证', enabled: true, dependsOn: ['write'] },
    { id: 'other', title: '其他', enabled: true, dependsOn: [] },
  ];
  const run = { projectId: 'p1', executionMode: 'brownfield', workflowGraph: { nodes } };
  assert.deepEqual(retryImpact(run, 'write'), ['编写', '验证']);
  assert.throws(() => retryImpact(run, 'missing'));
});

test('desktop supervisor rejects incomplete streams and catches credentials before displaying their fragments', async () => {
  const messages = [];
  const setup = (parts) =>
    consult({
      confirmed: true,
      config: { model: 'fixture', baseUrl: 'https://example.test/v1', apiKey: 'private-key' },
      text: '请检查',
      history: [],
      context: {},
      onChunk: (value) => messages.push(value),
      fetchImpl: async () =>
        new Response(
          parts
            .map((content) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
            .join(''),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    });
  await assert.rejects(setup(['private-', 'key']), /凭据/);
  assert.deepEqual(messages, []);
  await assert.rejects(setup(['进度']), /结束标识/);
});

test('desktop consultation requires consent, streams message deltas and ignores tool instructions', async () => {
  const events = [];
  let calls = 0;
  const config = { baseUrl: 'https://example.test/v1', model: 'fixture', apiKey: 'private-key' };
  const opts = {
    config,
    text: '进度如何',
    history: [],
    context: {},
    onChunk: (x) => events.push(x),
    fetchImpl: async (_, o) => {
      calls++;
      assert.equal(JSON.parse(o.body).stream, true);
      return new Response(
        'data: {"choices":[{"delta":{"content":"进"}}]}\n\ndata: {"choices":[{"delta":{"content":"度"}}],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  };
  await assert.rejects(consult(opts));
  assert.equal(calls, 0);
  const result = await consult({ ...opts, confirmed: true });
  assert.equal(result.text, '进度');
  assert.equal(result.usage.inputTokens, 7);
  assert.deepEqual(events, ['进', '度']);
  await assert.rejects(consult({ ...opts, confirmed: true, text: 'private-key' }));
  assert.equal(calls, 1);
});
