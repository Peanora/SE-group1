import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CONTEXT_BUDGETS,
  assembleBudgetedSlots,
  clipTextHeadTail,
  createContextTelemetry,
  estimateMessagesTokens,
  estimateTokens,
  planFileShards,
} from '../lib/agentic/context-budget.mjs';
import { buildRepoMap } from '../lib/agentic/coder/interface-index.mjs';
import { buildCoderSystemPrompt, buildCoderUserPrompt } from '../lib/agentic/prompts/coder.mjs';
import { compactCoderMessages } from '../lib/agentic/coder/workspace.mjs';
import { buildReviewMessages, planReviewShards } from '../lib/agentic/prompts/review.mjs';
import { reviewCandidateAndTests } from '../lib/agentic/acceptance/review.mjs';
import { compactPlaywrightMessages } from '../lib/agentic/acceptance/playwright-agents.mjs';
import { buildAcceptanceTestUserPrompt } from '../lib/agentic/prompts/acceptance.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';

test('token estimator distinguishes CJK and ASCII density and slot assembler enforces fail-closed required caps', () => {
  assert.ok(estimateTokens('中文需求分析文档') > estimateTokens('abc defg'));
  assert.ok(estimateMessagesTokens([{ role: 'user', content: 'hello world' }]) >= 8);
  assert.match(clipTextHeadTail('a'.repeat(5000), 400, 'sample'), /compacted from 5000 chars/u);

  const assembled = assembleBudgetedSlots({
    budgetTokens: 200,
    label: 'unit',
    slots: [
      { id: 'req', priority: 'required', content: 'Keep this contract intact.' },
      { id: 'low', priority: 'low', content: 'x'.repeat(2000) },
    ],
  });
  assert.equal(assembled.compacted, true);
  assert.ok(assembled.truncatedSections.includes('low'));
  assert.match(assembled.text, /Keep this contract intact/u);
  assert.ok(assembled.estimatedTokens <= 220);

  assert.throws(
    () => assembleBudgetedSlots({
      budgetTokens: 50,
      hardMaxTokens: 60,
      label: 'too_big',
      slots: [{ id: 'mandatory', priority: 'required', content: '中'.repeat(200) }],
    }),
    err => err?.code === 'context_budget_exceeded',
  );
});

test('repo map extracts exports, routes, SQLite tables, testids and fetches compactly', () => {
  const map = buildRepoMap([
    { path: 'src/db.mjs', content: 'export function initDb(db) { db.exec("CREATE TABLE IF NOT EXISTS todos (id INTEGER, title TEXT)"); }' },
    { path: 'src/app.mjs', content: 'export async function createApp() { const r = "/api/todos"; return r; }' },
    { path: 'public/app.js', content: 'const el = `<button data-testid="add-todo">Add</button>`; fetch("/api/todos");' },
  ]);
  assert.match(map, /src\/db\.mjs.*exports:\[initDb\].*tables:\[todos\]/u);
  assert.match(map, /src\/app\.mjs.*exports:\[createApp\].*routes:\[\/api\/todos\]/u);
  assert.match(map, /public\/app\.js.*testids:\[add-todo\].*fetch:\[\/api\/todos\]/u);
});

test('coder prompt and compaction strictly bound 90k-char raw requirements and skip irrelevant essays', () => {
  const backendSys = buildCoderSystemPrompt(
    { isFinalLayer: false, task: { writePaths: ['src/db.mjs'] } },
    false,
    { needsAuth: false },
  );
  const fullSys = buildCoderSystemPrompt(null, false, { needsAuth: true });
  assert.ok(backendSys.length < fullSys.length * 0.65);
  assert.doesNotMatch(backendSys, /Frontend Design Craft/u);

  const user = buildCoderUserPrompt({
    requirements: 'a'.repeat(90_000),
    spec: { requirements: [{ id: 'REQ-1', title: 'Todo' }] },
  });
  assert.ok(user.length < 15_000, `Expected bounded coder user prompt, got ${user.length}`);

  const raw = [
    { role: 'system', content: fullSys },
    { role: 'user', content: 'x'.repeat(90_000) },
    { role: 'assistant', content: 'working' },
    { role: 'user', content: 'continue' },
  ];
  const compacted = compactCoderMessages(raw);
  assert.ok(JSON.stringify(compacted).length < 40_000);
});

test('review sharding bounds 16x128KiB candidate repos and requires every shard to complete', async () => {
  const candidateFiles = Array.from({ length: 16 }, (_, i) => ({
    path: `src/mod${i}.mjs`,
    content: `export const mod${i} = "${'a'.repeat(128 * 1024)}";\n`,
  }));
  const shards = planFileShards(candidateFiles, { maxShardTokens: 14_000 });
  assert.ok(shards.length >= 16);
  for (const shard of shards) {
    assert.ok(shard.estimatedTokens <= 15_000, `Shard ${shard.shardIndex} exceeded cap: ${shard.estimatedTokens}`);
  }
  const singleShot = buildReviewMessages({
    candidateFiles,
    requirements: 'Build modules',
    httpTestCode: 'test',
    browserTestCode: 'test',
    executionResult: { http: {}, browserSuite: {} },
  });
  assert.ok(JSON.stringify(singleShot).length < 80_000, `Expected bounded review prompt, got ${JSON.stringify(singleShot).length}`);

  const smallFiles = Array.from({ length: 6 }, (_, i) => ({
    path: `src/part${i}.mjs`,
    content: `export function fn${i}() {\n${'  // padding line for deterministic sharding\n'.repeat(300)}  return ${i};\n}\n`,
  }));
  assert.ok(planReviewShards(smallFiles).length >= 2);
  let shardCalls = 0;
  const reviewRes = await reviewCandidateAndTests({
    llm: {
      async chat({ purpose }) {
        shardCalls += 1;
        return {
          content: JSON.stringify({ verdict: 'pass', summary: `Shard ${shardCalls} clean (${purpose})`, issues: [] }),
          receipt: { purpose, inputTokens: 1000, outputTokens: 100, usageKnown: true },
        };
      },
    },
    requirements: 'Multi-module app',
    candidateFiles: smallFiles,
    httpTestCode: 'import test from "node:test";',
    browserTestCode: '',
    executionResult: { allPassed: true, http: { ok: true, passed: 1, failed: 0, cases: [], failures: [] }, browserSuite: { ok: true, passed: 1, failed: 0, cases: [], failures: [] } },
    attempt: 1,
    round: 1,
    candidateCommit: 'a'.repeat(40),
    sourceHash: 'b'.repeat(64),
    parallelSeats: false,
  });
  assert.equal(shardCalls, planReviewShards(smallFiles).length);
  assert.equal(reviewRes.verdict, 'pass');
  assert.equal(reviewRes.complete, true);
  assert.equal(reviewRes.seats[0].sharded, true);
});

test('Playwright compaction trims oversized snapshots and historical tool acks while preserving tool_call pairing', () => {
  const messages = [
    { role: 'system', content: 'pw' },
    { role: 'user', content: 'run scenario' },
    { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'browser_click', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'Clicked button\n' + 'x'.repeat(8000) },
    { role: 'assistant', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'browser_snapshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: '### Snapshot\n' + 'old '.repeat(4000) },
    { role: 'assistant', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'browser_snapshot', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: '### Snapshot\n' + 'new '.repeat(8000) },
    { role: 'assistant', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'browser_click', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c4', content: 'ok' },
  ];
  const compacted = compactPlaywrightMessages(messages, 24_000);
  assert.equal(compacted.length, messages.length);
  assert.match(compacted[3].content, /compacted/u);
  assert.match(compacted[5].content, /Earlier snapshot omitted/u);
  assert.ok(compacted[7].content.length <= 18_200);
});

test('HTTP acceptance prompt prioritizes route-relevant backend files and attaches repo map when omitted', () => {
  const files = [
    { path: 'src/app.mjs', content: 'export async function createApp() { return "/api/todos"; }' },
    { path: 'src/todos.mjs', content: 'export function listTodos() { return []; }' },
    ...Array.from({ length: 8 }, (_, i) => ({
      path: `src/unrelated${i}.mjs`,
      content: `export const pad${i} = "${'z'.repeat(12_000)}";`,
    })),
  ];
  const prompt = buildAcceptanceTestUserPrompt({
    requirements: 'Todo API',
    spec: { requirements: [{ id: 'REQ-001', title: 'Todos' }], apiRoutes: ['GET /api/todos'] },
    candidateFiles: files,
    batch: { kind: 'http', ids: ['REQ-001'], routes: ['GET /api/todos'] },
  });
  assert.match(prompt, /Backend Repo Map/u);
  assert.match(prompt, /src\/todos\.mjs/u);
  assert.ok(estimateTokens(prompt) <= CONTEXT_BUDGETS.http_acceptance);
});

test('delivery context enforces maxTotalInputTokens budget and skips double retry when llm already retried', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-ctx-budget-'));
  let calls = 0;
  const ctx = await createDeliveryContext({
    rootDir,
    requirements: 'Budget check',
    budget: { maxTotalInputTokens: 2500 },
    llmForRole: () => ({
      async chat({ purpose }) {
        calls += 1;
        if (purpose === 'already_retried_transport') {
          const err = new Error('fetch failed', { cause: { code: 'ECONNRESET' } });
          err.transportRetriesHandled = true;
          throw err;
        }
        return {
          content: 'ok',
          receipt: { role: 'spec', purpose, inputTokens: 2000, outputTokens: 100, usageKnown: true },
        };
      },
    }),
  });
  t.after(async () => {
    await cleanupDeliveryContext(ctx);
    await rm(rootDir, { recursive: true, force: true });
  });

  const client = ctx.guardedLlm('spec');
  await assert.rejects(client.chat({ purpose: 'already_retried_transport', messages: [{ role: 'user', content: 'hi' }] }), /fetch failed/u);
  assert.equal(calls, 1, 'Should not double-retry when createAgenticLlm already handled transport retries');

  await client.chat({ purpose: 'first', messages: [{ role: 'user', content: 'hello' }] });
  await assert.rejects(
    client.chat({ purpose: 'second', messages: [{ role: 'user', content: 'x'.repeat(4000) }] }),
    err => err?.code === 'token_budget_exceeded',
  );
  const telemetry = createContextTelemetry();
  telemetry.record({ estimatedInputTokens: 500, actualInputTokens: 600, compacted: true, sharded: true, truncated: ['low'] });
  const snap = telemetry.snapshot();
  assert.equal(snap.peakCallTokens, 600);
  assert.equal(snap.compactedCount, 1);
  assert.equal(snap.shardedCalls, 1);
});

test('compactCoderMessages preserves immutable prefix and injects semantic turn memory without splitting tool pairs', () => {
  assert.equal(CONTEXT_BUDGETS.coder_turn, 48_000);
  const sys = { role: 'system', content: 'immutable system prompt' };
  const init = { role: 'user', content: 'immutable task brief' };
  const bigBody = 'x'.repeat(18_000);
  const messages = [
    sys,
    init,
    { role: 'assistant', content: 'step 1', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/db.mjs', content: bigBody }) } }] },
    { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: true, path: 'src/db.mjs', content: bigBody }) },
    { role: 'assistant', content: 'step 2', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'run_self_check', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ ok: true, passed: 12, summary: 'all green', log: bigBody }) },
    { role: 'assistant', content: 'step 3', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/app.mjs' }) } }] },
    { role: 'tool', tool_call_id: 'c3', content: JSON.stringify({ ok: true, path: 'src/app.mjs', startLine: 1, endLine: 20, content: bigBody }) },
    { role: 'assistant', content: 'step 4', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'public/app.js', content: 'ok' }) } }] },
    { role: 'tool', tool_call_id: 'c4', content: JSON.stringify({ ok: true, path: 'public/app.js' }) },
  ];
  const compacted = compactCoderMessages(messages, 4, 20_000, 12_000);
  assert.equal(compacted[0].content, sys.content);
  assert.equal(compacted[1].content, init.content);
  const summaryIdx = compacted.findIndex(m => m.role === 'user' && String(m.content).startsWith('[Compacted Turn Memory]'));
  assert.ok(summaryIdx >= 2, 'Expected semantic memory digest to be injected');
  assert.match(compacted[summaryIdx].content, /src\/db\.mjs/u);
  assert.match(compacted[summaryIdx].content, /Latest check before window: PASS/u);
  assert.equal(compacted[summaryIdx + 1]?.role, 'assistant', 'Summary must never split an assistant tool_calls from its tool reply');
});
