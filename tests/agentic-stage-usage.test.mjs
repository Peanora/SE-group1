import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDeliveryContext, cleanupDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { summarizeReceipts } from '../lib/agentic/llm.mjs';
import { buildPspPostmortemReport } from '../lib/agentic/reports.mjs';
import { handleProgressEvent } from '../lib/agentic/delivery/progress-tracker.mjs';
import { compactPlaywrightMessages } from '../lib/agentic/acceptance/playwright-agents.mjs';
import * as scope from '../lib/agentic/spec/scope-profile.mjs';

test('stage totals separate shared model roles and mark missing evidence', () => {
  const usage = summarizeReceipts([
    { role: 'review', purpose: 'design_review_gate', inputTokens: 10, outputTokens: 10 },
    { role: 'review', purpose: 'review', inputTokens: 70, outputTokens: 10 },
    { role: 'spec', purpose: 'meeting_vote_pm' },
    { role: 'verification', purpose: 'playwright_generator' },
    { role: 'verification', purpose: 'generate_http_script_1' },
  ]);
  assert.deepEqual(usage.byStage.map(row => [row.stage, row.sharePct]), [
    ['design_review', 20], ['review', 80], ['meeting', null], ['e2e_test', null], ['api_test', null],
  ]);
  assert.equal(usage.byStage[2].inputTokens, null);
  assert.match(buildPspPostmortemReport({ usage }).markdown, /独立审查.*80%/u);
  assert.equal(summarizeReceipts([{ role: 'coding', inputTokens: 0, outputTokens: 0 }]).byStage[0].sharePct, null);
});

test('trace refresh publishes resumed usage without changing phase', () => {
  const run = { automaticDelivery: { phase: 'coding', usage: { calls: 10 } } };
  const state = { emitSse() {}, applyRunMutation: async (_p, _r, fn) => fn(run) };
  handleProgressEvent(state, {}, { phase: 'trace_update', usage: { calls: 17 }, durationMs: 23000 });
  assert.deepEqual(run.automaticDelivery, { phase: 'coding', usage: { calls: 17 }, durationMs: 23000 });
});

test('live traces include previous receipts and active elapsed time once after resume', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'usage-resume-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const updates = [];
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'example', executable: null,
    resumeFrom: { priorDurationMs: 26800, priorReceipts: [{ role: 'spec', purpose: 'meeting_moderator_converge' }] },
    onProgress: event => updates.push(event),
    llmForRole: role => ({ chat: async ({ purpose }) => ({ receipt: { role, purpose, inputTokens: 2, outputTokens: 1 } }) }),
  });
  try {
    await ctx.guardedLlm('coding').chat({ purpose: 'coding_turn_1' });
    ctx.tracer.log('coding', 'info', 'test', 'updated');
    ctx.tracer.log('coding', 'info', 'test', 'same call');
    const last = updates.at(-1);
    assert.equal(last.usage.calls, 2);
    assert.equal(last.usage.unknownUsageCalls, 1);
    assert.ok(last.durationMs >= 26800);
    assert.deepEqual(last.usage.byStage.map(row => row.stage), ['meeting', 'coding']);
  } finally {
    await cleanupDeliveryContext(ctx);
  }
});

test('only clear small projects get a fast suggestion, even for short sensitive briefs', () => {
  assert.equal(scope.suggestWorkflow('一个本地待办清单，支持添加、勾选完成和删除。').template, 'fast');
  for (const text of ['', '做一个系统', '支持多人同时抢购最后一件商品', '支持管理员登录', '展示患者隐私信息', '支付后允许申请退款', '需求待定，后续再看', 'a'.repeat(400)]) {
    assert.equal(scope.suggestWorkflow(text).template, 'standard');
  }
});

test('a newer Playwright snapshot supersedes setup only, preserving the assignment and failure evidence', () => {
  const brief = 'User text ### Snapshot\nnever remove';
  const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: brief + '\nsetup details\n### Snapshot\nold state' }];
  assert.deepEqual(compactPlaywrightMessages(messages, 22000, undefined, { setupOffset: brief.length }), messages);
  messages.push({ role: 'tool', tool_call_id: '1', content: '### Snapshot\nnew state' });
  const compact = compactPlaywrightMessages(messages, 22000, undefined, { setupOffset: brief.length });
  assert.ok(compact[1].content.startsWith(brief + '\nsetup details'));
  assert.doesNotMatch(compact[1].content, /old state/u);
  assert.deepEqual(compact[2], messages[2]);
  assert.deepEqual(compactPlaywrightMessages(messages)[1], messages[1]);
});

test('coder prompts for verification after three write cycles and resets on a new path', async t => {
  const { runAgenticCoder } = await import('../lib/agentic/coder.mjs');
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'repeat-write-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const files = ['public/index.html', 'public/styles.css', 'public/app.js'];
  const sequence = [...files, ...files, 'src/app.mjs', ...files, ...files, ...files, 'tests/app.test.mjs'];
  const nudges = [];
  let turn = 0;
  const llm = { chat: async ({ purpose, messages }) => {
    if (messages.at(-1).content.includes('Repeated file writes')) nudges.push(turn);
    const args = { path: sequence[turn++], content: '/* revision ' + turn + ' */' };
    return { content: '', toolCalls: [{ id: 'w' + turn, name: 'write_file', arguments: args,
      argumentsText: JSON.stringify(args), parseError: null }],
    receipt: { role: 'coding', purpose, model: 'fixture', inputTokens: 1, outputTokens: 1 }, finishReason: 'tool_calls' };
  } };
  await runAgenticCoder({ rootDir, requirements: 'demo', llm, useSandbox: false, maxTurns: sequence.length });
  assert.deepEqual(nudges, [16]);
});

test('negative or incomplete counts never inflate known shares or turn unknowns into zero', () => {
  const usage = summarizeReceipts([
    { role: 'verification', purpose: 'playwright_healer', inputTokens: -3, outputTokens: 5 },
    { role: 'coding', inputTokens: 4, outputTokens: 6 },
    { role: 'coding', outputTokens: 6 },
  ]);
  assert.equal(usage.byRole.verification.inputTokens, null);
  assert.equal(usage.unknownUsageCalls, 2);
  assert.equal(usage.byStage[1].unknownUsageCalls, 1);
  assert.equal(usage.byStage[1].sharePct, 100);
});

test('setup compaction preserves later sections and numeric maxChars compatibility', () => {
  const messages = [{ role: 'system' }, { role: 'user', content: 'brief\n### Snapshot\nold\n### Error\nkeep' },
    { role: 'tool', content: '### Snapshot\n' + 'a'.repeat(17000) }];
  const small = compactPlaywrightMessages(messages, 10000, undefined, { setupOffset: 5 });
  assert.match(small[1].content, /### Error\nkeep/u);
  assert.doesNotMatch(small[1].content, /old/u);
  assert.ok(small[2].content.length < 9500);
  assert.ok(compactPlaywrightMessages(messages, 24000)[2].content.length > 10000);
});

test('meeting events retain their stage when the workflow advances to design', () => {
  const run = {};
  const state = { emitSse() {}, persistRunState: async (_p, _r, _patch, mutate) => mutate(run, 'now') };
  for (const phase of ['meeting', 'meeting_ready']) handleProgressEvent(state, {}, { phase });
  assert.deepEqual(run.events.map(event => event.stageId), ['meeting', 'meeting']);
});

test('a journal failure still publishes one receipt and mirrors the log without retrying', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'usage-log-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const logs = [], updates = [];
  let calls = 0;
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'example', executable: null,
    saveReceipt() { throw new Error('disk unavailable'); },
    saveLog: (_node, entry) => logs.push(entry.category),
    onProgress: event => updates.push(event),
    llmForRole: role => ({ chat: async () => {
      calls++;
      return { receipt: { role, inputTokens: 10, outputTokens: 8 } };
    } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  await ctx.guardedLlm('coding').chat({ purpose: 'coding_turn_1' });
  assert.deepEqual(logs, ['usage_journal_failed']);
  assert.equal(calls, 1);
  assert.equal(updates.at(-1).usage.calls, 1);
});

test('snapshot references in logs cannot erase setup or following notes', () => {
  const original = 'brief\n### Snapshot\n```yaml\n- button\n```\nplain notes\n## Requirements\nimportant';
  const messages = [{ role: 'system' }, { role: 'user', content: original },
    { role: 'tool', content: 'Did not find ### Snapshot in the tool response' }];
  assert.deepEqual(compactPlaywrightMessages(messages, 22000, undefined, { setupOffset: 5 }), messages);
  messages.push({ role: 'tool', content: '### Snapshot\nnew' });
  const result = compactPlaywrightMessages(messages, 22000, undefined, { setupOffset: 5 });
  assert.match(result[1].content, /plain notes\n## Requirements\nimportant/u);
  assert.doesNotMatch(result[1].content, /- button/u);
  assert.equal(result[2].content, messages[2].content);
  const tools = [{ role: 'tool', content: original }, messages.at(-1)];
  assert.match(compactPlaywrightMessages(tools)[0].content, /plain notes/u);
});

test('unknown receipts with zero placeholders remain unknown and never reduce duration', () => {
  const usage = summarizeReceipts([{ role: 'coding', inputTokens: 0, outputTokens: 0, durationMs: -5, usageKnown: false }]);
  assert.equal(usage.totalDurationMs, 0);
  assert.equal(usage.inputTokens, null);
  assert.equal(usage.unknownUsageCalls, 1);
});

test('workflow advice distinguishes a query string from ambiguity and detects balance changes', () => {
  assert.equal(scope.suggestWorkflow('实现 GET /a?x=1 的查询接口，大小写不敏感').template, 'fast');
  assert.equal(scope.suggestWorkflow('用户购买后从本人余额中自动扣款并记录流水').template, 'standard');
});
