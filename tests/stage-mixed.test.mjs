import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createAgentDesk } from '../lib/agentic/assistant/hub.mjs';
import { releasePath } from '../lib/agentic/assistant/workflow-index.mjs';
import { digest } from '../lib/agentic/workspace/library.mjs';

const write = (path, content) => ({ tool: 'write', path, content });
const graph = [
  { id: 'tool', goal: '数据清洗', develop: { request: '整理器材数据，交付 public/data/items.json' } },
  { id: 'site', after: ['tool'], goal: '网站', develop: {
    request: '使用已验收数据展示器材。', fromRelease: [{ nodeId: 'tool', path: 'public/data/items.json' }],
  } },
  { id: 'manual', goal: '独立说明', actions: [write('guide.md', '器材管理手册')] },
  { id: 'wait', goal: '选择等正式交付', actions: [write('later.md', '后续说明')] },
  { id: 'delivery', goal: '交接', after: ['site', 'manual'], actions: [write('handoff.md', '交接索引')] },
];

test('T08 · two approvals, live independent work, a pinned file, restart and predecessor revocation', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'tf-stage-mixed-'));
  const root = path.join(home, 'workspace');
  await mkdir(root);
  let revision = { revision: 'r1', generation: 1 };
  const reports = new Map();
  let calls = 0;
  const config = {
    base: path.join(home, 'state', 'agent'),
    development: {
      source: () => revision, versions: () => [],
      find: (owner, ticket) => [...reports.values()].find(r => r.link.ticket === ticket && r.owner === owner)?.id,
      read: async (_, id) => structuredClone(reports.get(id)),
      releaseFile: async (owner, id, hash, path) => {
        assert.equal(owner, 'test');
        assert.equal(id, 'run1');
        assert.equal(hash, digest(id));
        assert.equal(path, 'public/data/items.json');
        return { path, content: '[{"id":"tripod-03"}]' };
      },
    },
    bind: () => Object.fromEntries(['lead', 'spec', 'planning', 'review'].map(k =>
      [k, { model: 'offline', executor: 'managed', targetId: 'test' }])),
    invoke: async () => ({
      finishReason: 'stop', receipt: { model: 'offline', inputTokens: 1, outputTokens: 1 },
      content: JSON.stringify({ answer: '已核对', actions: ++calls === 1 ? [{ tool: 'route', tasks: graph }] : [] }),
    }),
  };
  let desk = createAgentDesk(config);
  t.after(async () => { await desk.close(); await rm(home, { recursive: true, force: true }); });
  const send = (verb, params = {}) => desk.dispatch(root, { projectId: 'test', verb, ...params });
  async function settled(row) {
    for (let i = 0; i < 1000 && row.status === 'running'; i++) {
      await setImmediate();
      row = await send('status', { id: row.id });
    }
    assert.notEqual(row.status, 'running');
    return row;
  }
  async function start(id) {
    const grant = { ...(id ? { id } : {}), limit: 3, text: '清洗数据并交付网站和手册', workers: true, contribute: true };
    const q = await send('estimate', grant);
    return settled(await send('start', { ...grant, confirmed: true, grant: q.id }));
  }
  const initial = await start();
  const id = initial.id;
  assert.equal(initial.status, 'approval', initial.issue);
  assert.equal(initial.workflow.nodeId, 'tool');
  async function launch(nodeId, runId) {
    const options = { ...revision, mode: 'greenfield', template: 'standard',
      ...(nodeId === 'tool' ? { continueIndependent: true, independentIds: ['manual'] } : {}) };
    const ref = await send('prepareDevelopment', { id, nodeId, ...options });
    assert.throws(() => desk.claimDevelopment('test', ref, { ...options, continueIndependent: !options.continueIndependent }));
    if (nodeId === 'tool') assert.throws(() => desk.claimDevelopment('test', ref, { ...options, independentIds: ['wait'] }));
    const link = desk.claimDevelopment('test', ref, options);
    assert.equal(link.nodeId, nodeId);
    reports.set(runId, { ...options, owner: 'test', id: runId, link, status: 'running', message: '开发中', verified: false });
    return settled(await send('sync', { id, runId }));
  }
  async function release(runId) {
    Object.assign(reports.get(runId), { status: 'completed', verified: true, archive: digest(runId),
      evidence: digest('proof-' + runId), message: '正式复验通过' });
    return send('sync', { id });
  }
  const active = await launch('tool', 'run1');
  assert.equal(active.status, 'handed', active.issue);
  assert.equal(active.routes.find(r => r.id === 'manual').status, 'passed');
  assert.equal(active.routes.find(r => r.id === 'wait').status, 'blocked');
  assert.equal(active.routes.find(r => r.id === 'site').status, 'blocked');
  assert.equal(active.routes.find(r => r.id === 'delivery').status, 'blocked');
  assert.equal(calls, 1);
  await desk.close();
  desk = createAgentDesk(config);
  assert.equal((await release('run1')).status, 'ready');
  const next = await start(id);
  assert.equal(next.status, 'approval', next.issue);
  assert.equal(next.workflow.nodeId, 'site');
  assert.match(next.proposal.request, /tripod-03/u);
  assert.equal(next.workflow.releaseInputs[0].archive, digest('run1'));
  assert.equal(calls, 1);
  revision = { generation: 2, revision: 'r2' };
  await launch('site', 'run2');
  assert.notEqual(reports.get('run1').link.ticket, reports.get('run2').link.ticket);
  await release('run2');
  const done = await start(id);
  assert.equal(done.status, 'completed', done.issue);
  assert.equal(done.files.filter(f => f.path === 'guide.md').length, 1);
  assert.equal(done.files.filter(f => f.path === 'later.md').length, 1);
  assert.deepEqual(done.verification.proofs.filter(p => p.source === 'workflow').map(p => p.path), ['run1', 'run2']);
  assert.ok((await send('export', { id })).hash);
  reports.get('run1').archive = digest('replaced');
  await assert.rejects(send('export', { id }));
  const view = await send('status', { id });
  assert.equal(view.status, 'invalidated');
  assert.equal(view.routes.find(r => r.id === 'site').status, 'stale');
  assert.equal(view.routes.find(r => r.id === 'manual').status, 'passed');
  assert.equal(view.routes.find(r => r.id === 'delivery').status, 'stale');
});

test('delivery handoffs are confined to explicit data and documentation', () => {
  for (const path of ['docs/字段.md', 'public/data/items.json', 'README.md']) assert.equal(releasePath(path), path);
  for (const path of ['data/../x.txt', 'data/.env', 'src/app.mjs', 'secrets.json', 'docs\\secret.txt', '/data/a.csv'])
    assert.throws(() => releasePath(path));
});
