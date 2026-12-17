import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import * as agents from '../desktop/cli/native-coder.mjs';
import { summarizeReceipts } from '../lib/agentic/llm.mjs';
import { recordUsage, recoverUsage } from '../lib/agentic/delivery/usage-journal.mjs';

const native = { targetId: 'codex-local', executor: 'native', model: 'unit-model', reasoningEffort: 'low' };
const api = { targetId: 'saved' };
const cli = { ...native, id: native.targetId, key: 'codex', configured: true, role: true, supportedEfforts: ['low'] };
const registry = {
  view: () => [cli, { ...cli, id: 'cli-agy' }],
  resolve: (id, { model }) => ({ model, baseUrl: 'https://local.invalid', cliKey: 'codex' }),
  requireLaunch: () => ({ key: 'codex', command: process.execPath, prefix: ['-e', mockServer, '--'] }),
};
const run = { id: 'r', projectId: 'p' };
const stepIds = ['meeting','spec','planning','design_review','coding','api_test','e2e_test','review'];
const settings = {
  view: () => ({ roles: { spec: 'saved', engineering: 'saved', verification: 'saved', review: 'saved' } }),
  resolveProvider: id => {
    if (id !== 'saved') throw Error('unavailable');
    return { model: 'api-a', baseUrl: 'https://example.invalid/v1', apiKey: 'private-value' };
  },
};

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-steps-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  await writeFile(path.join(root, 'index.js'), 'before');
  await writeFile(path.join(root, '.env'), 'never copy');
  return root;
}

test('individual steps use their exact bindings, even for roles shared by several nodes', () => {
  const routes = createDesktopWorkflows(registry, settings);
  const plan = routes.select({ targetId: 'spec', overrides: { meeting: native, coding: native, review: native, e2e_test: native } });
  assert.doesNotMatch(JSON.stringify(plan), /private-value|https:|\.exe/);
  const resolve = (role, nodeId) => routes.resolve(role, JSON.parse(JSON.stringify(plan)), run, { nodeId });
  assert.equal(resolve('spec', 'meeting').readOnly, true);
  assert.equal(resolve('spec', 'spec').model, 'api-a');
  assert.equal(resolve('coding', 'coding').nativeAgent, true);
  assert.equal(resolve('review', 'design_review').model, 'api-a');
  assert.equal(resolve('review', 'review').readOnly, true);
  assert.equal(resolve('verification', 'api_test').model, 'api-a');
  assert.equal(resolve('verification', 'e2e_test').readOnly, true);
  assert.equal(plan.independentTest, false);
  assert.throws(() => resolve('coding','review'), /步骤/);
  const all = routes.select({ ...native, overrides: Object.fromEntries(stepIds.map(id => [id, native])) });
  assert.equal(all.independentTest, true);
  assert.equal(Object.values(all.nodes).filter(node => node.executor === 'native').length, stepIds.length);
  const pure = createDesktopWorkflows({ view: () => [] }, settings);
  assert.equal(pure.resolve('coding', pure.select(api)).model, 'api-a');
  const changed = createDesktopWorkflows(registry, { resolveProvider: () => ({ ...settings.resolveProvider('saved'), model: 'api-b' }) });
  assert.throws(() => changed.resolve('spec', plan, run), /变更/);
});

test('only supported step names and credential-free selections can be submitted', () => {
  const routes = createDesktopWorkflows(registry, settings);
  for (const overrides of [[], { other: native }, { review: null }, { review: { ...api, apiKey: 'secret' } },
    { spec: { targetId: 'spec' } }, JSON.parse('{"__proto__":{}}')]) {
    assert.throws(() => routes.select({ ...api, overrides }));
  }
  const agyReview = routes.select({ ...api, overrides: { review: { ...native, targetId: 'cli-agy' } } });
  assert.equal(agyReview.nodes.review.executor, 'native');
  assert.equal(agyReview.nodes.review.targetId, 'cli-agy');
  assert.throws(() => routes.select({ ...api, overrides: { meeting: { targetId: 'missing' } } }), /需求会议/);
  assert.throws(() => routes.select({ ...api, nodes: { review: native } }));
});

// A local protocol peer exercises two-way app-server framing without using a model.
const mockServer = String.raw`
const send = msg => console.log(JSON.stringify(msg));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'account/read') reply({ account: { type: 'chatgpt' } });
  if (method === 'config/read') reply({ config: {} });
  if (method === 'thread/start') reply({ model: params.model, modelProvider: 'openai', cwd: params.cwd,
    thread: { id: 'thread' }, approvalPolicy: 'never', sandbox: { networkAccess: false,
    type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' } });
  if (method === 'mcpServerStatus/list') reply({ data: [] });
  if (method === 'turn/start') {
    const read = params.sandboxPolicy.type === 'readOnly';
    if (params.sandboxPolicy.networkAccess !== false || params.effort !== 'low') process.exit(2);
    if (!read) require('node:fs').writeFileSync('index.js','updated');
    reply({turn:{id:'turn'}});
    const event = (method, info) => send({method,params:{threadId:'thread',turnId:'turn',...info}});
    event('item/completed', { item: {type:'agentMessage',text:read?'{"verdict":"fail"}':'done'} });
    event('turn/completed', {turn:{id:'turn',status:'completed'}});
  }
});
`;

test('HTTP requirements → native edit → HTTP review, plus separate read-only native review', async t => {
  const workspace = await fixture(t);
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const bytes of req) raw += bytes;
    const body = JSON.parse(raw);
    calls.push([body.model, body.messages[0].content]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":true}' } }],
      usage: { prompt_tokens: 20, completion_tokens: 4 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const config = { ...settings.resolveProvider('saved'), baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' };
  const routes = createDesktopWorkflows(registry, { resolveProvider: () => config });
  const plan = routes.select({ ...api, overrides: { coding: native } });
  const send = (role, nodeId, extra = {}, selection = plan) =>
    routes.resolve(role, selection, run, { nodeId }).chat({
      role, purpose: nodeId, messages: [{ role: 'user', content: nodeId }], ...extra,
    });
  const meeting = await send('spec', 'meeting');
  const coding = await send('coding', 'coding', { nativeTask: { taskId: 't', workspace, canWrite: p => p === 'index.js' } });
  assert.deepEqual(coding.changes, [{ path: 'index.js', content: 'updated' }]);
  const review = await send('review', 'review');
  const other = routes.select({ ...api, overrides: { review: native } });
  const reader = await send('review', 'review', { jsonMode: true }, other);
  assert.equal(JSON.parse(reader.content).verdict, 'fail');
  assert.deepEqual(calls, [['api-a','meeting'],['api-a','review']]);
  assert.equal(await readFile(path.join(workspace, 'index.js'), 'utf8'), 'before');
  assert.equal(routes.activity(run.projectId, run.id), null);
  const usage = summarizeReceipts([meeting, coding, review, reader].map(r => r.receipt));
  assert.deepEqual(usage.byRoute.map(r => [r.stage, r.executor]), [
    ['meeting','managed'],['coding','native'],['review','managed'],['review','native'],
  ]);
  assert.equal(usage.unknownUsageCalls, 2);
});

test('read-only seats see a filtered pinned Git commit, never working edits or other sessions', async t => {
  const repoPath = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', windowsHide: true }).trim();
  git('init','-b','main');
  git('add','-f','index.js','.env');
  git('-c','user.name=Unit','-c','user.email=test@example.invalid','commit','-m','baseline');
  const commit = git('rev-parse','HEAD');
  await writeFile(path.join(repoPath,'index.js'), 'dirty');
  const sessions = agents.createNativeSessions();
  const opts = { launch: {}, model: 'm', role: 'review', run, nativeSessions: sessions, scope: { nodeId: 'review', repoPath, commit } };
  const request = { jsonMode: true, messages: [], purpose: 'review' };
  let copy;
  const reader = agents.createNativeReader({ ...opts, execute: async options => {
    copy = options.cwd;
    assert.equal(options.readOnly, true);
    assert.deepEqual((await readdir(copy)).sort(), ['.taskflow-tmp','index.js']);
    assert.equal(await readFile(path.join(copy,'index.js'),'utf8'), 'before');
    options.onUsage({ sent: true });
    const [slot] = sessions.list('p','r');
    assert.ok(slot.readOnly);
    await assert.rejects(sessions.steer('another','r',slot.id,'override'));
    return { text: '{"path":"index.js","verdict":"fail"}' };
  } });
  const result = await reader.chat(request);
  assert.equal(result.receipt.snapshotCommit, commit);
  await assert.rejects(readdir(copy), { code: 'ENOENT' });
  assert.deepEqual(sessions.list('p','r'), []);
  const invalid = execute => agents.createNativeReader({ ...opts, execute }).chat(request);
  await assert.rejects(invalid(async ({ cwd }) => {
    await writeFile(path.join(cwd,'index.js'), 'malicious');
    return { text: '{}' };
  }), /只读/);
  await assert.rejects(invalid(async () => ({ text: 'malformed' })), /JSON/);
  await assert.rejects(invalid(async ({ onEvent }) => {
    onEvent({ type: 'fileChange', changes: [] });
    return { text: '{}' };
  }), /只读/);
  assert.equal(await readFile(path.join(repoPath,'index.js'),'utf8'), 'dirty');
});

test('native browser verification may request only host-declared tools and never accepts arbitrary actions', async () => {
  const request = { messages: [], tools: [{ type: 'function', function: { name: 'browser_snapshot' } }], toolChoice: 'required' };
  const respond = name => agents.createNativeReader({
    launch: {}, run, model: 'm', role: 'verification', scope: { nodeId: 'e2e_test', files: [{ path: 'index.html', content: 'ok' }] },
    execute: async ({ cwd, readOnly }) => {
      assert.ok(readOnly);
      assert.equal(await readFile(path.join(cwd, 'index.html'), 'utf8'), 'ok');
      return { text: JSON.stringify({ calls: [{ name, arguments: { index: 0 } }] }) };
    },
  }).chat(request);
  const { toolCalls } = await respond('browser_snapshot');
  assert.equal(toolCalls[0].name, 'browser_snapshot');
  assert.deepEqual(toolCalls[0].arguments, { index: 0 });
  await assert.rejects(respond('write_file'), /工具/);
});

test('recovered usage keeps execution identity once without raw command output or credentials', async t => {
  const root = await fixture(t);
  const receipt = {
    role: 'verification', executor: 'native', targetId: 'codex-local', model: 'test', nodeId: 'e2e_test',
    commands: 3, failedCommands: 1, transport: 'codex-app-server', raw: 'private-value', error: 'private-value',
    inputTokens: null, outputTokens: null,
  };
  recordUsage(root, 1, receipt);
  const once = recoverUsage(root, { priorReceipts: [] });
  const twice = recoverUsage(root, once);
  assert.doesNotMatch(JSON.stringify(twice), /private-value/);
  const usage = summarizeReceipts(twice.priorReceipts);
  assert.equal(usage.calls, 1);
  assert.equal(usage.unknownUsageCalls, 1);
  assert.equal(usage.byRoute[0].stage, 'e2e_test');
  assert.equal(usage.byRoute[0].failedCommands, 1);
});
