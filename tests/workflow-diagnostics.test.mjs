import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { compactCoderMessages } from '../lib/agentic/coder/workspace.mjs';
import { probeHeadlessEdgeSmoke } from '../lib/agentic/coder/browser-probe.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';

const turn = (id, name, args, data) => [
  { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  { role: 'tool', tool_call_id: id, content: JSON.stringify(data) },
];

test('shrink stale edits and snapshots before 18 messages while preserving pairing, fresh source and failure diagnostics', () => {
  const path = 'public/app.js';
  const messages = [
    { role: 'system', content: 'tools' }, { role: 'user', content: 'Build the approved plan' },
    ...turn('m1', 'read_file', { path }, { ok: true, path, content: 'old-body'.repeat(4800) }),
    ...turn('m2', 'edit_file', { path, oldText: 'obsolete'.repeat(4200), newText: 'edited'.repeat(4100) }, { ok: true }),
    ...turn('m3', 'read_file', { path }, { ok: true, path, content: 'new-body'.repeat(2200) }),
    ...turn('m4', 'run_self_check', {}, { ok: false, error: 'failed on /api/auth/me' }),
  ];
  const original = structuredClone(messages);
  const result = compactCoderMessages(messages);
  assert.ok(JSON.stringify(result).length < 32_000);
  assert.deepEqual(messages, original);
  assert.deepEqual(result.slice(0, 2), original.slice(0, 2));
  assert.deepEqual(result.slice(-4), original.slice(-4));
  assert.deepEqual(result.map(m => m.tool_call_id ?? m.tool_calls?.[0].id), messages.map(m => m.tool_call_id ?? m.tool_calls?.[0].id));
  assert.doesNotMatch(JSON.stringify(result), /old-body|obsolete/u);
});

test('context differentiates received input from tool history and reports clipping without recording credentials', () => {
  const tracer = createPipelineTracer();
  const messages = [{ role: 'system', content: 'role' }, { role: 'user', content: 'a'.repeat(15_000) },
    ...turn('t', 'read_file', { path: 'src/app.mjs' }, { ok: true, content: 'Authorization: Bearer private-diagnostic-value' })];
  for (let i = 0; i < 24; ++i) tracer.recordPrompt('coding', { messages, role: 'coding', purpose: 'retry' });
  const node = tracer.snapshot().coding;
  const current = node.promptsSent.at(-1);
  assert.equal(current.messageCount, 4);
  assert.equal(node.promptCount, 24);
  assert.equal(current.callIndex, 24);
  assert.equal(current.truncated, true);
  assert.equal(current.exchanges.at(-1).name, 'read_file');
  assert.doesNotMatch(JSON.stringify(current), /private-diagnostic-value/u);
});

test('smoke exposes an authentication request loop without leaking query data or accepting it as a normal anonymous page', async t => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/')) return res.writeHead(401).end('{}');
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<body>Log in<script>setInterval(()=>fetch("/api/me?secret=private-query"),100)</script></body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await probeHeadlessEdgeSmoke({ url: 'http://127.0.0.1:' + server.address().port, timeoutMs: 5500 });
  assert.equal(result.ok, false);
  assert.match(result.error, /401.*\/api\/me/u);
  assert.doesNotMatch(result.error, /private-query/u);
});

test('transport reset retries once, accounts for both receipts, honors cancellation and never retries a model response', async t => {
  const { createDeliveryContext, cleanupDeliveryContext } = await import('../lib/agentic/nodes/context.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const rootDir = await mkdtemp(join(tmpdir(), 'reconnect-'));
  const errors = ['UND_ERR_SOCKET', null, 'ECONNRESET', 'ECONNRESET', 'invalid_model_response'];
  let calls = 0;
  const ctx = await createDeliveryContext({ rootDir, requirements: 'transport fixture',
    llmForRole: () => ({ async chat() {
      const code = errors[calls++];
      if (!code) return { content: 'ok', receipt: { usageKnown: true } };
      throw Object.assign(new Error('transport', { cause: { code } }), { receipt: { usageKnown: false } });
    } }),
  });
  t.after(async () => { await cleanupDeliveryContext(ctx); await rm(rootDir, { recursive: true, force: true }); });
  const model = ctx.guardedLlm('verification');
  assert.equal((await model.chat({ purpose: 'playwright_planner' })).content, 'ok');
  assert.deepEqual(ctx.allReceipts.map(r => r.usageKnown), [false, true]);
  await assert.rejects(model.chat({}), /transport/u);
  assert.equal(calls, 4);
  await assert.rejects(model.chat({}), /transport/u);
  assert.equal(ctx.totalCalls, 5);
  assert.equal(ctx.allReceipts.length, 5);
  await assert.rejects(model.chat({ signal: AbortSignal.abort(new Error('cancelled')) }), /cancelled/u);
  assert.equal(calls, 5);
});

test('Edge smoke rejects undefined counters, while a literal in a record or a hidden counter is safe', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<body><span data-testid="device-name">undefined</span>'
      + '<strong hidden data-testid="stat-other">NaN</strong>'
      + '<strong data-testid="stat-pending-value">' + value + '</strong></body>');
  });
  let value = 'undefined';
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const bad = await probeHeadlessEdgeSmoke({ url });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /stat-pending-value.*undefined/u);
  value = '0';
  const good = await probeHeadlessEdgeSmoke({ url });
  assert.equal(good.ok, true, good.error);
});
