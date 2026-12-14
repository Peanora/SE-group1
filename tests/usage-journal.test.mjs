import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, appendFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { summarizeReceipts } from '../lib/agentic/llm.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { recordUsage, recoverUsage } from '../lib/agentic/delivery/usage-journal.mjs';

const record = { role: 'review', model: 'mock', purpose: 'review', inputTokens: 7, outputTokens: 3,
  durationMs: 15, finishReason: 'stop', usageKnown: true, prompt: 'private prompt', headers: 'private headers' };

async function folder(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-receipts-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('recover only newer receipts in order, including equal token counts, across partial writes and retries', async t => {
  const dir = await folder(t);
  const file = path.join(dir, 'model-usage.jsonl');
  const previous = { priorReceipts: [record] };
  assert.equal(recoverUsage(dir, previous), previous);
  recordUsage(dir, 1, record);
  await appendFile(file, '{"index":2,"rece');
  recordUsage(dir, 2, record);
  recordUsage(dir, 2, record);
  recordUsage(dir, 3, { role: 'coding', error: 'private exception', usageKnown: false });
  assert.doesNotMatch(await readFile(file, 'utf8'), /private|headers|prompt/i);
  const restored = recoverUsage(dir, previous);
  const usage = summarizeReceipts(restored.priorReceipts);
  assert.equal(previous.priorReceipts.length, 1);
  assert.equal(usage.calls, 3);
  assert.equal(usage.unknownUsageCalls, 1);
  assert.equal(usage.inputTokens, 14);
  assert.deepEqual(recoverUsage(dir, restored), restored);
  assert.equal(recoverUsage(dir, null), null);
});

test('model errors survive the next resume even without a new snapshot and count toward an explicit budget', async t => {
  const dir = await folder(t);
  let calls = 0;
  const options = {
    rootDir: dir, requirements: 'demo',
    llmForRole: () => ({ async chat() {
      if (++calls === 1) return { content: 'ok', receipt: record };
      throw Object.assign(new Error('interrupted'), { receipt: { role: 'review', error: 'interrupted' } });
    } }),
    saveReceipt: (i, r) => recordUsage(dir, i, r), budget: { maxTotalCalls: 2 },
  };
  const ctx = await createDeliveryContext(options);
  t.after(() => cleanupDeliveryContext(ctx));
  const model = ctx.guardedLlm('review');
  await model.chat({});
  const checkpoint = { priorReceipts: [...ctx.allReceipts] };
  await assert.rejects(model.chat({}), /interrupted/u);
  const next = await createDeliveryContext({ ...options, resumeFrom: recoverUsage(dir, checkpoint) });
  t.after(() => cleanupDeliveryContext(next));
  assert.equal(next.allReceipts.length, 2);
  await assert.rejects(next.guardedLlm('review').chat({}), { code: 'budget_exceeded' });
  assert.equal(calls, 2);
});

test('an unavailable ledger cannot cause a second request or discard a successful reply', async t => {
  const rootDir = await folder(t);
  let writes = 0, calls = 0;
  const ctx = await createDeliveryContext({ rootDir, requirements: 'demo',
    llmForRole: () => ({ async chat() { calls++; return { content: 'paid reply', receipt: record }; } }),
    saveReceipt: () => { writes++; throw new Error('disk full'); },
  });
  t.after(() => cleanupDeliveryContext(ctx));
  assert.equal((await ctx.guardedLlm('review').chat({})).content, 'paid reply');
  assert.deepEqual([writes, calls, ctx.allReceipts.length], [1, 1, 1]);
});

test('uncheckpointed estimated input survives journal recovery and still consumes the input budget', async t => {
  const dir = await folder(t);
  recordUsage(dir, 1, { role: 'spec', purpose: 'meeting_vote_pm', estimatedInputTokens: 300, inputTokens: null });
  const restored = recoverUsage(dir, { priorReceipts: [] });
  const ctx = await createDeliveryContext({
    rootDir: dir, requirements: 'demo', resumeFrom: restored, budget: { maxTotalInputTokens: 300 },
    llmForRole: () => ({ chat: async () => assert.fail('over-budget call reached provider') }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  assert.equal(summarizeReceipts(ctx.allReceipts).inputTokens, null);
  assert.equal(ctx.contextTelemetry.exportLedgerState().totalEffectiveInputTokens, 300);
  await assert.rejects(ctx.guardedLlm('spec').chat({ messages: [{ role: 'user', content: 'hello' }] }), /budget/i);
});

test('recovery preserves cache hits but never counts them twice in stage token shares', async t => {
  const dir = await folder(t);
  recordUsage(dir, 1, { ...record, cachedInputTokens: 6 });
  recordUsage(dir, 2, { ...record, role: 'coding', cachedInputTokens: 0 });
  const usage = summarizeReceipts(recoverUsage(dir, { priorReceipts: [] }).priorReceipts);
  assert.equal(usage.cachedInputTokens, 6);
  assert.equal(usage.byRole.review.cachedInputTokens, 6);
  assert.equal(usage.inputTokens, 14);
  assert.deepEqual(usage.byStage.map(row => row.sharePct), [50, 50]);
});
