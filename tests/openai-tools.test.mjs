import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgenticLlm, buildAssistantMessage } from '../lib/agentic/llm.mjs';
import { compactCoderMessages } from '../lib/agentic/coder/workspace.mjs';

const tools = [{ type: 'function', function: { name: 'lookup', description: 'Find a record',
  parameters: { type: 'object', properties: { id: { type: 'string' } } } } }];
const flow = { tools, messages: [{ role: 'user', content: 'Look up a record' }], useConfiguredReasoning: true };
const config = { model: 'gpt-5.4', baseUrl: 'https://api.openai.com/v1', reasoningEffort: 'low' };

test('native agent tools retain configured effort and continue calls without persisting private response data', async () => {
  const requests = [], receipts = [];
  const fixture = { type: 'reasoning', id: 'rs_example', summary: [], encrypted_content: 'opaque-fixture' };
  const response = { status: 'completed', output: [fixture,
    { type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"id":"entry"}' }],
    usage: { input_tokens: 123, output_tokens: 37 } };
  const llm = createAgenticLlm({ config, onReceipt: r => receipts.push(r),
    async fetchImpl(url, opts) {
      requests.push({ path: url.pathname, ...JSON.parse(opts.body) });
      if (requests.length === 1) return Response.json(response);
      return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'done' }] }], usage: { input_tokens: 240, output_tokens: 18 } });
    } });
  const start = await llm.chat(flow);
  assert.equal(requests[0].path, '/v1/responses');
  assert.equal(requests[0].store, false);
  assert.equal(requests[0].reasoning.effort, 'low');
  assert.equal(requests[0].tools[0].name, 'lookup');
  assert.equal(requests[0].tools[0].strict, false);
  assert.equal(requests[0].max_output_tokens, 8192);
  assert.equal(start.finishReason, 'tool_calls');
  assert.equal(start.toolCalls[0].arguments.id, 'entry');
  const messages = [...flow.messages, buildAssistantMessage(start), { role: 'tool', tool_call_id: 'call_abc', content: 'result' }];
  const final = await llm.chat({ ...flow, messages: compactCoderMessages(messages) });
  assert.deepEqual(requests[1].input[1], fixture);
  assert.equal(requests[1].input[2].call_id, 'call_abc');
  assert.deepEqual(requests[1].input[3], { type: 'function_call_output', call_id: 'call_abc', output: 'result' });
  assert.equal(final.content, 'done');
  assert.equal(final.finishReason, 'stop');
  assert.deepEqual(receipts.map(r => [r.inputTokens, r.outputTokens]), [[123, 37], [240, 18]]);
  assert.doesNotMatch(JSON.stringify({ messages, start, final, receipts }), /opaque-fixture|encrypted_content|rs_example/u);
});

test('compatible gateways, plain requests and disabled effort retain their existing Chat route', async () => {
  for (const [extra, input] of [[{ baseUrl: 'https://example.invalid/v1' }, flow], [{}, { messages: [] }], [{ reasoningEffort: 'none' }, flow]]) {
    const llm = createAgenticLlm({ config: { ...config, ...extra }, async fetchImpl(url) {
      assert.equal(url.pathname, '/v1/chat/completions');
      return Response.json({ choices: [{ message: { content: 'chat' }, finish_reason: 'stop' }] });
    } });
    assert.equal((await llm.chat(input)).content, 'chat');
  }
});

test('partial native function calls never run, provider errors and credential echoes retain error receipts', async () => {
  const receipts = [];
  const results = [
    { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'function_call', call_id: 'c', name: 'lookup', arguments: '{"id"' }], usage: { input_tokens: 45, output_tokens: 76 } },
    { status: 'failed', error: { message: 'untrusted body' } },
    { status: 'completed', output: [{ type: 'function_call', call_id: 'c', name: 'lookup', arguments: '{"id":"fixture-secret"}' }] },
  ];
  const llm = createAgenticLlm({ config: { ...config, apiKey: 'fixture-secret' }, onReceipt: r => receipts.push(r),
    fetchImpl: async () => Response.json(results.shift()) });
  const incomplete = await llm.chat(flow);
  assert.equal(incomplete.finishReason, 'length');
  assert.equal(incomplete.toolCalls.length, 0);
  await assert.rejects(llm.chat(flow), { code: 'invalid_model_response' });
  await assert.rejects(llm.chat(flow), { code: 'credential_response' });
  assert.equal(receipts.length, 3);
  assert.equal(receipts[0].outputTokens, 76);
  assert.doesNotMatch(JSON.stringify(receipts), /untrusted body|fixture-secret/u);
});
