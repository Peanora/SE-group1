import test from 'node:test';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { createLocalSqliteRuntime } from './helpers/studio-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discover, agents, createRegistry } from '../desktop/cli/catalog.mjs';
import { createSessions } from '../desktop/cli/sessions.mjs';
import { createCliConfig } from '../desktop/cli/model.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { createAgentSettings } from '../lib/core/agent-settings.mjs';

async function temp(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cli-test-'));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 3 }));
  return root;
}
const receipt = (stdout) => ({
  exitCode: 0,
  terminationConfirmed: true,
  stopReason: null,
  truncated: false,
  stdout,
  stderr: '',
});
const launch = { command: process.execPath, prefix: [] };
const fmt = (text) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: text,
    usage: { input_tokens: 12, output_tokens: 4 },
  });
const tools = [
  { type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object' } } },
];
const request = { messages: [{ role: 'user', content: '检查源代码' }], tools };
const asCli = (key, run) =>
  createAgenticLlm({
    config: createCliConfig({ key, name: key, model: key + '-default', ...launch }, run),
    fetchImpl: () => assert.fail('no HTTP fallback'),
  });

test('CLI discovery uses absolute directories and known package entrypoints, never executes shell wrappers', async (t) => {
  const folder = await temp(t);
  const dir = path.join(folder, 'node_modules', '@google', 'gemini-cli');
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: '@google/gemini-cli', bin: { gemini: 'index.js' } }),
  );
  await writeFile(path.join(dir, 'index.js'), '');
  await writeFile(path.join(folder, 'claude.cmd'), 'echo nope');
  const found = await discover({ roots: [folder, '.'], environment: {} });
  assert.deepEqual(
    found.map((x) => x.key),
    ['gemini'],
  );
  assert.equal(found[0].command, process.execPath);
  if (process.platform === 'win32') {
    const codex = path.join(folder, 'node_modules', '@openai', 'codex');
    const target = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const binary = path.join(codex, 'vendor', target + '-pc-windows-msvc', 'codex', 'codex.exe');
    await mkdir(path.dirname(binary), { recursive: true });
    await writeFile(path.join(codex, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: 'cli.js' }));
    await writeFile(path.join(codex, 'cli.js'), '');
    await writeFile(binary, '');
    const entries = await discover({ roots: [folder], environment: {} });
    assert.equal(entries.find((agent) => agent.key === 'codex').command, binary);
  }
  assert.deepEqual(found[0].prefix, [path.join(dir, 'index.js')]);
  for (const key of [
    'codex',
    'claude',
    'gemini',
    'opencode',
    'pi',
    'cursor',
    'agy',
    'kimi',
    'hermes',
    'copilot',
    'qwen',
    'droid',
    'aider',
    'amp',
    'cline',
    'goose',
    'kiro',
  ])
    assert.ok(agents.some((a) => a.key === key));
  const files = Object.fromEntries(
    agents.map((agent) => ['TASKFLOW_' + agent.key.toUpperCase() + '_EXE', process.execPath]),
  );
  const foundAll = await discover({ roots: [], environment: files });
  assert.equal(foundAll.length, 17);
  const registry = createRegistry({
    scan: async () => foundAll,
    check: async (item) => ({ ...item, status: 'terminal' }),
  });
  const catalog = await registry.refresh();
  assert.deepEqual(catalog.filter(row => row.role).map(row => row.key).sort(),
    ['agy', 'claude', 'codex', 'gemini', 'opencode', 'pi']);
  assert.ok(catalog.every((row) => row.installed));
  assert.equal(JSON.stringify(catalog).includes('node.exe'), false);
});

test('CLI tool turns support tool feedback, reject unknown names, keep input off argv and retain usage', async () => {
  let answer = JSON.stringify({ calls: [{ name: 'read_file', arguments: { path: 'app.js' } }] });
  const llm = asCli('claude', async (cmd, args, options) => {
    assert.equal(cmd, process.execPath);
    assert.ok(args.includes('--tools') && args.includes(''));
    assert.doesNotMatch(args.join(' '), /检查源代码/);
    assert.match(options.input, /检查源代码/);
    assert.equal(options.env.LLM_API_KEY, undefined);
    assert.equal(options.env.NODE_OPTIONS, undefined);
    return receipt(fmt(answer));
  });
  const first = await llm.chat(request);
  assert.equal(first.finishReason, 'tool_calls');
  assert.equal(first.toolCalls[0].arguments.path, 'app.js');
  assert.equal(first.usage.inputTokens, 12);
  answer = JSON.stringify({ content: '已读取' });
  const next = await llm.chat({
    ...request,
    messages: [...request.messages, { role: 'tool', tool_call_id: first.toolCalls[0].id, content: 'hello' }],
  });
  assert.equal(next.content, '已读取');
  answer = JSON.stringify({ calls: [{ name: 'unexpected', arguments: {} }] });
  await assert.rejects(llm.chat(request), /工具/);
  answer = 'not a valid envelope';
  await assert.rejects(llm.chat(request));
});

test('Codex workflow calls use its native text protocol, then decode only offered tools', async () => {
  const llm = asCli('codex', async (_cmd, args, opt) => {
    if (args[0] === 'login') return receipt('Logged in using ChatGPT');
    assert.ok(args.includes('read-only'));
    assert.match(opt.input, /read_file/);
    const reply = { calls: [{ name: 'read_file', arguments: { path: 'src/index.js' } }] };
    return receipt(
      [
        { type: 'thread.started', thread_id: '1' },
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(reply) } },
        { type: 'turn.completed', usage: { input_tokens: 31, output_tokens: 12 } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    );
  });
  const result = await llm.chat(request);
  assert.equal(result.toolCalls[0].name, 'read_file');
  assert.equal(result.usage.outputTokens, 12);
});

test('Codex reports excess tokens without executing even a syntactically complete tool response', async () => {
  let requests = 0;
  const llm = asCli('codex', async (_cmd, args, opt) => {
    if (args[0] === 'login') return receipt('Logged in using ChatGPT');
    requests++;
    assert.match(opt.input, /within 2048 output tokens/u);
    return receipt(
      [
        { type: 'thread.started', thread_id: '1' },
        { type: 'turn.started' },
        {
          type: 'item.completed',
          item: { type: 'agent_message', text: '{"calls":[{"name":"read_file","arguments":{}}]}' },
        },
        { type: 'turn.completed', usage: { input_tokens: 31, output_tokens: 2049 } },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    );
  });
  const result = await llm.chat({ ...request, maxOutputTokens: 2048 });
  assert.equal(result.finishReason, 'length');
  assert.equal(result.receipt.outputTokens, 2049);
  assert.equal(result.content, '');
  assert.deepEqual(result.toolCalls, []);
  assert.equal(requests, 1);
});

test('a real CLI subprocess can drive the Taskflow coding loop without direct project access', async (t) => {
  const rootDir = await temp(t);
  const fixture = path.join(rootDir, 'fixture.cjs');
  const content =
    'export async function createApp() { return { async handle(){ return { status: 200, headers: {"content-type":"text/html"}, body:"<h1>Ready</h1>" }; }, close(){} }; }';
  const first = fmt(JSON.stringify({ calls: [{ name: 'list_files', arguments: {} }] }));
  const second = fmt(
    JSON.stringify({
      calls: [
        { name: 'write_file', arguments: { path: 'src/app.mjs', content } },
        { name: 'finish', arguments: { summary: 'Created src/app.mjs' } },
      ],
    }),
  );
  await writeFile(
    fixture,
    [
      "const fs=require('node:fs');",
      "if(process.cwd()===__dirname||process.argv[process.argv.indexOf('--tools')+1]!=='')process.exit(2);",
      "const request=JSON.parse(fs.readFileSync(0,'utf8').trim().split('\\n').at(-1));",
      "if(!request.tools.some(t=>t.function.name==='write_file'))process.exit(3);",
      "console.log(request.messages.some(m=>m.role==='tool')?" +
        JSON.stringify(second) +
        ':' +
        JSON.stringify(first) +
        ');',
    ].join('\n'),
  );
  const config = createCliConfig({
    key: 'claude',
    name: 'Claude Code',
    command: process.execPath,
    prefix: [fixture],
    model: 'claude-default',
  });
  const llm = createAgenticLlm({ config, fetchImpl: () => assert.fail('no HTTP fallback') });
  const result = await runAgenticCoder({
    llm,
    rootDir,
    requirements: 'Build a Ready page',
    useSandbox: false,
    startRuntime: createLocalSqliteRuntime(),
    maxTurns: 4,
    taskPlan: {
      tasks: [{ id: 'TASK-001', title: 'Page', writePaths: ['src/app.mjs'], acceptance: ['Ready page'] }],
    },
    layeredPlan: { layers: [{ layer: 0, taskIds: ['TASK-001'] }] },
  });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.usage.calls, 2);
  assert.match(result.candidateCommit, /^[a-f0-9]{40}$/u);
  assert.equal((await readFile(path.join(result.workspace, 'src', 'app.mjs'), 'utf8')).trim(), content);
});

test('CLI output fails closed on incomplete, cancelled and failed turns', async () => {
  for (const bad of [
    { truncated: true },
    { exitCode: 1 },
    { terminationConfirmed: false },
    { stopReason: 'timeout' },
    { stdout: '{"is_error":true,"result":"private exception"}' },
  ]) {
    const llm = asCli('claude', async () => ({ ...receipt(fmt('hello')), ...bad }));
    await assert.rejects(
      llm.chat({ messages: request.messages }),
      (err) => !err.message.includes('private exception'),
    );
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    asCli('pi', async () => assert.fail('not launched')).chat({
      messages: request.messages,
      signal: controller.signal,
    }),
  );
});

test('Gemini, Pi and OpenCode require complete text replies and disable their own tools', async () => {
  const frames = {
    gemini: JSON.stringify({
      response: 'ready',
      stats: { models: { model: { tokens: { prompt: 15, candidates: 6 } } } },
    }),
    pi: JSON.stringify({
      type: 'agent_end',
      messages: [
        {
          role: 'assistant',
          stopReason: 'stop',
          usage: { input: 15, output: 6 },
          content: [{ type: 'text', text: 'ready' }],
        },
      ],
    }),
    opencode: [
      { type: 'text', part: { text: 'ready' } },
      { type: 'step_finish', part: { reason: 'stop', tokens: { input: 15, output: 6 } } },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n'),
  };
  for (const [key, frame] of Object.entries(frames)) {
    let error = false;
    const llm = asCli(key, async (_cmd, args, { env }) => {
      if (key === 'pi') assert.ok(args.includes('--no-tools') && args.includes('--no-extensions'));
      if (key === 'opencode') assert.equal(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission['*'], 'deny');
      if (key === 'gemini') {
        const policy = await readFile(args[args.indexOf('--admin-policy') + 1], 'utf8');
        assert.match(policy, /toolName = "\*"[\s\S]+decision = "deny"/);
      }
      if (!error) return receipt(frame);
      return receipt(
        key === 'gemini' ? JSON.stringify({ response: 'partial', error: {} }) : frame + '\n{"type":"error"}',
      );
    });
    const got = await llm.chat({ messages: request.messages });
    assert.equal(got.content, 'ready');
    assert.equal(got.usage.outputTokens, 6);
    error = true;
    await assert.rejects(llm.chat({ messages: request.messages }));
  }
});

test('saved CLI role bindings survive restart and missing executables without fallback or path disclosure', async (t) => {
  const directory = await temp(t);
  const entry = { key: 'pi', name: 'Pi', model: 'pi-default', ...launch };
  const registry = createRegistry({ scan: async () => [entry] });
  await registry.refresh();
  const store = await createAgentSettings({ directory, environment: {}, desktopCli: registry });
  const { roles } = store.view();
  const bindings = Object.fromEntries(Object.keys(roles).map((key) => [key, 'cli-pi']));
  const view = await store.save({ revision: 0, providers: [], roles: bindings });
  assert.ok(!JSON.stringify(view).includes('node.exe'));
  assert.equal(store.resolve('coding').model, 'pi-default');
  const missing = createRegistry({ scan: async () => [] });
  await missing.refresh();
  const reloaded = await createAgentSettings({ directory, environment: {}, desktopCli: missing });
  assert.deepEqual(reloaded.view().roles, bindings);
  assert.throws(() => reloaded.resolve('review'), /不可用|未安装/);
  await assert.rejects(reloaded.save({ revision: 1, providers: [], roles: { ...bindings, spec: 'cli-unknown' } }));
  await reloaded.save({ revision: 1, providers: [], roles });
});

test('native terminal sessions require explicit launch, enforce project ownership and stream actual PTY I/O', async (t) => {
  const dir = await temp(t);
  const file = path.join(dir, 'session.cjs');
  await writeFile(
    file,
    "console.log('fixture-start'); process.stdin.on('data',data=>{if(data.toString().includes('test-message')){console.log('fixture-reply');process.exit(0)}});",
  );
  const registry = createRegistry({
    scan: async () => [{ key: 'pi', name: 'Pi', command: process.execPath, prefix: [file], model: 'pi-default' }],
  });
  await registry.refresh();
  const sessions = createSessions(registry, () => {});
  t.after(() => sessions.shutdown());
  const spec = { owner: 'p1', key: 'pi', dir };
  await assert.rejects(sessions.open(spec));
  await assert.rejects(sessions.open({ ...spec, key: 'cmd', confirmed: true }));
  const { id } = await sessions.open({ ...spec, confirmed: true });
  assert.throws(() => sessions.access('p2', id, 'snapshot'));
  const wait = async (re) => {
    for (let i = 0; i < 100; i++) {
      if (re.test(sessions.access('p1', id, 'snapshot').output)) return;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    assert.fail('expected PTY output ' + re);
  };
  await wait(/fixture-start/);
  sessions.access('p1', id, 'resize', { cols: 110, rows: 28 });
  sessions.access('p1', id, 'input', { text: 'test-message\r' });
  await wait(/fixture-reply/);
  for (let i = 0; i < 80 && sessions.running(); i++) await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sessions.running(), false);
  sessions.access('p1', id, 'close');
  assert.throws(() => sessions.access('p1', id, 'snapshot'));
  const active = await sessions.open({ ...spec, confirmed: true });
  for (let i = 0; i < 100 && !sessions.access('p1', active.id, 'snapshot').output.includes('fixture-start'); i++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(sessions.access('p1', active.id, 'snapshot').output, /fixture-start/);
  sessions.shutdown();
  assert.deepEqual(sessions.list('p1'), []);
});
