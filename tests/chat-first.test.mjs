import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import { createAgentDesk } from '../lib/agentic/assistant/hub.mjs';
import { digest } from '../lib/agentic/workspace/library.mjs';
import { decodeReply } from '../lib/agentic/assistant/protocol.mjs';

const receipt = { model: 'chat', inputTokens: 6, outputTokens: 2 };
async function session(t, fn, redact) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-quick-'));
  const folder = path.join(dir, 'source');
  await mkdir(folder);
  const binding = { executor: 'managed', model: 'chat', targetId: 'test', fingerprint: 'private-value' };
  const opts = {
    base: path.join(dir, 'state', 'assistant'),
    redact,
    bind: () => ({ lead: binding }),
    invoke: async (p) => {
      calls.push(p.messages);
      return { receipt, ...(await fn(p, calls.length)) };
    },
  };
  const calls = [];
  let desk = createAgentDesk(opts);
  const request = (a, root = folder) => desk.dispatch(root, { projectId: 'topic', ...a });
  const run = async (options = {}, root = folder) => {
    const data = { limit: 6, text: '整理一下', ...options };
    const { stamp } = await request({ ...data, verb: 'brief' }, root);
    const { id } = await request({ ...data, stamp, verb: 'estimate' }, root);
    const turn = await request({ ...data, stamp, verb: 'start', grant: id, confirmed: true }, root);
    for (let i = 0; i < 200; i++) {
      const state = await request({ verb: 'status', id: turn.id }, root);
      if (state.status !== 'running') return state;
      await delay(15);
    }
    throw Error('not finished');
  };
  const restart = async () => {
    await desk.close();
    desk = createAgentDesk(opts);
  };
  t.after(async () => {
    await desk.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { request, calls, run, folder, restart, binding };
}
const file = (name, body) => ({
  item: { path: name, size: Buffer.byteLength(body), hash: digest(body) },
  data: Buffer.from(body).toString('base64'),
});
test('chat preview is free, redacted, and cannot be spent on a different model, directory, input or policy', async (t) => {
  const f = await session(t, () => ({ content: '你好，我能帮你整理资料。' }));
  const a = { limit: 3, readOnly: true, compute: true };
  const q = await f.request({ ...a, projectId: '_new', verb: 'brief' });
  assert.equal(q.allowance, 3);
  assert.equal(q.targets[0].api, true);
  assert.doesNotMatch(JSON.stringify(q), /fingerprint|private-value/);
  assert.deepEqual(await f.request({ verb: 'history' }), []);
  const estimate = { ...a, verb: 'estimate', stamp: q.stamp, text: '你好' };
  await assert.rejects(f.request({ ...estimate, projectId: '_new' }), /保存会话/);
  for (const patch of [
    { limit: 4 },
    { compute: false },
    { readOnly: false },
    { attachments: [file('x.md', 'abc').item] },
    { runId: 'new' },
  ])
    await assert.rejects(f.request({ ...estimate, ...patch }), /已变化/);
  await assert.rejects(f.request(estimate, ''), /已变化/);
  f.binding.fingerprint = 'changed';
  await assert.rejects(f.request(estimate), /已变化/);
  f.binding.fingerprint = 'private-value';
  const { id } = await f.request(estimate);
  assert.equal(f.calls.length, 0);
  const start = { ...estimate, verb: 'start', grant: id };
  await assert.rejects(f.request(start), /确认/);
  await assert.rejects(f.request({ ...start, confirmed: true, text: '另一个问题' }), /确认/);
  const first = await f.request({ ...start, confirmed: true });
  await delay(40);
  assert.equal((await f.request({ id: first.id, verb: 'status' })).answer, '你好，我能帮你整理资料。');
  await assert.rejects(f.request({ ...start, confirmed: true }), /确认/);
  assert.equal(f.calls.length, 1);
});
test('ordinary chat resumes a managed clarification with its draft, original evidence and new attachment after restart', async (t) => {
  const f = await session(t, ({ messages }, n) => {
    if (n === 1)
      return {
        content: JSON.stringify({
          question: '标题用哪一个？',
          options: ['冬季', '冬季', '春季'],
          actions: [{ tool: 'write', path: 'sample.txt', content: '待定' }],
        }),
      };
    const text = JSON.stringify(messages);
    assert.match(text, /整理一下/);
    assert.match(text, /标题用哪一个/);
    assert.match(text, /春季/);
    if (n === 2)
      return {
        content: JSON.stringify({
          actions: [
            { tool: 'read', path: 'attachment:notes.txt' },
            { tool: 'read', path: '@/sample.txt' },
          ],
        }),
      };
    assert.match(text, /新说明/);
    assert.match(text, /待定/);
    return {
      content: JSON.stringify({
        actions: [{ tool: 'replace', path: '@/sample.txt', find: '待定', with: '春季' }],
        answer: '已更新',
      }),
    };
  });
  const first = await f.run({ limit: 3, required: [{ path: 'sample.txt', contains: '春季' }] });
  assert.equal(first.status, 'question', first.issue);
  assert.deepEqual(first.choices, ['冬季', '春季']);
  await f.restart();
  const attachment = file('notes.txt', '新说明');
  const args = { id: first.id, limit: 6, text: '春季', attachments: [attachment.item], upload: [attachment.data] };
  const q = await f.request({ ...args, verb: 'brief' });
  assert.equal(q.remaining, true);
  assert.equal(q.allowance, 2);
  const estimate = await f.request({ ...args, verb: 'estimate', stamp: q.stamp });
  await assert.rejects(
    f.request({ ...args, verb: 'start', stamp: q.stamp, grant: estimate.id, confirmed: true, text: '冬季' }),
    /确认/,
  );
  const done = await f.run(args);
  assert.equal(done.id, first.id);
  assert.equal(done.status, 'completed', done.issue);
  assert.equal(done.limit, 3);
  assert.equal(done.calls.length, 3);
  assert.equal(done.attachments.length, 1);
  assert.equal(done.clarifications[0].reply, '春季');
  assert.equal(done.files.at(-1).version, 2);
  assert.deepEqual(done.required, first.required);
  assert.equal((await f.request({ verb: 'history' })).length, 1);
  assert.equal(
    Buffer.from(
      (await f.request({ verb: 'export', id: done.id, fileId: done.files.at(-1).id })).content,
      'base64',
    ).toString(),
    '春季',
  );
});
test('native questions suspend the remaining actions, accept a newly chosen folder, and cannot grant more rights', async (t) => {
  const f = await session(t, async ({ invoke, messages }, n) => {
    if (n === 1) {
      const rows = await invoke([
        { tool: 'ask', question: '可以添加目录吗？', options: ['已添加'] },
        { tool: 'write', path: 'bad.md', content: 'bad' },
      ]);
      assert.equal(rows.length, 1);
      assert.equal((await invoke([{ tool: 'write', path: 'lost.md', content: 'late' }]))[0].ok, false);
      return { content: '', native: true };
    }
    assert.match(JSON.stringify(messages), /已添加/);
    assert.equal((await invoke([{ tool: 'read', path: '本周.txt' }]))[0].ok, true);
    return { content: '共 8 项', native: true };
  });
  const first = await f.run({ limit: 1, readOnly: true }, '');
  assert.equal(first.status, 'question', first.issue);
  assert.equal(first.answer, '可以添加目录吗？');
  assert.equal(first.files.length, 0);
  await writeFile(path.join(f.folder, '本周.txt'), '8');
  const args = { id: first.id, limit: 2, text: '已添加', readOnly: false, workers: true, compute: true };
  const q = await f.request({ ...args, verb: 'brief' });
  assert.equal(q.remaining, false);
  assert.equal(q.allowance, 2);
  assert.equal(q.readOnly, true);
  assert.equal(q.workers, false);
  assert.equal(q.compute, false);
  const done = await f.run(args);
  assert.equal(done.status, 'completed', done.issue);
  assert.equal(done.inputs.length, 1);
  assert.equal(done.calls.length, 2);
});
test('clarifying a task cannot switch existing directories or silently change locked user requirements', async (t) => {
  const f = await session(t, (_, n) => ({
    content: JSON.stringify(n === 1 ? { question: '什么格式？' } : { answer: '好了' }),
  }));
  const first = await f.run({ limit: 1, required: [{ path: 'must.txt' }] });
  await assert.rejects(f.request({ verb: 'brief', id: first.id, limit: 2 }, ''), /工作目录/);
  const done = await f.run({ id: first.id, text: 'txt', required: [], limit: 1 });
  assert.equal(done.status, 'failed', done.issue);
  assert.match(done.issue, /must.txt/);
  assert.equal(f.calls.length, 2);
});
test('plain chat text is accepted without treating a malformed tool action as a successful delivery', () => {
  assert.equal(decodeReply('可以直接问我。').answer, '可以直接问我。');
  const example = '文档里的 `示例` 如下。\n{"actions":[{"tool":"write","path":"fake.csv"}]}';
  assert.deepEqual(decodeReply(example), { answer: example, actions: [] });
  assert.equal(decodeReply('```json\n{"answer":"你好"}\n```').answer, '你好');
  assert.throws(() => decodeReply('{"actions":[{"tool":"write"'));
});

test('live text belongs only to its native turn, is scrubbed, and never becomes a stored answer', async (t) => {
  const ready = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const f = await session(
    t,
    async ({ onDelta, signal }) => {
      ready.resolve(onDelta);
      await Promise.race([
        finish.promise,
        new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
      ]);
      return { native: true, content: '正式答复。' };
    },
    (value) => (typeof value === 'string' ? value.replaceAll('secret-token', '[hidden]') : value),
  );
  const pending = f.run();
  const push = await ready.promise;
  try {
    const [row] = await f.request({ verb: 'history' });
    const status = () => f.request({ verb: 'status', id: row.id });
    push('a', '第一段。secret-to');
    assert.equal((await status()).partial, '第一段。');
    push('a', 'ken 结束。');
    assert.equal((await status()).partial, '第一段。[hidden] 结束。');
    push('b', '第二段。');
    assert.equal((await status()).partial, '第二段。');
    assert.equal((await f.request({ verb: 'history' }))[0].partial, undefined);
    await assert.rejects(f.request({ verb: 'status', id: row.id, projectId: 'unrelated' }));
  } finally {
    finish.resolve();
  }
  const result = await pending;
  push('b', '晚到的草稿');
  assert.equal(result.answer, '正式答复。');
  assert.equal((await f.request({ verb: 'status', id: result.id })).partial, undefined);
});
test('a repeated question spends remaining allowance and rejects a stale or double submission', async (t) => {
  const f = await session(t, ({ messages }, n) => {
    if (n === 3) {
      const data = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
      assert.deepEqual(
        data.clarifications.map((row) => row.reply),
        ['左', '蓝'],
      );
      return { content: '左边和蓝色。' };
    }
    return { content: JSON.stringify({ question: n === 1 ? '哪一边？' : '什么颜色？' }) };
  });
  const first = await f.run({ limit: 3 });
  const answer = { id: first.id, text: '左', limit: 20 };
  const brief = await f.request({ ...answer, verb: 'brief' });
  assert.equal(brief.allowance, 2);
  const second = await f.run(answer);
  assert.equal(second.status, 'question');
  await assert.rejects(f.request({ ...answer, stamp: brief.stamp, verb: 'estimate' }), /已变化/);
  const [left, same] = await Promise.all([1, 2].map(() => f.request({ ...answer, verb: 'brief' })));
  assert.deepEqual(left, same);
  assert.equal(left.allowance, 1);
  const done = await f.run({ ...answer, text: '蓝' });
  assert.equal(done.status, 'completed', done.issue);
  assert.equal(done.id, first.id);
  assert.equal(done.calls.length, 3);
  assert.equal(done.limit, 3);
  assert.equal((await f.request({ verb: 'history' })).length, 1);
  await assert.rejects(f.request({ ...answer, verb: 'estimate' }), /任务状态/);
  assert.equal(f.calls.length, 3);
});

test('conversation can attach a first folder after ordinary chat without importing another scope', async (t) => {
  const f = await session(t, ({ messages }, n) => {
    const data = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
    if (n === 1) return { content: '你好。' };
    if (n === 2) {
      assert.equal(data.history.length, 1);
      return { content: JSON.stringify({ question: '请选择要分析的文件夹。' }) };
    }
    assert.equal(data.directory.connected, true);
    assert.equal(data.history.length, 0);
    assert.equal(data.clarifications.at(-1).reply, '已经打开');
    return { content: '已收到目录。' };
  });
  assert.equal((await f.run({ text: '你好' }, '')).status, 'completed');
  const ask = await f.run({ text: '看看我的文件夹' }, '');
  assert.equal(ask.status, 'question');
  const resumed = await f.run({ id: ask.id, text: '已经打开' });
  assert.equal(resumed.status, 'completed', resumed.issue);
  assert.equal(resumed.id, ask.id);
  assert.equal(resumed.calls.length, 2);
});

test('a question with a staged file cannot silently take a new directory', async (t) => {
  const f = await session(t, () => ({
    content: JSON.stringify({
      actions: [{ tool: 'write', path: '草稿.md', content: '未完成' }],
      question: '有补充吗？',
    }),
  }));
  const ask = await f.run({ text: '做个草稿' }, '');
  assert.equal(ask.files.length, 1);
  assert.equal(ask.status, 'question');
  await assert.rejects(f.request({ verb: 'brief', id: ask.id, limit: 3 }), /工作目录/);
  assert.equal(f.calls.length, 1);
});
