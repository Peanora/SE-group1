import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createCliConfig } from '../desktop/cli/model.mjs';
import { createAgenticLlm, summarizeReceipts } from '../lib/agentic/llm.mjs';
import { CODER_TOOLS } from '../lib/agentic/prompts/coder.mjs';
import { recordUsage, recoverUsage } from '../lib/agentic/delivery/usage-journal.mjs';

const mixedBatch = String.raw`{"calls":[{"name":"write_file","arguments":{"path":"src/good.mjs","content":"private_marker"}},{"name":"write_file","arguments":{"path":"tests/one.test.mjs","content":"const re = /base\.css/;"}}]}`;
const req = { role: 'coding', messages: [{ role: 'user', content: 'demo' }],
  tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }] };

function localClient(replies, onReceipt, injected = []) {
  const config = createCliConfig({ key: 'agy', model: 'offline', command: 'not-started', prefix: [] }, async () => {
    const result = { status: 'SUCCESS', response: replies.shift(), usage: { input_tokens: 40, output_tokens: 11, cache_read_tokens: 8 } };
    return { terminationConfirmed: true, exitCode: 0,
      stdout: [...injected, { event: 'result', result }].map(e => JSON.stringify(e)).join('\n') };
  });
  return createAgenticLlm({ config, onReceipt });
}

test('a bad escape rejects the whole batch before dispatch, preserves location, usage and a sanitized durable receipt', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-reply-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const receipts = [];
  const client = localClient([mixedBatch, mixedBatch.replace('\\.', '\\\\.')], r => recordUsage(dir, receipts.push(r), r));
  await assert.rejects(client.chat(req), e => {
    assert.equal(e.code, 'cli_tool_json');
    assert.equal(e.rejection.column, mixedBatch.indexOf('\\.') + 2);
    assert.equal(e.rejection.line, 1);
    assert.equal(e.rejection.executed, 0);
    assert.doesNotMatch(e.message + JSON.stringify(e), /private_marker|base|\.css/u);
    assert.equal(e.receipt.usageKnown, true);
    return true;
  });
  assert.equal(receipts.length, 1);
  const fixed = await client.chat(req);
  assert.equal(fixed.toolCalls.length, 2);
  assert.match(fixed.toolCalls[1].arguments.content, /base\\\.css/u);
  const restored = recoverUsage(dir, { priorReceipts: [] }).priorReceipts;
  assert.equal(restored[0].error, 'cli_tool_json');
  assert.equal(restored[0].cachedInputTokens, 8);
  const usage = summarizeReceipts(restored);
  assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens, usage.unknownUsageCalls], [2, 80, 22, 0]);
  assert.doesNotMatch(await readFile(path.join(dir, 'model-usage.jsonl'), 'utf8'), /private_marker|base\.css/u);
});

test('malformed arguments and forbidden calls have separate dispositions even with a valid CLI receipt', async () => {
  const local = localClient(['{"calls":[{"name":"write_file","arguments":"{}"}]}',
    '{"calls":[{"name":"shell","arguments":{}}]}', '{"calls":[]}']);
  await assert.rejects(local.chat(req), e => e.code === 'cli_tool_schema' && e.rejection.executed === 0);
  await assert.rejects(local.chat(req), e => e.code === 'cli_tool_forbidden' && !e.rejection && e.receipt.inputTokens === 40);
  await assert.rejects(local.chat({ ...req, toolChoice: 'none' }), e => e.code === 'cli_tool_forbidden' && !e.rejection);
});

test('a local tool in text-only mode is never a correctable JSON reply', async () => {
  const local = localClient([mixedBatch], undefined, [{ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file' } }]);
  await assert.rejects(local.chat(req), e => e.code === 'cli_native_forbidden' && !e.rejection
    && e.receipt.usageKnown === false && /本机工具/u.test(e.message));
});

test('a schema failure later in a batch rejects it before dispatch without echoing arguments', async () => {
  const good = { name: 'write_file', arguments: { path: 'src/app.mjs', content: 'private_marker' } };
  const calls = [
    { name: 'write_file', arguments: { path: 'tests/demo.mjs' } },
    { name: 'write_file', arguments: { path: 5, content: 'private_marker' } },
    { name: 'read_file', arguments: { path: 'src/app.mjs', startLine: 3.2 } },
    { name: 'list_files', arguments: { private_marker: 7 } },
    { name: 'query_facts', arguments: { reqIds: [null] } },
    { name: 'probe_browser', arguments: { steps: [{ action: 'forged_action' }] } },
  ];
  const client = localClient(calls.map(c => JSON.stringify({ calls: [good, c] })));
  for (const call of calls) {
    await assert.rejects(client.chat({ ...req, tools: CODER_TOOLS }), e => {
      assert.equal(e.code, 'cli_tool_schema', call.name);
      assert.equal(e.rejection.callIndex, 2);
      assert.equal(e.rejection.executed, 0);
      assert.doesNotMatch(e.message + JSON.stringify(e), /private_marker/u);
      return true;
    });
  }
  const forbidden = localClient([JSON.stringify({ calls: [calls[0], { name: 'exec', arguments: {} }] })]);
  await assert.rejects(forbidden.chat({ ...req, tools: CODER_TOOLS }), e => e.code === 'cli_tool_forbidden' && !e.rejection);
});

test('four synthetic writes with a bad stylesheet regex at column 25008 only dispatch after separate valid replies', async () => {
  const put = (path, content) => ({ name: 'write_file', arguments: { path, content } });
  const writes = [
    put('public/index.html', '<link rel="stylesheet" href="styles.css">'),
    put('public/styles.css', 'body { margin: 0 }'),
    put('public/app.js', '/*用于演练的内容*/'),
    put('tests/app.test.mjs', 'const pattern = /styles\\.css/;'),
  ];
  // Reproduce only the shape, location and escape with synthetic data.
  const corrupt = () => JSON.stringify({ calls: writes }).replace('styles\\\\.css', 'styles\\.css');
  writes[2].arguments.content += ' '.repeat(25008 - (corrupt().indexOf('\\.') + 2));
  const receipts = [], applied = [];
  const local = localClient([corrupt(), ...writes.map(w => JSON.stringify({ calls: [w] }))], r => receipts.push(r));
  const dispatch = async () => {
    const answer = await local.chat({ ...req, tools: CODER_TOOLS });
    for (const tool of answer.toolCalls) applied.push(tool.arguments);
  };
  await assert.rejects(dispatch(), e => e.rejection?.column === 25008 && e.rejection.executed === 0);
  assert.equal(applied.length, 0);
  for (let i = 0; i < writes.length; i++) await dispatch();
  assert.deepEqual(applied, writes.map(w => w.arguments));
  assert.equal(summarizeReceipts(receipts).calls, 5);
  assert.equal(summarizeReceipts(receipts).unknownUsageCalls, 0);
});
