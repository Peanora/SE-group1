import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import { createWorkspaceHub } from '../lib/agentic/workspace/hub.mjs';
import { checkLinks, textLinks, comparisons } from '../lib/agentic/workspace/insights.mjs';
import { parseOutcome } from '../lib/agentic/workspace/agents.mjs';
import { inventory, digest } from '../lib/agentic/workspace/library.mjs';
import { zipEntries } from '../lib/agentic/workspace/office.mjs';
import { joinMaterials } from '../lib/agentic/workspace/analysis.mjs';
import { selectAnalyses } from '../lib/agentic/workspace/workers.mjs';

const edge = { skip: process.platform !== 'win32' && '离线包回放需要本机 Edge' };
const pending = new Set(['running', 'stopping', 'pausing']);
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const file = 'orders.csv';
const lines =
  'title,category,date,value,cost,notes,secret\n包A,a,2024-01-01,3,61.25,可追溯甲,hidden-alpha\n包B,b,2023-04-03,12,100,材料外包装,hidden-beta\n包C,a,2024-02-01,7,-45,可追溯乙,hidden-gamma';
function models(handle) {
  return {
    selectSteps: (selection, ids) =>
      Object.fromEntries(
        ids.map((id) => [
          id,
          { targetId: 'fixture', model: 'test-' + id, executor: selection?.executor || 'managed' },
        ]),
      ),
    resolve: (role, config, run, { nodeId }) => ({
      nativeAgent: config.nodes[nodeId].executor === 'native',
      chat: async (opts) => handle({ nodeId, role, run, config, ...opts }),
    }),
  };
}
function answer(value) {
  return {
    content: JSON.stringify(value),
    receipt: { model: 'fixture', transportAttempts: 1, inputTokens: 5, outputTokens: 10 },
  };
}

async function setup(t, files = { [file]: lines }, workflows = null) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-evidence-'));
  const root = path.join(dir, 'inputs'),
    base = path.join(dir, 'store');
  await mkdir(root);
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(root, name), content);
  let hub = createWorkspaceHub({ base, workflows });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const dispatch = (verb, opts = {}) => hub.dispatch(root, { verb, ...opts });
  const reload = async () => {
    await hub.close();
    hub = createWorkspaceHub({ base, workflows });
  };
  const scan = await dispatch('scan');
  const start = (overrides = {}) =>
    dispatch('start', { request: '分析并整理资料', source: scan.digest, ...overrides });
  const status = (id) => dispatch('status', { runId: id });
  async function wait(job, until = (j) => !pending.has(j.status)) {
    const expires = Date.now() + 60000;
    while (!until(job) && Date.now() < expires) {
      await delay(35);
      job = await status(job.id);
    }
    assert.ok(until(job), JSON.stringify(job.events.slice(-3)));
    return job;
  }
  const next = (verb, j, params = {}) => dispatch(verb, { runId: j.id, revision: j.revision, ...params });
  return {
    dir,
    root,
    base,
    scan,
    dispatch,
    reload,
    start,
    status,
    wait,
    next,
    external: (r, a) => hub.dispatch(r, a),
  };
}

function succeeded(job) {
  assert.equal(job.status, 'completed', JSON.stringify(job.events.slice(-3)));
  assert.ok(job.tasks.every((t) => t.status === 'completed' && t.evidence?.digest.length === 64));
}

test('node selection preserves requested checks and drops unavailable or unnecessary work', () => {
  const all = ['numbers', 'timeline', 'links'];
  const plan = { format: 'gallery', analyses: ['links'] };
  assert.deepEqual(selectAnalyses(plan, all, '按年代看'), ['timeline', 'links']);
  assert.deepEqual(selectAnalyses(plan, ['numbers'], '按年份查看'), []);
  assert.deepEqual(selectAnalyses({ ...plan, format: 'report' }, all, '整理'), ['numbers', 'links']);
  assert.deepEqual(selectAnalyses({ format: 'gallery' }, all, '按年份查看'), ['timeline', 'links']);
});

test('a standalone brief is readable, while its example dates stay outside a collection', edge, async (t) => {
  const standalone = await setup(t, { '说明.md': '1993 年的说明\n第二行正文' });
  const reader = await standalone.wait(await standalone.start());
  succeeded(reader);
  assert.equal(reader.statistics.rows, 2);
  const folder = await setup(t, { '说明.md': '1993 年的说明', [file]: lines });
  const report = await folder.wait(await folder.start());
  succeeded(report);
  assert.equal(report.statistics.rows, 3);
  assert.equal(report.route.profile.years, 2);
});

test('if every picture is disputed, keep the approval open until a usable source is chosen', edge, async (t) => {
  const ctx = await setup(t, { '山水.png': png, '树木.png': png });
  const j = await ctx.wait(await ctx.start());
  assert.equal(j.status, 'waiting');
  const gate = j.tasks.find((t) => t.status === 'waiting');
  const approve = { ticket: 'resolve', challenge: gate.challenge.id, confirmed: true };
  await assert.rejects(ctx.next('approve', j, approve), /至少/);
  const [item] = await ctx.dispatch('conflicts', { runId: j.id });
  const final = await ctx.wait(
    await ctx.next('approve', j, { ...approve, resolutions: { [item.id]: item.choices[0].id } }),
  );
  succeeded(final);
  assert.equal(final.statistics.images, 1);
});

test('preflight exposes only bound model identities, supports per-role native and API and rejects provider drift', () => {
  let endpoint = 'https://example.invalid/v1';
  const registry = {
    view: () => [
      { id: 'codex-local', configured: true, role: true, defaultModel: 'demo', supportedEfforts: ['high'] },
    ],
  };
  const settings = { resolveProvider: (id) => ({ baseUrl: endpoint, apiKey: 'invisible', model: 'api-' + id }) };
  const workflows = createDesktopWorkflows(registry, settings);
  const nodes = workflows.selectSteps(
    {
      targetId: 'foo',
      overrides: { planning: { targetId: 'codex-local', executor: 'native', reasoningEffort: 'high' } },
    },
    ['planning', 'spec'],
  );
  assert.deepEqual(nodes.planning, {
    targetId: 'codex-local',
    executor: 'native',
    model: 'demo',
    reasoningEffort: 'high',
  });
  assert.equal(nodes.spec.model, 'api-foo');
  assert.doesNotMatch(JSON.stringify(nodes), /invisible|example\.invalid/u);
  endpoint = 'https://changed.invalid/v1';
  assert.throws(() => workflows.resolve('spec', { nodes }, {}, { nodeId: 'spec' }), /已变更/);
});

test('real HTTP adapter treats a transient error as a spent role slot, no unapproved retry', async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let payload = '';
    for await (const bytes of req) payload += bytes;
    requests.push({ url: req.url, body: JSON.parse(payload) });
    if (requests.length === 1) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: { message: 'fixture unavailable' } }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      const content = JSON.stringify({ format: 'reader', focus: '核对原文' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 42, completion_tokens: 10 },
        }),
      );
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const settings = {
    resolveProvider: () => ({
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      model: 'test',
      apiKey: 'offline-test-key',
    }),
  };
  const workflows = createDesktopWorkflows({ view: () => [] }, settings);
  const ctx = await setup(t, { '说明.md': '未收到 missing.doc。', 'notes.txt': '日记片段。' }, workflows);
  let j = await ctx.wait(
    await ctx.start({ modelRoles: ['plan'], selection: { targetId: 'local-stub' }, confirmed: true }),
  );
  assert.equal(j.status, 'failed');
  assert.equal(j.calls[0].attempts, 1);
  assert.equal(requests.length, 1);
  await assert.rejects(ctx.next('retry', j, { ticket: 'plan', confirmed: true, grant: 2 }), /单独确认/);
  assert.equal(requests.length, 1);
  j = await ctx.wait(await ctx.next('retry', j, { ticket: 'plan', confirmed: true, grant: 1 }));
  assert.equal(j.status, 'waiting');
  assert.equal(j.calls.length, 2);
  assert.equal(j.calls[1].outputTokens, 10);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.doesNotMatch(JSON.stringify(j), /offline-test-key/);
});

test(
  'a concrete review rejection sends the plan back to editing and cannot be cleared by a local no-op',
  edge,
  async (t) => {
    const ctx = await setup(
      t,
      { 'guide.txt': '一次观察。' },
      models(() => answer({ approved: false, reason: '修改题名' })),
    );
    let j = await ctx.wait(await ctx.start({ modelRoles: ['review'], confirmed: true }));
    assert.equal(j.status, 'failed');
    assert.equal(j.versions.length, 0);
    assert.equal(j.tasks.find((t) => t.id === 'review').recommended, 'editor');
    await assert.rejects(ctx.next('retry', j, { ticket: 'review', local: true }), /已经|已被退回/);
    j = await ctx.wait(await ctx.next('retry', j, { ticket: 'editor', local: true }));
    assert.equal(j.status, 'failed');
    assert.equal(j.calls.length, 1);
    assert.equal(j.versions.length, 0);
    j = await ctx.wait(await ctx.next('retry', j, { ticket: 'editor', title: '观察记录', local: true }));
    succeeded(j);
    assert.equal(j.calls.length, 1);
    assert.equal(j.versions[0].title, '观察记录');
    assert.equal(j.tasks.find((t) => t.id === 'verify').attempt, 3);
  },
);

test('source selection is owner-bound, requires explicit usage approval and invalidates a changed inventory', async (t) => {
  const ctx = await setup(t);
  const { scan, start, dispatch, external, base, root } = ctx;
  await assert.rejects(start({ modelRoles: ['plan'] }), /确认/);
  await assert.rejects(start({ modelRoles: ['unknown'], confirmed: true }), /角色/);
  await assert.rejects(dispatch('read', { fileId: 'no', source: scan.digest }), /不在/);
  const data = await dispatch('read', { fileId: scan.entries[0].id, source: scan.digest });
  assert.equal(data.sheets[0].rows[0].number, 2);
  await assert.rejects(external(base, { verb: 'scan' }), /重叠/);
  await writeFile(path.join(root, file), lines + '\n包D,c,2023,1,1,extra,x');
  await assert.rejects(start(), /变化/);
  assert.deepEqual(await dispatch('list'), []);
});

test('approval ties the exact conflict choice to the job, source, revision and approval id', async (t) => {
  const ctx = await setup(t, { '晨.png': png, '暮.png': png, '日期.csv': '名称,日期,图片\n晨,2020,晨.png' });
  let j = await ctx.wait(await ctx.start());
  assert.equal(j.status, 'waiting');
  const gate = j.tasks.find((t) => t.id === 'resolve');
  assert.equal(j.statistics.images, 0);
  const [conflict] = await ctx.next('conflicts', j);
  const args = { confirmed: true, ticket: 'resolve', challenge: gate.challenge.id };
  await assert.rejects(ctx.next('approve', j, { ...args, revision: 0 }), /新进展/);
  await assert.rejects(ctx.next('approve', j, { ...args, challenge: 'old' }), /审批/);
  await assert.rejects(ctx.next('approve', j, { ...args, resolutions: { [conflict.id]: 'unknown' } }), /归属/);
  await ctx.reload();
  assert.equal((await ctx.status(j.id)).revision, j.revision);
  const second = path.join(ctx.dir, 'other');
  await mkdir(second);
  await assert.rejects(ctx.external(second, { verb: 'status', runId: j.id }), /本目录/);
  await writeFile(path.join(ctx.root, '变更.txt'), 'added');
  await assert.rejects(ctx.next('approve', j, args), /原始资料/);
  j = await ctx.next('stop', j);
  assert.equal(j.status, 'stopped');
  await assert.rejects(ctx.next('resume', j), /不能继续/);
});

test('stopping a running batch revokes native work and never dispatches the next agent', async (t) => {
  const calls = [];
  const ctx = await setup(
    t,
    undefined,
    models(async (o) => {
      calls.push(o.nodeId);
      return new Promise((_, reject) =>
        o.signal.addEventListener('abort', () => reject(Error('stopped')), { once: true }),
      );
    }),
  );
  let j = await ctx.start({ modelRoles: ['plan', 'editor'], confirmed: true });
  j = await ctx.wait(j, (v) => v.calls.length === 1);
  await assert.rejects(ctx.start(), /已有/);
  j = await ctx.wait(await ctx.next('stop', j));
  assert.equal(j.status, 'stopped');
  assert.deepEqual(calls, ['planning']);
  assert.equal(j.calls[0].unknown, true);
  assert.equal(j.versions.length, 0);
});

test('restart keeps checkpoints and unknown usage, requires a new grant for interrupted requests', async (t) => {
  const ctx = await setup(
    t,
    undefined,
    models(
      (o) => new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(Error('interrupted')))),
    ),
  );
  const started = await ctx.wait(
    await ctx.start({ modelRoles: ['plan'], confirmed: true }),
    (j) => j.calls.length === 1,
  );
  await ctx.reload();
  const job = await ctx.status(started.id);
  assert.equal(job.status, 'interrupted');
  assert.equal(job.calls.length, 1);
  assert.equal(job.calls[0].unknown, true);
  const impact = await ctx.next('impact', job);
  assert.equal(impact.grant, 1);
  await assert.rejects(ctx.next('resume', job), /单独确认/);
  assert.equal((await ctx.status(started.id)).revision, job.revision);
});

test('a controlled worker cannot invent citations or substitute unrelated test decisions', () => {
  const records = [{ id: '1', quote: '为张生作《秋色图》。', title: '秋色图', person: '', place: '' }];
  const links = textLinks(records);
  assert.ok(checkLinks(links, records) > 0);
  assert.throws(() => checkLinks({ ...links, people: [{ value: '不存在', refs: ['1'] }] }, records), /无法定位/);
  const read = (raw) => parseOutcome('research', JSON.stringify(raw), {}, { records });
  assert.throws(() => read({ items: [{ id: '2' }] }), /不存在/);
  assert.throws(() => read({ items: [{ id: '1', place: '汉口' }] }), /原文/);
  assert.throws(() => parseOutcome('review', '{"approved":"yes"}'), /结论/);
  assert.throws(
    () => parseOutcome('editor', '{"order":["1"],"theme":"bad","title":"x","intro":"y"}', {}, { records }),
    /配色/,
  );
  const data = joinMaterials({
    tables: [
      {
        path: 'x',
        fileId: 'x',
        name: '',
        columns: ['group', 'amount'],
        rows: [
          { number: 3, cells: ['组一', '2'] },
          { number: 5, cells: ['组二', '6'] },
        ],
      },
    ],
  });
  assert.equal(comparisons(data.tables)[0].total, 8);
  data.tables[0].metrics[0].total = 9;
  assert.throws(() => comparisons(data.tables), /对账/);
});

test(
  'failed role is not auto-retried, local repair invalidates only downstream proofs, previous ZIP remains usable',
  edge,
  async (t) => {
    const calls = [];
    const ctx = await setup(
      t,
      undefined,
      models((o) => {
        calls.push(o.nodeId);
        assert.equal(o.transportRetry, false);
        return answer({ theme: 'made-up' });
      }),
    );
    let j = await ctx.wait(await ctx.start({ confirmed: true, modelRoles: ['design', 'editor'] }));
    assert.equal(j.status, 'failed');
    assert.deepEqual(calls, ['design_review']);
    const base = j.tasks.find((t) => t.id === 'join').evidence;
    assert.equal(j.tasks.find((t) => t.id === 'design').attempt, 1);
    assert.equal(j.versions.length, 0);
    const impact = await ctx.next('impact', j, { ticket: 'design' });
    assert.equal(impact.grant, 1);
    await assert.rejects(ctx.next('retry', j, { ticket: 'design' }), /确认/);
    j = await ctx.wait(await ctx.next('retry', j, { ticket: 'design', local: true }));
    succeeded(j);
    assert.equal(j.route.format, 'report');
    assert.deepEqual(j.tasks.find((t) => t.id === 'join').evidence, base);
    assert.equal(j.versions.length, 1);
    const old = await ctx.next('export', j, { version: 1 });
    const bytes = await readFile(old);
    assert.equal(digest(bytes), j.versions[0].hash);
    const archive = zipEntries(bytes, () => true);
    const content = JSON.parse(archive.get('data/records.json'));
    assert.deepEqual(
      content.charts.find((c) => c.metric === 'value').items.map((v) => v.sum),
      [12, 10],
    );
    assert.doesNotMatch(JSON.stringify(content), /hidden-alpha/);
    assert.equal(JSON.parse(archive.get('核验.json')).runId, j.id);
    const after = await ctx.next('retry', j, { ticket: 'editor', title: '仅修订标题' });
    assert.equal(await ctx.next('export', after, { version: 1 }), old);
    j = await ctx.wait(after);
    succeeded(j);
    assert.deepEqual(calls, ['design_review']);
    assert.equal(j.versions[1].title, '仅修订标题');
    assert.equal(j.tasks.find((t) => t.id === 'curate').attempt, 1);
    assert.equal(j.tasks.find((t) => t.id === 'verify').attempt, 2);
    assert.equal(j.versions[0].hash, digest(await readFile(old)));
    await assert.rejects(ctx.next('stop', j), /结束/);
    const current = await ctx.next('export', j, { version: 2 });
    await writeFile(current, 'tampered');
    await assert.rejects(ctx.next('export', j, { version: 2 }), /变化/);
  },
);

test(
  'native editor imports exactly one declared file; managed roles use redacted samples with isolated role state',
  edge,
  async (t) => {
    const seen = [];
    const ctx = await setup(
      t,
      undefined,
      models(async (o) => {
        seen.push(o.nodeId);
        const payload = JSON.parse(o.messages[1].content);
        assert.doesNotMatch(JSON.stringify(payload), /hidden-alpha/);
        if (o.nodeId === 'planning') return answer({ format: 'report', focus: '核验订单' });
        if (o.nodeId === 'spec') return answer({ items: [{ id: payload.examples[0].id }], note: '首条' });
        if (o.nodeId === 'design_review')
          return answer({ theme: 'jade', lead: '测试素材', rationale: '按组浏览' });
        if (o.nodeId === 'review') return answer({ approved: true, reason: '实测和来源一致' });
        const { nativeTask } = o;
        assert.deepEqual(nativeTask.writePaths, ['src/edition.json']);
        assert.equal(nativeTask.canWrite('../bad'), false);
        assert.ok(!nativeTask.workspace.startsWith(ctx.root));
        return {
          ...answer({}),
          changes: [
            {
              path: nativeTask.writePaths[0],
              content: JSON.stringify({
                title: '账单',
                theme: 'cobalt',
                intro: '指标对比',
                order: [payload.research.items[0].id],
              }),
            },
          ],
        };
      }),
    );
    const config = {
      selection: { executor: 'native' },
      modelRoles: ['plan', 'research', 'design', 'editor', 'review'],
    };
    const plan = await ctx.dispatch('estimate', config);
    await assert.rejects(ctx.start({ ...config, estimate: 'old', confirmed: true }), /绑定/);
    let j = await ctx.start({ ...config, estimate: plan.estimate, confirmed: true });
    j = await ctx.wait(j);
    succeeded(j);
    assert.deepEqual(seen.sort(), ['coding', 'design_review', 'planning', 'review', 'spec']);
    assert.ok(j.calls.every((c) => c.inputTokens === 5 && c.outputTokens === 10 && c.attempts === 1));
    assert.equal(j.versions[0].title, '账单');
    assert.match(await ctx.next('thumbnail', j, { version: 1 }), /^data:image\/png/);
    assert.equal((await inventory(ctx.root)).digest, ctx.scan.digest);
  },
);

test('candidate tampering fails closed, corrected branch only is rebuilt with fresh approval', edge, async (t) => {
  const ctx = await setup(t, { '随笔.txt': '2021 初次校对\n2024 继续校对，收到一份新材料。' });
  const j = await ctx.wait(await ctx.start({ explore: true }));
  assert.equal(j.status, 'waiting');
  assert.equal(j.route.format, 'reader');
  const gate = j.tasks.find((t) => t.id === 'choice');
  const approval = { ticket: 'choice', confirmed: true, challenge: gate.challenge.id, edition: 'A' };
  await assert.rejects(ctx.next('approve', j, { ...approval, edition: 'missing' }), /候选/);
  await assert.rejects(ctx.next('export', j, { version: 1 }), /不存在/);
  const index = await ctx.next('preview', j, { edition: 'A' });
  await writeFile(index, 'changed');
  await assert.rejects(ctx.next('preview', j, { edition: 'A' }), /变化|一致/);
  const failed = await ctx.wait(await ctx.next('approve', j, approval));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.versions.length, 0);
  const fixing = await ctx.wait(await ctx.next('retry', failed, { ticket: 'build_a' }));
  assert.equal(fixing.status, 'waiting');
  assert.equal(fixing.tasks.find((t) => t.id === 'build_b').attempt, 1);
  assert.equal(fixing.tasks.find((t) => t.id === 'build_a').attempt, 2);
  await assert.rejects(ctx.next('approve', fixing, approval), /审批/);
  const done = await ctx.wait(
    await ctx.next('approve', fixing, {
      ...approval,
      challenge: fixing.tasks.find((t) => t.id === 'choice').challenge.id,
    }),
  );
  succeeded(done);
});

test('corrupt stored node proof cannot be consumed after restart', async (t) => {
  const ctx = await setup(t, { '原料.md': '需要原件 missing.doc 和过往材料。', '笔记.txt': '一段原文' });
  const j = await ctx.wait(await ctx.start());
  assert.equal(j.status, 'waiting');
  const db = new DatabaseSync(path.join(ctx.base, 'tickets.sqlite'));
  try {
    db.prepare("DELETE FROM outcomes WHERE node='join' AND run=?").run(j.id);
  } finally {
    db.close();
  }
  await ctx.reload();
  await assert.rejects(ctx.next('outcome', j, { ticket: 'join' }), /缺少/);
  const gate = j.tasks.find((t) => t.id === 'resolve');
  await assert.rejects(
    ctx.next('approve', j, { ticket: 'resolve', challenge: gate.challenge.id, confirmed: true }),
    /缺少/,
  );
});

test('unknown columns can be mapped without leaks, regardless of field order; never infer notes from logs', async (t) => {
  const fields = ['cost', 'Groupe', 'Activité', 'Jour', 'Texte', 'token', 'error_message'];
  const body = Array.from({ length: 8 }, (_, n) => [
    String(n + 1),
    n % 2 ? 'Nord' : 'Sud',
    '场次' + n,
    '2024-01-0' + (n + 1),
    '介绍' + n,
    'hidden-key',
    '错误信息'.repeat(25) + n,
  ]);
  const csv = [fields, ...body].map((r) => r.join(',')).join('\n');
  const ctx = await setup(t, { 'ops.csv': csv });
  const fileId = ctx.scan.entries[0].id;
  const form = {
    fileId,
    sheet: '',
    fields: { title: 'Activité', year: 'Jour', category: 'Groupe', quote: 'Texte' },
  };
  const sample = await ctx.dispatch('read', { source: ctx.scan.digest, fileId });
  const first = sample.sheets[0];
  assert.equal(first.suggested.category, 'Groupe');
  assert.equal(first.suggested.year, 'Jour');
  assert.notEqual(first.suggested.quote, 'error_message');
  assert.ok(!first.publicColumns.includes('token'));
  await assert.rejects(ctx.start({ mappings: [{ ...form, fields: { title: 'token' } }] }), /敏感列/);
  await assert.rejects(ctx.start({ mappings: [{ ...form, fields: { event: 'missing' } }] }), /字段/);
  await assert.rejects(ctx.start({ mappings: [form, form] }), /重复/);
  assert.equal((await ctx.dispatch('list')).length, 0);
  for (let n = 0; n < fields.length; n++) {
    const shuffle = (row) => [...row.slice(n), ...row.slice(0, n)];
    const table = {
      name: '',
      fileId,
      path: 'ops.csv',
      columns: shuffle(fields),
      rows: body.map((r, i) => ({ number: i + 2, cells: shuffle(r) })),
    };
    const data = joinMaterials({ tables: [table], mappings: [form] });
    assert.equal(data.records[0].title, '场次0');
    assert.equal(data.records[1].quote, '介绍1');
    assert.equal(data.records[1].year, 2024);
    assert.equal(data.records[0].category, 'Sud');
    assert.deepEqual(
      comparisons(data.tables)[0].items.map((g) => g.sum),
      [20, 16],
    );
  }
});

test('pause drains the current wave and persists work for a no-cost local resume', async (t) => {
  const release = Promise.withResolvers();
  const ctx = await setup(
    t,
    { '数据.txt': '可读正文。', '任务.md': '参照缺失稿件 absent.doc。' },
    models(() => release.promise),
  );
  let j = await ctx.start({ modelRoles: ['plan', 'review'], confirmed: true, serial: true });
  j = await ctx.wait(j, (v) => v.calls.length === 1);
  j = await ctx.next('pause', j);
  assert.equal(j.status, 'pausing');
  release.resolve(answer({ format: 'reader', focus: '整理文字' }));
  j = await ctx.wait(j);
  assert.equal(j.status, 'paused');
  assert.equal(j.calls.length, 1);
  const plan = j.tasks.find((t) => t.id === 'plan').evidence.digest;
  await ctx.reload();
  j = await ctx.wait(await ctx.next('resume', j, { local: true }));
  assert.equal(j.status, 'waiting');
  assert.equal(j.tasks.find((t) => t.id === 'plan').evidence.digest, plan);
  assert.equal(j.calls.length, 1);
  assert.ok(j.events.some((e) => e.message.includes('不再发起模型请求')));
});
test(
  'a contrary catalogue note blocks auto cover selection and keeps the source note in the verified export',
  edge,
  async (t) => {
    const ctx = await setup(t, {
      'catalogue.csv': 'name,year,image,notes\nVega,2008,Cover.png,Disputed attribution\nAltair,2011,,Approved',
      'Cover.png': png,
    });
    const job = await ctx.wait(await ctx.start({ request: '请展览这些图片和原始记录。', isolate: true }));
    succeeded(job);
    const file = await ctx.dispatch('export', { runId: job.id, version: 1 });
    const entries = zipEntries(await readFile(file), () => true);
    assert.ok(![...entries.keys()].some((k) => k.startsWith('assets/')));
    const view = JSON.parse(entries.get('data/records.json'));
    assert.equal(view.records[0].notice.text, 'Disputed attribution');
    assert.equal(view.images.length, 0);
    assert.equal(view.records[0].image, null);
    assert.deepEqual(view.order, []);
    assert.ok(job.versions[0].replay.interactions.includes('待核标注与配图排除'));
  },
);
test('explicit acceptance thresholds fail before spending a role and cannot be lowered by a retry', async (t) => {
  let tries = 0;
  const ctx = await setup(
    t,
    undefined,
    models(() => {
      tries++;
      throw Error('unreachable');
    }),
  );
  for (const criteria of [
    { minRows: 0 },
    { bad: true },
    { source: '../a.txt' },
    { total: { column: 'secret', value: 5 } },
    { minQuotes: '1' },
  ]) {
    await assert.rejects(ctx.start({ criteria }));
  }
  const contract = {
    minRows: 4,
    minImages: 2,
    minQuotes: 3,
    source: 'missing.txt',
    total: { column: 'value', value: 24 },
  };
  let j = await ctx.wait(await ctx.start({ criteria: contract, confirmed: true, modelRoles: ['plan'] }));
  const check = (job) => job.tasks.find((t) => t.id === 'criteria');
  assert.equal(j.status, 'failed');
  assert.deepEqual(
    check(j)
      .checks.filter((v) => !v.passed)
      .map((v) => v.actual),
    [3, 0, '未进入记录或图像', 22],
  );
  assert.equal(j.calls.length, 0);
  assert.equal(j.versions.length, 0);
  await ctx.reload();
  j = await ctx.wait(await ctx.next('retry', j, { ticket: 'join', criteria: { minRows: 1 }, local: true }));
  assert.deepEqual(j.criteria, contract);
  assert.equal(check(j).attempt, 2);
  assert.equal(j.status, 'failed');
  assert.equal(tries, 0);
});
test(
  'human acceptance drives the plan, remains reproducible after export and overrides missing planner branches',
  edge,
  async (t) => {
    const ctx = await setup(
      t,
      undefined,
      models(() => answer({ format: 'gallery', analyses: [], focus: '不包含任何分析请求的方案' })),
    );
    const criteria = {
      minRows: 3,
      minQuotes: 3,
      timeline: true,
      groups: true,
      source: file,
      total: { column: 'value', value: 22 },
    };
    const j = await ctx.wait(await ctx.start({ criteria, confirmed: true, modelRoles: ['plan'] }));
    succeeded(j);
    assert.deepEqual(j.route.analyses, ['timeline', 'numbers']);
    const gate = j.tasks.find((t) => t.id === 'criteria');
    assert.ok(j.tasks.find((t) => t.id === 'plan').wave > gate.wave);
    const zip = await ctx.dispatch('export', { version: 1, runId: j.id });
    const files = zipEntries(await readFile(zip), () => true);
    const report = JSON.parse(files.get('核验.json'));
    assert.deepEqual(report.criteria, criteria);
    assert.equal(report.criteriaChecks.length, 6);
    assert.ok(report.criteriaChecks.every((r) => r.passed));
    assert.ok(report.checks.interactions.includes('按年定位与条数核对'));
    assert.ok(report.checks.interactions.includes('分组合计与明细'));
  },
);
