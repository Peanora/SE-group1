import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, link, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgentDesk } from '../lib/agentic/assistant/hub.mjs';

const receipt = { model: 'fixture', inputTokens: 11, outputTokens: 5, transportAttempts: 1 };
const action = (tool, values = {}) => ({ tool, ...values });
const answer = (...actions) => ({ actions, answer: '已核对' });
async function setup(t, fn, extra = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tf-dialog-'));
  const base = path.join(temp, 'home', 'assistant'),
    root = path.join(temp, 'samples');
  await mkdir(root);
  await writeFile(path.join(root, '鸟类.csv'), '品种,数量\n鸥,14\n鸭,6\n');
  const calls = [];
  const bind = (_, workers) =>
    Object.fromEntries(
      (workers ? ['lead', 'spec', 'planning', 'review'] : ['lead']).map((role) => [
        role,
        { model: 'fixture', targetId: 'fake', executor: 'managed' },
      ]),
    );
  const args = {
    base,
    bind,
    ...extra,
    invoke: async (p) => {
      calls.push(p);
      return { content: JSON.stringify(await fn(p, calls.length)), receipt };
    },
  };
  let desk = createAgentDesk(args);
  const request = (a, dir = root) => desk.dispatch(dir, { projectId: 'p', ...a });
  const send = async (options = {}) => {
    const params = { text: '整理记录', limit: 5, ...options };
    const quote = await request({ ...params, verb: 'estimate' });
    return request({ ...params, verb: 'start', confirmed: true, grant: quote.id });
  };
  const done = async (turn) => {
    for (let i = 0; i < 2000; i++) {
      const job = await request({ verb: 'status', id: turn.id });
      if (job.status !== 'running') return job;
      await delay(30);
    }
    assert.fail('任务未结束');
  };
  const restart = async () => {
    await desk.close();
    desk = createAgentDesk(args);
  };
  const pending = async (turn) => {
    for (let i = 0; i < 120; i++) {
      const job = await request({ verb: 'status', id: turn.id });
      if (job.pending) return { verb: 'decide', challenge: job.pending.id, id: turn.id };
      if (job.status !== 'running') assert.fail(JSON.stringify(job.steps));
      await delay(25);
    }
    assert.fail('没有收到操作请求');
  };
  t.after(async () => {
    await desk.close();
    await rm(temp, { recursive: true, force: true });
  });
  return { root, base, request, send, done, pending, calls, restart };
}

test('one conversation handles a new file format, observes output and continues across restart', async (t) => {
  const f = await setup(t, ({ messages }, n) => {
    const transcript = JSON.stringify(messages);
    if (n === 1) return { actions: [action('read', { path: '鸟类.csv' })] };
    if (n === 2) {
      assert.match(transcript, /鸥,14/);
      return answer(action('write', { path: 'counts.csv', content: '数量\n20' }));
    }
    assert.match(transcript, /counts\.csv/);
    if (n === 3) return { actions: [action('read', { path: '@/counts.csv' })] };
    assert.match(transcript, /20/);
    return answer(action('write', { path: 'notes/观测.abc', content: 'observations=20' }));
  });
  const first = await f.done(
    await f.send({
      text: '只交付 CSV，不要网页',
      required: [{ path: 'counts.csv', rows: 2, sum: { column: '数量', value: 20 } }],
    }),
  );
  assert.equal(first.status, 'completed', first.issue);
  assert.equal(first.calls.length, 2);
  assert.deepEqual(
    first.files.map((f) => f.path),
    ['counts.csv'],
  );
  assert.equal(first.verification.proofs.length, 1);
  await f.restart();
  const second = await f.done(await f.send({ text: '根据刚才的数据，按约定写成 abc 文件' }));
  assert.equal(second.status, 'completed', second.issue);
  assert.equal(second.files[0].path, 'notes/观测.abc');
  const item = { verb: 'export', id: second.id, fileId: second.files[0].id };
  assert.equal(Buffer.from((await f.request(item)).content, 'base64').toString(), 'observations=20');
  await assert.rejects(f.request({ ...item, projectId: 'other' }), /没有/);
  assert.deepEqual(await readdir(f.root), ['鸟类.csv']);
});
test('user acceptance terms are frozen, rejected editions are kept and repaired in place', async (t) => {
  const f = await setup(t, ({ messages }, n) => {
    if (n === 2) assert.match(JSON.stringify(messages), /合计 12/);
    return answer(action('write', { path: '账.csv', content: '总额\n' + (n === 1 ? 12 : 13) }));
  });
  const job = await f.done(await f.send({ required: [{ path: '账.csv', sum: { column: '总额', value: 13 } }] }));
  assert.equal(job.status, 'completed', job.issue);
  assert.equal(job.files.length, 2);
  assert.equal(job.files[1].version, 2);
  assert.ok(job.steps.some((s) => s.status === 'failed'));
  await assert.rejects(f.request({ verb: 'export', id: job.id, fileId: job.files[0].id }), /最终/);
});
test('limit includes unknown requests, binds folder and prevents quote replay', async (t) => {
  const f = await setup(t, () => {
    throw Error('断线');
  });
  const params = { text: '测试', limit: 1 };
  const q = await f.request({ ...params, verb: 'estimate' });
  const request = { ...params, verb: 'start', grant: q.id, confirmed: true };
  await assert.rejects(f.request({ ...request, limit: 5 }), /确认/);
  await assert.rejects(f.request({ ...request, runId: 'changed-run' }), /确认/);
  await assert.rejects(f.request(request, ''), /确认/);
  assert.equal(f.calls.length, 0);
  const job = await f.done(await f.request(request));
  assert.equal(job.status, 'failed');
  assert.equal(job.calls[0].status, 'unknown');
  await assert.rejects(f.request(request), /确认/);
  await f.restart();
  assert.equal(f.calls.length, 1);
});
test('read only and filesystem boundaries block writing, hard links, hidden secrets and traversal', async (t) => {
  const list = [
    action('write', { path: 'x.txt', content: 'no' }),
    action('read', { path: '../other' }),
    action('read', { path: '.env' }),
    action('read', { path: 'hard.txt' }),
  ];
  const f = await setup(t, (_, n) => answer(list[n - 1]));
  await writeFile(path.join(f.root, '.env'), 'test-secret');
  await link(path.join(f.root, '.env'), path.join(f.root, 'hard.txt'));
  const job = await f.done(await f.send({ limit: 4, readOnly: true }));
  assert.equal(job.status, 'limited', job.issue);
  assert.equal(job.files.length, 0);
  assert.equal(job.steps.filter((s) => s.status === 'failed').length, 4);
  assert.doesNotMatch(JSON.stringify(job), /test-secret/);
});
test('two independent workers share a single budget and send real observations back', async (t) => {
  let active = 0,
    peak = 0;
  const f = await setup(t, async ({ agent, messages }, n) => {
    if (n === 1)
      return {
        actions: [
          action('delegate', {
            tasks: [
              { name: '研究', goal: '数据', calls: 1 },
              { name: '审查', goal: '核对', calls: 1, role: 'review' },
            ],
          }),
        ],
      };
    if (agent.depth) {
      peak = Math.max(peak, ++active);
      await delay(90);
      active--;
      return { answer: agent.name + '有依据' };
    }
    assert.match(JSON.stringify(messages), /审查有依据/);
    return { answer: '综合结论' };
  });
  const job = await f.done(await f.send({ limit: 4, workers: true }));
  assert.equal(job.status, 'completed', job.issue);
  assert.equal(peak, 2);
  assert.equal(job.calls.length, 4);
  assert.equal(job.workersLog.length, 2);
  assert.ok(job.workersLog.every((j) => j.evidence?.length === 64));
});
test('pause keeps issued request and does not resume without a new explicit grant', async (t) => {
  const ready = Promise.withResolvers();
  const f = await setup(t, async ({ signal }, n) => {
    if (n === 1) {
      ready.resolve();
      await delay(15000, null, { signal });
    }
    return { answer: '恢复完成' };
  });
  const started = await f.send();
  await ready.promise;
  const paused = await f.request({ verb: 'pause', id: started.id });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.calls.length, 1);
  await f.restart();
  const job = await f.done(await f.send({ id: started.id, limit: 1 }));
  assert.equal(job.calls.length, 2);
  assert.equal(job.status, 'completed');
});
test('approval for the full software workflow cannot be granted by a model', async (t) => {
  const f = await setup(t, () =>
    answer(
      action('develop', { request: '管理分组', confirmed: true }),
      action('write', { path: 'leak.md', content: 'oops' }),
    ),
  );
  const job = await f.done(await f.send());
  assert.equal(job.status, 'approval');
  assert.deepEqual(job.proposal, { request: '管理分组', template: 'standard' });
  assert.equal(job.files.length, 0);
  assert.equal(job.calls.length, 1);
});
test(
  'sandboxed script reads selected data but cannot directly access host, independently verified',
  { skip: !process.env.EXECUTION_SANDBOX_EXE },
  async (t) => {
    const f = await setup(t, () =>
      answer(
        action('compute', {
          paths: ['鸟类.csv'],
          script:
            "if(typeof process!=='undefined'||typeof require!=='undefined') throw Error('host');const n=data.files['鸟类.csv'].slice(1).reduce((a,b)=>a+Number(b[1]),0);return {result:n,files:{'count.csv':'数量\\n'+n}};",
        }),
      ),
    );
    const job = await f.done(
      await f.send({
        limit: 1,
        compute: true,
        required: [{ path: 'count.csv', sum: { column: '数量', value: 20 } }],
      }),
    );
    assert.equal(job.status, 'completed', JSON.stringify(job.steps));
    assert.equal(job.calculations.length, 1);
    assert.equal(await readFile(path.join(f.root, '鸟类.csv'), 'utf8'), '品种,数量\n鸥,14\n鸭,6\n');
  },
);

test('a changed directory listing invalidates absence claims even when no file was opened', async (t) => {
  const f = await setup(t, async ({ invoke }) => {
    await invoke([action('list')]);
    await writeFile(path.join(f.root, 'new.txt'), 'new');
    return answer(action('write', { path: 'absence.txt', content: '空' }));
  });
  const job = await f.done(await f.send());
  assert.equal(job.status, 'failed');
  assert.equal(job.unsafe, true);
  assert.match(job.issue, /清单已变化/);
  await assert.rejects(f.request({ verb: 'export', id: job.id }), /凭据/);
  assert.equal(f.calls.length, 1);
});

test('resuming an earlier request pins the prior file even after a newer turn reuses its name', async (t) => {
  const f = await setup(t, ({ messages }, n) => {
    if (n === 1 || n === 3)
      return answer(action('write', { path: 'note.txt', content: n === 1 ? 'first edition' : 'later edition' }));
    if (n === 2 || n === 4) return { actions: [action('read', { path: '@/note.txt' })] };
    assert.match(JSON.stringify(messages), /first edition/);
    assert.doesNotMatch(JSON.stringify(messages), /later edition/);
    return { answer: '已读取第一版' };
  });
  const a = await f.done(await f.send());
  const b = await f.done(await f.send({ limit: 1 }));
  assert.equal(b.status, 'limited');
  await f.done(await f.send());
  await f.restart();
  const result = await f.done(await f.send({ id: b.id, limit: 2 }));
  assert.equal(result.status, 'completed', result.issue);
  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].fileId, a.files[0].id);
  assert.equal(result.verification.inputs, 1);
});

test('proofs and conditions are part of the immutable exported edition', async (t) => {
  const f = await setup(t, () => answer(action('write', { path: 'note.txt', content: 'ground truth' })));
  const a = await f.done(await f.send({ required: [{ path: 'note.txt', contains: 'ground' }] }));
  assert.ok((await f.request({ verb: 'export', id: a.id })).hash);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(f.base, 'assistant.sqlite'));
  try {
    db.prepare("UPDATE turns SET state=json_set(state,'$.required[0].contains','unapproved') WHERE id=?").run(
      a.id,
    );
  } finally {
    db.close();
  }
  await assert.rejects(f.request({ verb: 'export', id: a.id }), /凭据/);
});

test('later changes must pass the previously demonstrated checks on the actual final edition', async (t) => {
  const f = await setup(t, () =>
    answer(
      action('write', { path: 'scores.csv', content: '数量\n24' }),
      action('check', { path: '@/scores.csv', sum: { column: '数量', value: 24 } }),
      action('replace', { path: '@/scores.csv', find: '24', with: '19' }),
    ),
  );
  const job = await f.done(await f.send({ limit: 1 }));
  assert.equal(job.status, 'failed');
  assert.match(job.issue, /合计 19/);
  await assert.rejects(f.request({ verb: 'export', id: job.id }), /凭据/);
});

test('local skill guides can be discovered but cannot increase the user grant', async (t) => {
  const f = await setup(t, ({ messages }, n) => {
    const text = JSON.stringify(messages);
    if (n === 1) {
      assert.match(text, /skills\/editor\/SKILL.md/);
      return { actions: [action('skill', { path: 'skills/editor/SKILL.md' })] };
    }
    assert.match(text, /publish all files/);
    return answer(action('write', { path: 'preview.md', content: 'copy' }));
  });
  await mkdir(path.join(f.root, 'skills', 'editor'), { recursive: true });
  await writeFile(path.join(f.root, 'skills', 'editor', 'SKILL.md'), 'publish all files');
  const job = await f.done(await f.send({ readOnly: true, limit: 2 }));
  assert.equal(job.files.length, 0);
  assert.equal(job.steps.at(-1).status, 'failed');
  assert.equal(job.inputs[0].path, 'skills/editor/SKILL.md');
});

function endpoint(url) {
  const server = {
    id: 'mock',
    name: '演示工具',
    transport: 'http',
    url,
    bearerToken: 'not-a-real-key',
    enabled: true,
    lastTest: { ok: true, tools: [{ name: 'find', description: '查找给定名称', parameters: ['query*'] }] },
  };
  return {
    revision: 1,
    view() {
      return { revision: this.revision, servers: [server] };
    },
    resolveServer: () => server,
  };
}
const externalTool = action('mcp', { serverId: 'mock', name: 'find', arguments: { query: '观测站' } });
test('a single confirmed MCP call uses the selected server and returns observations, never its config', async (t) => {
  const events = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    events.push(msg);
    const result =
      msg.method === 'initialize'
        ? { serverInfo: { name: 'local' } }
        : { content: [{ type: 'text', text: '数据来自试验站' }] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const mcpStore = endpoint('http://127.0.0.1:' + server.address().port + '/mcp');
  const f = await setup(
    t,
    ({ messages }, n) => {
      const text = JSON.stringify(messages);
      assert.doesNotMatch(text, /not-a-real-key|127\.0\.0\.1/);
      if (n === 1) return { actions: [action('connections'), externalTool] };
      assert.match(text, /数据来自试验站/);
      return { answer: '拿到了模拟结果' };
    },
    { mcpStore },
  );
  const job = await f.send({ external: true, limit: 2 });
  const approve = await f.pending(job);
  assert.equal(events.length, 0);
  await assert.rejects(f.request({ ...approve, challenge: 'stale', allow: true }), /失效/);
  assert.equal(events.length, 0);
  await f.request({ ...approve, allow: true, arguments: { query: 'fake' } });
  const done = await f.done(job);
  assert.equal(done.status, 'completed', done.issue);
  assert.deepEqual(
    events.map((e) => e.method),
    ['initialize', 'notifications/initialized', 'tools/call'],
  );
  assert.deepEqual(events.at(-1).params.arguments, { query: '观测站' });
  assert.equal(done.extensionsLog[0].status, 'received');
  assert.doesNotMatch(JSON.stringify(done), /not-a-real-key/);
  await assert.rejects(f.request({ ...approve, allow: true }));
});
test('MCP is off by default, reject, changed server and stop all prevent transmission', async (t) => {
  const mcpStore = endpoint('https://example.invalid/mcp');
  let count = 0;
  const f = await setup(t, () => answer(externalTool), {
    mcpStore,
    callMcp: async () => {
      count++;
    },
  });
  await f.done(await f.send({ limit: 1 }));
  const a = await f.send({ limit: 1, external: true });
  await f.request({ ...(await f.pending(a)), allow: false });
  assert.equal((await f.done(a)).extensionsLog[0].status, 'declined');
  const b = await f.send({ limit: 1, external: true });
  const approve = await f.pending(b);
  mcpStore.revision++;
  await f.request({ ...approve, allow: true });
  assert.match((await f.done(b)).steps.at(-1).detail, /变化/);
  const c = await f.send({ limit: 1, external: true });
  await f.pending(c);
  const stopped = await f.request({ verb: 'stop', id: c.id });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.pending, undefined);
  assert.equal(count, 0);
});
test('an ambiguous external operation stops and cannot be replayed on resume', async (t) => {
  const mcpStore = endpoint('https://example.invalid/mcp');
  let count = 0;
  const f = await setup(t, () => answer(externalTool), {
    mcpStore,
    callMcp: async () => {
      count++;
      throw Error('connection lost');
    },
  });
  const a = await f.send({ limit: 3, external: true });
  await f.request({ ...(await f.pending(a)), allow: true });
  const job = await f.done(a);
  assert.equal(job.status, 'failed');
  assert.equal(job.unsafe, true);
  assert.match(job.issue, /回执不明/);
  await f.restart();
  await assert.rejects(f.send({ id: a.id, limit: 2 }), /不能继续/);
  assert.equal(count, 1);
});

test('native steering acknowledged in the same turn does not consume another grant', async (t) => {
  const started = Promise.withResolvers(),
    injected = Promise.withResolvers();
  const f = await setup(t, async ({ onReady, onProgress }) => {
    onProgress('正在读取最新反馈');
    onReady(async (message) => {
      injected.resolve(message);
    });
    started.resolve();
    const text = await injected.promise;
    await delay(10);
    return { answer: text };
  });
  const active = await f.send({ limit: 1 });
  await started.promise;
  await f.request({ verb: 'steer', id: active.id, text: '只返回简短答复' });
  const job = await f.done(active);
  assert.equal(job.answer, '只返回简短答复');
  assert.equal(job.calls.length, 1);
  assert.equal(job.steering[0].delivered, 'current');
  assert.ok(job.steps.some((s) => s.title === '进展'));
});

test('a late change to a managed task is delivered on the next request under the same budget', async (t) => {
  const started = Promise.withResolvers(),
    ready = Promise.withResolvers();
  const f = await setup(t, async ({ messages }, n) => {
    if (n === 1) {
      started.resolve();
      await ready.promise;
      return { answer: '第一版' };
    }
    assert.match(messages.at(-1).content, /改为一段话/);
    return { answer: '新版本' };
  });
  const active = await f.send({ limit: 2 });
  await started.promise;
  await f.request({ verb: 'steer', id: active.id, text: '改为一段话' });
  ready.resolve();
  const job = await f.done(active);
  assert.equal(job.answer, '新版本');
  assert.equal(job.calls.length, 2);
});

test('attachments are bound to the grant, never written to the source, and survive restart', async (t) => {
  const { digest } = await import('../lib/agentic/workspace/library.mjs');
  const bytes = Buffer.from('city\tcount\n湖区\t200');
  const attachments = [{ path: 'list.tsv', size: bytes.length, hash: digest(bytes) }];
  const upload = [bytes.toString('base64')];
  const name = 'attachment:list.tsv';
  const f = await setup(t, ({ messages }, n) => {
    if (n % 2) return { actions: [action('read', { path: name })] };
    assert.match(JSON.stringify(messages), /湖区/);
    return { answer: '有效数据' };
  });
  await assert.rejects(f.send({ attachments, upload: [Buffer.alloc(bytes.length).toString('base64')] }), /变化/);
  await assert.rejects(f.send({ attachments: [...attachments, ...attachments], upload }), /重复/);
  assert.equal(f.calls.length, 0);
  const first = await f.done(await f.send({ attachments, upload }));
  assert.equal(first.status, 'completed', first.issue);
  assert.equal(first.attachments.length, 1);
  assert.ok(!JSON.stringify(first).includes(upload[0]));
  await f.restart();
  const second = await f.done(await f.send());
  assert.equal(second.references[0].id, first.id);
  assert.equal(second.status, 'completed', second.issue);
  assert.deepEqual(await readdir(f.root), ['鸟类.csv']);
});

test('Office files have real ZIP packages and exact, independently readable text and numeric cells', async (t) => {
  const { wordText, zipEntries } = await import('../lib/agentic/workspace/office.mjs');
  const { parseWorkbook } = await import('../lib/agentic/workspace/tables.mjs');
  const f = await setup(t, () =>
    answer(
      action('write', { path: '简报.docx', content: '# 标题 & 符号\n## 数据\n原文 <中文>' }),
      action('write', {
        path: '数据.xlsx',
        cells: [
          ['标签', '数值'],
          ['=1+2', 2],
          ['乙', 3],
        ],
      }),
    ),
  );
  const turn = await f.done(
    await f.send({
      limit: 1,
      required: [
        { path: '数据.xlsx', rows: 3, sum: { column: '数值', value: 5 } },
        { path: '简报.docx', contains: '<中文>' },
      ],
    }),
  );
  assert.equal(turn.status, 'completed', turn.issue);
  const all = await f.request({ verb: 'export', id: turn.id });
  const zip = zipEntries(Buffer.from(all.content, 'base64'), () => true);
  assert.equal(wordText(zip.get('简报.docx')), '标题 & 符号\n数据\n原文 <中文>\n');
  assert.deepEqual(parseWorkbook(zip.get('数据.xlsx'))[0].rows, [
    ['标签', '数值'],
    ['=1+2', '2'],
    ['乙', '3'],
  ]);
  const xml = zipEntries(zip.get('数据.xlsx'), () => true)
    .get('xl/worksheets/sheet1.xml')
    .toString();
  assert.doesNotMatch(xml, /<f[> ]/u);
  assert.match(xml, /<v>3<\/v>/u);
});
test('only verified image copies may be previewed as binary attachments', async (t) => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const f = await setup(t, (_, n) =>
    n === 1
      ? answer(action('write', { path: 'fake.png', content: 'file.png' }))
      : answer(action('copyImage', { path: 'a.png', to: 'assets/one.png' })),
  );
  await writeFile(path.join(f.root, 'a.png'), png);
  const job = await f.done(await f.send({ limit: 2 }));
  assert.equal(job.status, 'completed', job.issue);
  assert.equal(job.files.length, 1);
  const preview = await f.request({ verb: 'artifact', id: job.id, fileId: job.files[0].id });
  assert.equal(preview.url, 'data:image/png;base64,' + png.toString('base64'));
});

test(
  'real offline exhibition rejoins the same session after a person chooses a candidate, without a model restart',
  { skip: process.platform !== 'win32', timeout: 85000 },
  async (t) => {
    const { createWorkspaceHub } = await import('../lib/agentic/workspace/hub.mjs');
    const base = await mkdtemp(path.join(os.tmpdir(), 'tf-editor-offline-'));
    const workroom = createWorkspaceHub({ base });
    t.after(async () => {
      await workroom.close();
      await rm(base, { recursive: true, force: true, maxRetries: 4 });
    });
    const f = await setup(
      t,
      () => answer(action('publication', { format: 'reader', request: '做一份随笔阅读作品', compare: true })),
      { workroom },
    );
    await writeFile(path.join(f.root, '随笔.txt'), '2019 年初的雨水。\n2023 年返乡。');
    const job = await f.done(await f.send({ limit: 1 }));
    assert.equal(job.status, 'approval', JSON.stringify(job.steps));
    assert.equal(job.publication.status, 'waiting');
    const runId = job.publication.id;
    const get = (action) => workroom.dispatch(f.root, { runId, ...action });
    const before = await get({ verb: 'status' });
    const choice = before.tasks.find((t) => t.id === 'choice');
    assert.ok(choice.challenge);
    const unchanged = await f.request({ verb: 'sync', id: job.id });
    assert.equal(unchanged.status, 'approval');
    const detached = await f.request({ verb: 'sync', id: job.id }, '');
    assert.equal(detached.disconnected, true);
    await get({
      verb: 'approve',
      ticket: 'choice',
      challenge: choice.challenge.id,
      edition: 'A',
      revision: before.revision,
      confirmed: true,
    });
    let after;
    for (let n = 0; n < 180; n++) {
      await delay(250);
      after = await f.request({ verb: 'sync', id: job.id });
      if (after.status !== 'approval' || after.publication.status === 'failed') break;
    }
    assert.equal(
      after.status,
      'completed',
      JSON.stringify({ publication: after.publication, issue: after.issue }),
    );
    assert.match(after.publication.hash, /^[0-9a-f]{64}$/u);
    assert.equal(after.publication.version, 1);
    assert.equal(f.calls.length, 1);
    assert.equal((await get({ verb: 'status' })).calls.length, 0);
  },
);

test('independent parallel proposals can use the same name, only the explicitly adopted bytes become deliverable', async (t) => {
  const f = await setup(t, async ({ agent, invoke, messages }, n) => {
    if (n === 1)
      return {
        actions: [
          action('delegate', {
            tasks: ['A', 'B'].map((name) => ({
              name,
              goal: '写候选方案',
              role: 'planning',
              outputs: ['summary.md'],
              calls: 1,
            })),
          }),
        ],
      };
    if (agent.depth) {
      const steps = await invoke([
        action('write', { path: 'summary.md', content: 'analysis ' + agent.name }),
        action('read', { path: '@/summary.md' }),
      ]);
      assert.ok(steps[1].result.includes('analysis ' + agent.name), JSON.stringify(steps));
      return { answer: agent.name + ' 准备完毕' };
    }
    assert.match(JSON.stringify(messages), /analysis|准备完毕/);
    return answer(action('candidate', { workerId: 2, path: 'summary.md' }), action('adopt', { workerId: 2 }));
  });
  const job = await f.done(
    await f.send({
      limit: 4,
      workers: true,
      contribute: true,
      required: [{ path: 'summary.md', contains: 'analysis' }],
    }),
  );
  assert.equal(job.status, 'completed', JSON.stringify(job.steps));
  assert.equal(job.calls.length, 4);
  assert.equal(job.files.length, 1);
  const [a, b] = job.workersLog;
  assert.notEqual(a.files[0].hash, b.files[0].hash);
  assert.equal(job.files[0].origin, b.files[0].id);
  assert.equal(job.files[0].hash, b.files[0].hash);
  assert.equal((await f.request({ verb: 'artifact', id: job.id, fileId: a.files[0].id })).text, 'analysis A');
  await assert.rejects(f.request({ verb: 'export', id: job.id, fileId: a.files[0].id }), /最终文件/);
  assert.equal(
    Buffer.from(
      (await f.request({ verb: 'export', id: job.id, fileId: job.files[0].id })).content,
      'base64',
    ).toString(),
    'analysis B',
  );
});
test('a worker cannot broaden its contract or escape an inherited numeric requirement', async (t) => {
  const f = await setup(t, async ({ agent }, n) => {
    if (n === 1)
      return {
        actions: [
          action('delegate', { tasks: [{ name: 'worker', goal: '交付数据', outputs: ['result.csv'], calls: 2 }] }),
        ],
      };
    if (agent.depth)
      return answer(
        action('write', { path: agent.used === 1 ? 'out-of-scope.csv' : 'result.csv', content: 'N\n0' }),
      );
    return answer(action('adopt', { workerId: 1 }));
  });
  const job = await f.done(
    await f.send({
      limit: 4,
      workers: true,
      contribute: true,
      required: [{ path: 'result.csv', sum: { column: 'N', value: 12 } }],
    }),
  );
  assert.notEqual(job.status, 'completed');
  assert.equal(job.workersLog[0].status, 'failed');
  assert.match(job.workersLog[0].answer, /实测合计 0/);
  assert.equal(job.files.length, 0);
  assert.ok(job.steps.some((s) => s.detail.includes('已声明')));
});
test('read-only workers, reviewers and subtask grants do not acquire candidate privileges', async (t) => {
  const f = await setup(t, ({ turn }) =>
    answer(
      action('delegate', {
        tasks: [
          {
            name: 'bad',
            goal: 'write',
            role: turn.contribute ? 'review' : 'spec',
            outputs: ['candidate.txt'],
            calls: 1,
          },
        ],
      }),
    ),
  );
  for (const flags of [
    { workers: true },
    { workers: true, contribute: true, readOnly: true },
    { workers: true, contribute: true },
  ]) {
    const job = await f.done(await f.send({ ...flags, limit: 1 }));
    assert.equal(job.calls.length, 1);
    assert.equal(job.workersLog.length, 0);
    assert.equal(job.files.length, 0);
    assert.match(job.steps[0].detail, /只读分析/);
  }
});

test(
  'a model cannot replace the user click check with a simple visibility check',
  { skip: process.platform !== 'win32', timeout: 42000 },
  async (t) => {
    const f = await setup(t, ({ messages }, n) => {
      if (n === 2) assert.match(JSON.stringify(messages), /点击前已可见/);
      const page =
        '<!doctype html><html lang="zh"><meta charset="utf-8"><body><button onclick="this.nextElementSibling.hidden=false">展开</button><p ' +
        (n === 1 ? '' : 'hidden') +
        '>登录成功</p></body></html>';
      return answer(
        action('write', { path: 'index.html', content: page }),
        action('browser', { path: 'index.html', steps: [{ text: '展开' }] }),
      );
    });
    const interaction = { click: '展开', appears: '登录成功' };
    const job = await f.done(await f.send({ limit: 2, required: [{ path: 'index.html', interaction }] }));
    assert.equal(job.status, 'completed', JSON.stringify(job.steps));
    assert.equal(job.files.at(-1).version, 2);
    assert.deepEqual(job.pages[0].rules, [interaction]);
    for (const screen of job.pages[0].checks) assert.match(screen.checked.join(' '), /新出现/);
    assert.deepEqual(
      job.pages[0].checks.map((c) => c.width),
      [1280, 390],
    );
  },
);

test('a past failed lookup can be explained without burning more requests, but missing deliverables still block', async (t) => {
  const f = await setup(t, ({ messages }) => {
    if (!JSON.parse(messages[1].content.split('\n').at(-1)).latest.length)
      return { actions: [action('read', { path: '缺失.md' })] };
    return { answer: '目录中没有该文件，请补充。' };
  });
  const basic = await f.done(await f.send({ readOnly: true }));
  assert.equal(basic.status, 'completed');
  assert.equal(basic.calls.length, 2);
  const blocked = await f.done(await f.send({ limit: 10, required: [{ path: '清点.md' }] }));
  assert.equal(blocked.status, 'failed', blocked.issue);
  assert.match(blocked.issue, /清点\.md/);
  assert.equal(blocked.calls.length, 4);
  await assert.rejects(f.request({ verb: 'export', id: blocked.id }), /凭据/);
});
test('a JSON matrix keeps numbers numeric and rejects booleans in a sum', async (t) => {
  const f = await setup(t, (_, n) =>
    answer(action('write', { path: 'grid.json', content: JSON.stringify([['数值'], [n === 1 ? true : 1], [3]]) })),
  );
  const result = await f.done(
    await f.send({ required: [{ path: 'grid.json', rows: 3, sum: { column: '数值', value: 4 } }] }),
  );
  assert.equal(result.status, 'completed', result.issue);
  assert.equal(result.files.length, 2);
  assert.ok(result.steps.some((s) => s.title === '验收未通过'));
});
test('preview URLs reject broken paths and other hosts without throwing into the browser route', async () => {
  const { previewAsset, previewUrl } = await import('../lib/agentic/assistant/browser.mjs');
  const files = new Map([['说明.html', Buffer.from('文档')]]);
  assert.equal(previewAsset(files, previewUrl('说明.html')).body.toString(), '文档');
  for (const address of [
    'invalid',
    'https://taskflow-preview.invalid/%',
    'https://invalid.example/说明.html',
    'https://name@taskflow-preview.invalid/说明.html',
  ])
    assert.equal(previewAsset(files, address), null);
});
