import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { archivePrompt } from '../lib/agentic/delivery/prompt-archive.mjs';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';
import { CODEX_MODEL_ENDPOINT, selectModelFetch } from '../lib/core/codex-provider.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const selection = { executor: 'managed', targetId: 'codex-local', model: 'fixture', reasoningEffort: 'high' };
const candidate = { candidateCommit: 'a'.repeat(40), sourceHash: 'b'.repeat(64) };
const ok = { verdict: 'pass', summary: 'Reviewed', issues: [] };
const block = { verdict: 'fail', summary: 'Real defect', issues: [
  { key: 'oversize', category: 'code_defect', severity: 'blocking', title: 'Invalid state', detail: 'Unusable equipment.', target: 'src/mod1.mjs' },
] };
function context() {
  const report = { passed: 1, failed: 0, cases: [{ name: 'checked', passed: true }], failures: [], repairNotes: [] };
  return {
    ...candidate, seat: null, requirements: 'Inspect the accepted application.', attempt: 2,
    candidateFiles: Array.from({ length: 4 }, (_, i) => ({ path: 'src/mod' + i + '.mjs',
      content: 'export const m' + i + ' = "' + 'x'.repeat(62000) + '";' })),
    httpTestCode: '', browserTestCode: '', reviewScope: { mode: 'full', changes: [] },
    executionResult: { allPassed: true, sourceUnchanged: true, terminationConfirmed: true, http: report, browserSuite: report },
    resolvedStaticAudit: { passed: true, metrics: { totalSloc: 4 }, lint: { status: 'completed', findings: [] } },
    previousIssues: [], bugTracker: [], receipts: [], knowledge: null,
  };
}

async function interrupted(t, preview = r => r) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tf-review-interruption-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const input = context();
  const trace = { nodeId: 'review', status: 'failed', attempt: 2,
    inputContext: { reviewMode: 'single_agent', ...candidate }, promptIndex: [] };
  const cp = { priorNodeTraces: { review: trace }, priorReceipts: [],
    greenfieldSnapshot: { execution: { candidate, attemptNumber: 2, stage: { nodeId: 'e2e_test',
      execution: input.executionResult, scripts: { httpHash: hash(''), browserHash: hash('') } } } } };
  await assert.rejects(runReviewSeat({ ...input, llm: { async chat({ purpose, messages }) {
    const callIndex = cp.priorReceipts.length + 1;
    const receipt = { ...selection, purpose, nodeId: 'review', inputTokens: 200, outputTokens: 20, durationMs: 5 };
    if (callIndex === 3) {
      cp.priorReceipts.push({ ...receipt, error: 'provider_error', usageKnown: false });
      throw Error('lost response');
    }
    cp.priorReceipts.push({ ...receipt, finishReason: 'stop', usageKnown: true });
    const answer = JSON.stringify(callIndex === 1 ? ok : block);
    trace.promptIndex.push(archivePrompt(dir, 'review', { ...receipt, callIndex, role: 'review', fullPrompt: true,
      messageCount: 2, totalChars: JSON.stringify(messages).length, systemPrompt: messages[0].content,
      userPrompt: messages[1].content, responsePreview: preview(answer, callIndex) }));
    return { content: answer, receipt };
  } } }), /lost response/u);
  return { dir, cp };
}

test('an interrupted split review reuses only verified identical shards and retains blocking findings and full coverage', async t => {
  const { resumeReview } = await import('../lib/agentic/review/continuation.mjs');
  const { dir, cp } = await interrupted(t);
  const reviewPrefix = await resumeReview(dir, cp, selection, selection);
  assert.equal(reviewPrefix.entries.length, 2);
  const calls = [];
  const input = context();
  const result = await runReviewSeat({ ...input, reviewPrefix, llm: { async chat({ purpose }) {
    calls.push(purpose);
    return { content: JSON.stringify(ok), receipt: { role: 'review', purpose } };
  } } });
  assert.equal(calls[0], 'independent_review_shard_3');
  assert.equal(input.receipts.length, calls.length);
  assert.equal(result.shardCount, calls.length + 2);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.blockingCount, 1);
  assert.equal(result.issues[0].key, 'oversize');
  for (const changes of [{ requirements: 'New requirements' }, { httpTestCode: 'changed' },
    { browserTestCode: 'replaced' }, { sourceHash: 'c'.repeat(64) }, { candidateCommit: 'e'.repeat(40) }]) {
    let first;
    await assert.rejects(runReviewSeat({ ...input, ...changes, reviewPrefix, llm: { async chat({ purpose }) {
      first = purpose; throw Error('start fresh');
    } } }), /start fresh/u);
    assert.equal(first, 'independent_review');
  }
});

test('a new model, corrupt archive, stale attempt, partial or untrusted content cannot supply a review verdict', async t => {
  const { resumeReview } = await import('../lib/agentic/review/continuation.mjs');
  const { dir, cp } = await interrupted(t);
  const again = (c, changed = selection) => resumeReview(dir, c, selection, changed);
  for (const edit of [{ reasoningEffort: 'medium' }, { targetId: 'other' }, { model: 'different' }])
    assert.equal(await again(cp, { ...selection, ...edit }), null);
  for (const mutate of [
    c => { c.priorReceipts[0].error = 'invalid'; },
    c => { c.priorReceipts[1].usageKnown = false; },
    c => { c.priorNodeTraces.review.attempt++; },
    c => { c.priorNodeTraces.review.promptIndex[0].sha256 = hash('stale'); },
    c => { c.priorNodeTraces.review.inputContext.sourceHash = 'c'.repeat(64); },
  ]) {
    const c = structuredClone(cp);
    mutate(c);
    assert.equal(await again(c), null);
  }
  for (const bad of ['[redacted]', '{"verdict":"pass"', ' '.repeat(4000)]) {
    const row = await interrupted(t, value => value + bad);
    assert.equal(await resumeReview(row.dir, row.cp, selection, selection), null);
  }
});

test('non-text events, empty text and incomplete turns have distinct fixed errors and none can authorize continuation', async () => {
  const config = { baseUrl: CODEX_MODEL_ENDPOINT, apiKey: '', codexExecutable: process.execPath, model: 'fixture' };
  const secret = 'untrusted-raw-data';
  const start = [{ type: 'thread.started', thread_id: 'x' }, { type: 'turn.started' }];
  for (const [tail, expected] of [[[], /结束事件/u], [[{ type: 'turn.completed' }], /有效文本/u],
    [[{ type: 'item.completed', item: { type: 'command_execution', command: secret } }], /非文本事件/u],
    [[{ type: 'item.completed', item: { type: 'error', message: secret } }], /错误事件/u],
    [[{ type: 'turn.failed', error: { message: secret } }], /报告失败/u]]) {
    const send = selectModelFetch(config, null, async (_file, args) => ({
      exitCode: 0, terminationConfirmed: true, truncated: false, stderr: '',
      stdout: args[0] === 'login' ? 'Logged in using ChatGPT' : [...start, ...tail].map(e => JSON.stringify(e)).join('\n'),
    }));
    await assert.rejects(send(CODEX_MODEL_ENDPOINT + '/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: 'fixture', messages: [{ role: 'user', content: 'test' }], max_tokens: 120 }),
    }), e => e.code === 'codex_receipt_invalid' && expected.test(e.message) && !e.message.includes(secret));
  }
});
