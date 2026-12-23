import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgenticLlm, extractJsonObject, summarizeReceipts } from '../lib/agentic/llm.mjs';

const config = {
  model: 'fixture-model',
  baseUrl: 'https://model.invalid/v1/',
  apiKey: 'synthetic-e8-secret-123456789',
  jsonMode: true,
};
const messages = [{ role: 'user', content: 'Summarize the plan' }];

function modelFixture(message, usage) {
  const requests = [];
  const receipts = [];
  const llm = createAgenticLlm({
    config,
    onReceipt: receipt => receipts.push(receipt),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), ...options });
      return Response.json({ choices: [{ message, finish_reason: 'stop' }], usage });
    },
  });
  return { llm, requests, receipts };
}

test('E8 LLM constructs a JSON chat request and records provider token counts', async () => {
  const { llm, requests, receipts } = modelFixture({ content: '{}' }, { prompt_tokens: 12, completion_tokens: 3 });
  const reply = await llm.chat({ messages, role: 'planner', jsonMode: true, maxOutputTokens: 512, temperature: 0 });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, 'https://model.invalid/v1/chat/completions');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer ' + config.apiKey);
  assert.equal(request.body.includes(config.apiKey), false);
  const body = JSON.parse(request.body);
  assert.deepEqual(body.messages, messages);
  assert.equal(body.model, config.model);
  assert.equal(body.max_tokens, 512);
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(reply.usage, { inputTokens: 12, outputTokens: 3, usageKnown: true });
  assert.deepEqual(receipts, [reply.receipt]);
  assert.equal(receipts[0].role, 'planner');
});

test('E8 LLM sends tools instead of JSON mode and decodes tool arguments', async () => {
  const tools = [{ type: 'function', function: { name: 'lookup' } }];
  const { llm, requests } = modelFixture({
    tool_calls: [{ id: 'call-1', function: { name: 'lookup', arguments: '{"id":7}' } }],
  });
  const reply = await llm.chat({ messages, tools, jsonMode: true });
  const body = JSON.parse(requests[0].body);
  assert.deepEqual(body.tools, tools);
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.response_format, undefined);
  assert.deepEqual(reply.toolCalls[0].arguments, { id: 7 });
});

test('E8 LLM distinguishes absent and partial usage from measured zero across roles', async () => {
  const absent = await modelFixture({}).llm.chat({ messages, role: 'reviewer' });
  const partial = await modelFixture({}, { prompt_tokens: 9 }).llm.chat({ messages, role: 'reviewer' });
  assert.deepEqual(absent.usage, { inputTokens: null, outputTokens: null, usageKnown: false });
  assert.equal(partial.usage.outputTokens, null);
  const unknown = [absent.receipt, partial.receipt];
  const summary = summarizeReceipts(unknown);
  assert.equal(summary.unknownUsageCalls, 2);
  assert.equal(summary.inputTokens, null);
  assert.equal(summary.outputTokens, null);
  const known = await modelFixture({}, { prompt_tokens: 8, completion_tokens: 0 }).llm.chat({ messages, role: 'coder' });
  const mixed = summarizeReceipts([...unknown, known.receipt]);
  assert.equal(mixed.calls, 3);
  assert.equal(mixed.inputTokens, 8);
  assert.equal(mixed.outputTokens, 0);
  assert.equal(mixed.unknownUsageCalls, 2);
  assert.equal(mixed.byRole.reviewer.unknownUsageCalls, 2);
  assert.equal(mixed.byRole.coder.unknownUsageCalls, 0);
});

test('E8 LLM blocks credentials before sending and rejects echoes in text or tool arguments', async () => {
  const input = modelFixture({});
  await assert.rejects(input.llm.chat({ messages: [{ role: 'user', content: config.apiKey }] }), { code: 'credential_input' });
  assert.equal(input.requests.length, 0);
  for (const message of [
    { content: config.apiKey },
    { tool_calls: [{ function: { name: 'lookup', arguments: JSON.stringify({ key: config.apiKey }) } }] },
  ]) {
    const { llm, receipts } = modelFixture(message);
    await assert.rejects(llm.chat({ messages }), error => {
      assert.equal(error.message.includes(config.apiKey), false);
      return error.code === 'credential_response';
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].error, 'credential_response');
    assert.equal(JSON.stringify(receipts).includes(config.apiKey), false);
  }
});

test('extractJsonObject parses largest balanced JSON even when prose mentions braces', () => {
  const prose = 'Following {projectTitle, inScope} format:\n{"projectTitle":"Demo","inScope":[{"id":"PRD-001","text":"brace } inside"}]}\nDone.';
  assert.deepEqual(extractJsonObject(prose), { projectTitle: 'Demo', inScope: [{ id: 'PRD-001', text: 'brace } inside' }] });
  const fenced = 'Here is the spec:\n```json\n{"ok":true,"count":2}```\nNote: {ok}';
  assert.deepEqual(extractJsonObject(fenced), { ok: true, count: 2 });
  assert.throws(() => extractJsonObject('No json {broken'), { code: 'invalid_model_response' });
});
