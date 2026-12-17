import test from 'node:test';
import assert from 'node:assert/strict';
import { CODEX_MODEL_ENDPOINT, selectModelFetch } from '../lib/core/codex-provider.mjs';

const config = { baseUrl: CODEX_MODEL_ENDPOINT, apiKey: '', codexExecutable: process.execPath, model: 'fixture-model' };
const base = { terminationConfirmed: true, exitCode: 0, truncated: false, stderr: '' };
const secret = 'sensitive-fixture-text';
const events = [{ type: 'thread.started', thread_id: 'x' }, { type: 'turn.started' }];

function run(events, stderr = '', exitCode = 1) {
  const invoke = selectModelFetch(config, null, async (_command, args) => {
    if (args[0] === 'login') return { ...base, stdout: 'Logged in using ChatGPT' };
    return { ...base, exitCode, stderr, stdout: events.map(item => JSON.stringify(item)).join('\n') };
  });
  return invoke(CODEX_MODEL_ENDPOINT + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: 'test' }], max_tokens: 200 }),
  });
}

test('Codex text requests distinguish provider errors without exposing raw diagnostics', async () => {
  for (const [message, expected] of [
    ['You have hit your usage limit', /用量|额度/],
    ['stream disconnected before completion', /连接|网络/],
    ['The selected model is not supported', /模型/],
    ['401 unauthorized', /登录/],
    ['server returned status 503', /服务/],
  ]) {
    const failure = { type: 'turn.failed', error: { message: message + ' ' + secret } };
    await assert.rejects(run([...events, failure]), err => {
      assert.match(err.message, expected);
      assert.ok(!err.message.includes(secret));
      return true;
    });
  }
  await assert.rejects(run(events, 'connection reset ' + secret), /连接|网络/);
  await assert.rejects(run([...events, { type: 'item.completed', item: { type: 'agent_message', text: '401 ' + secret } }]),
    err => !err.message.includes(secret) && !err.message.includes('401'));
});

test('a complete Codex text receipt with startup warnings remains usable, tool output stays rejected', async () => {
  const stream = [events[0], { type: 'item.completed', item: { type: 'error', message: secret } }, events[1],
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
    { type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 1 } }];
  const result = await (await run(stream, '401', 0)).json();
  assert.equal(result.choices[0].message.content, 'ok');
  assert.equal(result.usage.prompt_tokens_details.cached_tokens, 10);
  stream.splice(3, 0, { type: 'item.completed', item: { type: 'command_execution', command: secret } });
  await assert.rejects(run(stream, '', 0), /非文本/);
});

const diagnostic = { type: 'error', message: 'Reconnecting... ' + secret };
const warning = { type: 'item.completed', item: { type: 'error', message: secret } };
const answer = { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } };
const done = { type: 'turn.completed', usage: { input_tokens: 7797, cached_input_tokens: 6912, output_tokens: 5 } };

test('Codex recovers text and usage after in-turn diagnostics (desktop CLI trace)', async () => {
  for (const diagnostics of [[diagnostic], [warning], [...Array(4).fill(diagnostic), warning]]) {
    const response = await run([...events, ...diagnostics, answer, done], '', 0);
    const result = await response.json();
    assert.equal(result.choices[0].message.content, 'OK');
    assert.equal(result.choices[0].finish_reason, 'stop');
    assert.deepEqual(result.usage, {
      prompt_tokens: 7797, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 6912 },
    });
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('Codex recovery requires fresh text and a single clean completion, never tool activity', async () => {
  for (const tail of [
    [diagnostic, answer], [answer, diagnostic, done], [answer, warning, done],
    [diagnostic, { type: 'turn.failed' }, answer, done],
    [diagnostic, { type: 'item.started', item: { type: 'command_execution' } }, answer, done],
    [warning, { type: 'item.completed', item: { type: 'mcp_tool_call' } }, answer, done],
    [diagnostic, answer, done, done], [answer, done, diagnostic],
    [{ type: 'error' }, answer, done], [{ type: 'error', message: '' }, answer, done],
    [{ type: 'item.completed', item: { type: 'error' } }, answer, done],
    [diagnostic, { type: 'item.completed', item: { type: 'agent_message', text: ' ' } }, done],
  ]) {
    await assert.rejects(run([...events, ...tail], '', 0), err =>
      err.code === 'codex_receipt_invalid' && !err.message.includes(secret));
  }
  await assert.rejects(run([diagnostic, ...events, answer, done], '', 0), { code: 'codex_receipt_invalid' });
  await assert.rejects(run([...events, diagnostic, answer, done], '', 1), { code: 'codex_run_failed' });
});
