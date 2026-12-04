import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AGENT_ROLES, createAgentSettings } from '../lib/agent-settings.mjs';
import { modelConfigured } from '../lib/agent-planner.mjs';
import { CODEX_HOST_CONCURRENCY, CODEX_MODEL_DEFAULT, CODEX_MODEL_ENDPOINT, CODEX_PROVIDER_ID, probeCodexAccount, selectModelFetch } from '../lib/codex-provider.mjs';
import { normalizeWorkerModelConfig, workerModelConfigRevision } from '../lib/planned-worker-contract.mjs';

const fixtureExe = process.execPath;
const config = { baseUrl: CODEX_MODEL_ENDPOINT, model: CODEX_MODEL_DEFAULT, apiKey: '', codexExecutable: fixtureExe, jsonMode: true };
const endpoint = new URL(`${CODEX_MODEL_ENDPOINT}/chat/completions`);
const body = JSON.stringify({ model: CODEX_MODEL_DEFAULT, max_tokens: 100, messages: [
  { role: 'system', content: 'Return JSON only' }, { role: 'user', content: 'sensitive input kept on stdin' },
] });
const completed = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, terminationConfirmed: true, truncated: false });
const login = 'Logged in using ChatGPT';
const startupWarning = { type: 'item.completed', item: { type: 'error', message: 'CLI startup diagnostic' } };
const events = ({ inputTokens = 0, outputTokens = 0, tool, startup = [] } = {}) => [
  { type: 'thread.started', thread_id: 'account-test' }, ...startup, { type: 'turn.started' },
  ...(tool ? [{ type: 'item.started', item: { type: tool } }] : []),
  { type: 'item.completed', item: { type: 'reasoning', text: 'not included in the receipt' } },
  { type: 'item.completed', item: { type: 'agent_message', text: '{"valid":true}' } },
  { type: 'turn.completed', usage: { input_tokens: inputTokens, output_tokens: outputTokens } },
].map(row => JSON.stringify(row)).join('\n');
const fallback = () => assert.fail('Codex must never fall back to HTTP');

test('Codex uses the native account without a key and returns only the final text and measured usage', async () => {
  const calls = [];
  const fetch = selectModelFetch(config, fallback, async (exe, args, options) => {
    assert.equal(exe, fixtureExe);
    assert.deepEqual(await readdir(options.cwd), []);
    assert.equal('OPENAI_API_KEY' in options.env, false);
    assert.equal('CODEX_API_KEY' in options.env, false);
    calls.push(args[0]);
    if (args[0] === 'login') return completed(login);
    for (const argument of ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', 'read-only',
      'approval_policy="never"', 'model_provider="openai"', 'forced_login_method="chatgpt"', 'features.shell_tool=false',
      'features.unified_exec=false', 'features.apps=false', 'features.plugins=false', 'features.hooks=false', 'mcp_servers={}', 'web_search="disabled"',
      'features.view_image=false', 'features.image_generation=false', 'skills.bundled.enabled=false', 'skills.include_instructions=false']) assert.ok(args.includes(argument), argument);
    assert.ok(!args.includes('--model'));
    assert.ok(!args.join(' ').includes('sensitive input'));
    assert.match(options.input, /sensitive input kept on stdin/u);
    return completed(events({ inputTokens: 29, outputTokens: 10, startup: [startupWarning] }));
  });
  const response = await fetch(endpoint, { method: 'POST', body });
  assert.deepEqual(await response.json(), { choices: [{ finish_reason: 'stop', message: { content: '{"valid":true}' } }], usage: { prompt_tokens: 29, completion_tokens: 10 } });
  assert.deepEqual(calls, ['login', 'exec']);
});

test('API key login, alternate endpoints and tool activity cannot enter the Codex model receipt stream', async () => {
  let count = 0;
  const apiUser = selectModelFetch(config, fallback, async () => { count++; return completed('Logged in using an API key'); });
  await assert.rejects(apiUser('https://example.invalid/chat/completions', { method: 'POST', body }), { code: 'codex_config_invalid' });
  await assert.rejects(apiUser(endpoint, { method: 'POST', body, headers: { Authorization: 'Bearer fake' } }), { code: 'codex_config_invalid' });
  await assert.rejects(apiUser(endpoint, { method: 'POST', body }), { code: 'codex_login_required' });
  assert.equal(count, 1);
  const tool = selectModelFetch(config, fallback, async (_exe, args) => completed(args[0] === 'login' ? login : events({ tool: 'command_execution' })));
  await assert.rejects(tool(endpoint, { method: 'POST', body }), { code: 'codex_receipt_invalid' });
  const other = () => assert.fail('Unused fake provider request');
  assert.equal(selectModelFetch({ baseUrl: 'http://localhost:8001' }, other), other);
});

test('Codex reports unknown usage without inventing zeros and tags over-budget completions', async () => {
  const fake = output => selectModelFetch(config, fallback, async (_exe, args) => completed(args[0] === 'login' ? login : output));
  const unknown = await (await fake(events({ inputTokens: null, outputTokens: null }))(endpoint, { method: 'POST', body })).json();
  assert.deepEqual(unknown.usage, { prompt_tokens: null, completion_tokens: null });
  const over = await (await fake(events({ outputTokens: 101 }))(endpoint, { method: 'POST', body })).json();
  assert.equal(over.choices[0].finish_reason, 'length');
  assert.equal(over.usage.completion_tokens, 101);
  await assert.rejects(fake(events().split('\n').slice(0, -1).join('\n'))(endpoint, { method: 'POST', body }), { code: 'codex_receipt_invalid' });
  await assert.rejects(fake(events({ startup: [{ type: 'error', message: 'transport error' }] }))(endpoint, { method: 'POST', body }), { code: 'codex_receipt_invalid' });
  await assert.rejects(fake(events({ startup: [startupWarning] }).split('\n').slice(0, 2).join('\n'))(endpoint, { method: 'POST', body }), { code: 'codex_receipt_invalid' });
  await assert.rejects(fake(events())(endpoint, { method: 'POST', body, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('the native provider bounds the host queue and does not reserve a call when queued work is cancelled', async () => {
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  let starts = 0, inflight = 0, peak = 0;
  const order = [];
  const fetch = selectModelFetch(config, fallback, async (_exe, args) => {
    if (args[0] === 'login') return completed(login);
    starts += 1;
    peak = Math.max(peak, ++inflight);
    await gate;
    inflight -= 1;
    return completed(events());
  });
  const start = (index, signal) => fetch(endpoint, { method: 'POST', body, signal, nativeRequest: { onDispatch: () => order.push(index) } });
  const work = Array.from({ length: CODEX_HOST_CONCURRENCY }, (_, index) => start(index));
  const cancelled = new AbortController();
  const rejected = assert.rejects(start(100, cancelled.signal), { name: 'AbortError' });
  const next = start(101);
  try {
    for (let i = 0; starts < CODEX_HOST_CONCURRENCY && i < 100; i++) await delay(10);
    assert.equal(starts, CODEX_HOST_CONCURRENCY);
    cancelled.abort();
    await rejected;
    assert.equal(order.includes(100), false);
    assert.equal(order.includes(101), false);
  } finally { cancelled.abort(); unblock(); await Promise.allSettled([...work, rejected, next]); }
  assert.equal(peak, CODEX_HOST_CONCURRENCY);
  assert.equal(starts, CODEX_HOST_CONCURRENCY + 1);
  assert.equal(order.at(-1), 101);
});

test('a confirmed native stop preserves a full final receipt and leaves a partial transcript unsettled', async () => {
  const controller = new AbortController(), outcomes = [];
  const fetch = selectModelFetch(config, fallback, async (_exe, args, options) => {
    if (args[0] === 'login') return completed(login);
    assert.equal(options.timeoutMs, 17000);
    controller.abort();
    return { ...completed(events({ inputTokens: 17, outputTokens: 4 })), pid: 42, exitCode: null, stopReason: 'cancelled' };
  });
  const response = await fetch(endpoint, { method: 'POST', body, signal: controller.signal,
    nativeRequest: { timeoutMs: 17000, onOutcome: value => outcomes.push(value) } });
  assert.deepEqual((await response.json()).usage, { prompt_tokens: 17, completion_tokens: 4 });
  const truncated = selectModelFetch(config, fallback, async (_exe, args) => args[0] === 'login' ? completed(login) :
    { ...completed(events()), exitCode: null, pid: 42, truncated: true, stopReason: 'output_limit' });
  await assert.rejects(truncated(endpoint, { method: 'POST', body, nativeRequest: { onOutcome: value => outcomes.push(value) } }),
    { code: 'codex_run_failed' });
  assert.deepEqual(outcomes, [
    { dispatched: true, terminationConfirmed: true, responseComplete: true },
    { dispatched: true, terminationConfirmed: true, responseComplete: false },
  ]);
});

test('readiness detects missing privacy flags and requires a ChatGPT sign in', async () => {
  const help = '--ignore-user-config --ignore-rules --ephemeral --json';
  assert.equal(await probeCodexAccount(fixtureExe, { run: (_exe, args) => completed(args[0] === 'exec' ? help : login) }), true);
  assert.equal(await probeCodexAccount(fixtureExe, { run: (_exe, args) => completed(args[0] === 'exec' ? help : 'Logged in using an API key') }), false);
  assert.equal(await probeCodexAccount(fixtureExe, { run: () => completed('--json') }), false);
  assert.equal(await probeCodexAccount('codex'), false);
});

test('local opt-in persists roles without exposing the executable or allowing browser-supplied launch paths', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'taskflow-codex-settings-'));
  const environment = { TASKFLOW_CODEX_EXE: fixtureExe };
  const agentSettings = await createAgentSettings({ directory, environment, probeCodex: async () => true });
  const defaults = Object.fromEntries(AGENT_ROLES.map(({ id }) => [id, 'env']));
  assert.deepEqual(agentSettings.view().roles, defaults);
  await assert.rejects(agentSettings.save({ revision: 0, roles: defaults, providers: [{ id: CODEX_PROVIDER_ID, name: 'illegal',
    model: 'abc', baseUrl: 'http://127.0.0.1', codexExecutable: fixtureExe }] }), { status: 400 });
  const assigned = await agentSettings.save({ revision: 0, roles: { ...defaults, coding: CODEX_PROVIDER_ID }, providers: [] });
  assert.deepEqual(assigned.codex, { id: CODEX_PROVIDER_ID, name: 'Codex（本机 ChatGPT）', model: CODEX_MODEL_DEFAULT, configured: true });
  assert.equal(JSON.stringify(assigned).includes('codexExecutable'), false);
  assert.deepEqual(agentSettings.resolve('coding'), { ...config, thinking: undefined });
  assert.equal(modelConfigured(agentSettings.resolve('coding')), true);
  const shared = await createAgentSettings({ directory, environment, disableCodex: true, probeCodex: fallback });
  assert.equal(shared.view().codex, null);
  assert.throws(() => shared.resolve('coding'), { code: 'codex_unavailable' });
  await assert.rejects(shared.save({ revision: 1, roles: { ...defaults, review: CODEX_PROVIDER_ID }, providers: [] }), { status: 400 });
  for (const file of await readdir(directory)) await unlink(path.join(directory, file));
  await rmdir(directory);
});

test('signed detached worker config keeps the trusted executable and changes its revision when executable changes', () => {
  const withReview = { ...config, reviewConfig: config };
  assert.deepEqual(normalizeWorkerModelConfig(JSON.parse(JSON.stringify(withReview))), withReview);
  assert.notEqual(workerModelConfigRevision(withReview), workerModelConfigRevision({ ...withReview, codexExecutable: path.join(path.dirname(fixtureExe), 'other-codex.exe') }));
  assert.throws(() => normalizeWorkerModelConfig({ ...config, apiKey: 'untrusted' }), { code: 'worker_model_config_revision' });
  assert.throws(() => normalizeWorkerModelConfig({ ...config, codexExecutable: 'codex' }), { code: 'worker_model_config_revision' });
});
