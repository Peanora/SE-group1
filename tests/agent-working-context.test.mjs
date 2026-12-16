import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateMessagesTokens, estimateTokens } from '../lib/agentic/context-budget.mjs';
import { buildCoderUserPrompt, CODER_TOOLS } from '../lib/agentic/prompts/coder.mjs';

const prefix = [{ role: 'system', content: 'immutable runtime' }, { role: 'user', content: 'retain this raw requirement' }];
const pair = (id, name, args, output) => [
  { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  { role: 'tool', tool_call_id: id, content: JSON.stringify(output) },
];
const read = (id, path, body) => pair(id, 'read_file', { path }, { ok: true, path, startLine: 1, endLine: 3, content: body });
const edit = (id, path, ok) => pair(id, 'edit_file', { path, before: 'X', after: 'Y' }, { ok, path, error: ok ? undefined : 'anchor not found' });
const windowOf = async (...args) => (await import('../lib/agentic/coder/working-context.mjs')).coderWindow(...args);
const assistant = async (...args) => (await import('../lib/agentic/assistant/window.mjs')).assistantWindow(...args);

test('managed turns budget the actual tool list, preserve the last complete group and JSON even with huge results', async () => {
  const data = Array.from({ length: 8 }, (_, i) => read('f' + i, 'src/f' + i + '.mjs', 'const marker = 42;\n' + '示例代码'.repeat(12000) + '\nexport default marker;'));
  const batch = [{ role: 'assistant', tool_calls: data.flatMap(d => d[0].tool_calls) }, ...data.map(d => d[1])];
  const input = [...prefix, ...batch], before = structuredClone(input);
  const { messages, stats } = await windowOf(input, CODER_TOOLS, { budget: 5200 });
  assert.deepEqual(input, before);
  assert.deepEqual(messages.slice(0, 2), prefix);
  assert.deepEqual(messages.filter(x => x.role === 'tool').map(x => x.tool_call_id), batch[0].tool_calls.map(x => x.id));
  for (const m of messages.filter(x => x.role === 'tool')) assert.ok(JSON.parse(m.content).truncated);
  assert.equal(stats.sent, estimateMessagesTokens(messages, CODER_TOOLS));
  assert.ok(stats.sent <= 5200 && stats.sent < stats.before / 10);
  assert.ok(stats.schema > 0);
});

test('last successful write invalidates even a small stale read. Failed write cannot invalidate or claim ownership', async () => {
  for (const ok of [true, false]) {
    const input = [...prefix, ...read('a', 'src/app.mjs', 'old private text'), ...edit('b', 'src/app.mjs', ok)];
    const out = await windowOf(input, []);
    assert.equal(JSON.stringify(out.messages).includes('old private text'), !ok);
    assert.equal(out.stats.invalidated, ok ? 1 : 0);
    if (!ok) assert.match(JSON.stringify(out.messages), /anchor not found/);
  }
});

test('turn memory retains path, recent diagnostics and steering without accumulating old file bodies or dangling calls', async () => {
  const input = [...prefix, ...edit('prev', 'src/kept.mjs', true)];
  for (let n = 0; n < 38; n++) input.push(...read(String(n), 'src/latest.mjs', 'uniqueCurrent\n' + 'x'.repeat(2500)));
  input.push(...pair('bad', 'run_self_check', {}, { ok: false, sourceHash: 'commitX', tests: { failed: 1, cases: Array(600).fill('irrelevant'), failures: [{ name: 'real failure', message: 'missing release' }] } }));
  input.push({ role: 'user', content: 'change approach and focus' });
  const { messages, stats } = await windowOf(input, [], { budget: 3300 });
  const text = JSON.stringify(messages);
  assert.match(text, /src\/kept.mjs/);
  assert.match(text, /missing release/);
  assert.match(text, /commitX/);
  assert.match(text, /change approach and focus/);
  assert.equal(text.match(/uniqueCurrent/g)?.length, 1);
  assert.ok(stats.duplicates > 0 && stats.sent <= 3300 && stats.removed > 0);
  assert.deepEqual(messages.flatMap(m => m.tool_calls ?? []).map(c => c.id), messages.filter(m => m.role === 'tool').map(m => m.tool_call_id));
});

test('oversized immutable inputs fail before calling a provider rather than silently losing user constraints', async () => {
  await assert.rejects(windowOf(prefix, CODER_TOOLS, { budget: 10 }), { code: 'context_budget_exceeded' });
  await assert.rejects(assistant({ permissions: { required: ['x'.repeat(8000)] } }, 'system', 'task', 400), { code: 'context_budget_exceeded' });
});

test('general agent preserves exact task, permissions, review source and most recent failure across history pressure', async () => {
  const repeated = { tool: 'read', ok: true, result: 'stale '.repeat(2800) };
  const data = { history: Array(12).fill({ goal: 'past'.repeat(4000) }), project: { summary: 'a'.repeat(18000) },
    latest: [repeated, repeated, { tool: 'check', ok: false, error: 'working file missing' }],
    permissions: { readOnly: true, remaining: 2, required: ['proof.txt'] },
    workflow: { id: 'wf', verified: true, archive: 'proof-hash', work: { tasks: Array(20).fill('x'.repeat(2000)) } } };
  const { messages, stats } = await assistant(data, 'policy', '请保留原意', 3000);
  assert.equal(messages.at(-1).content, '请保留原意');
  assert.equal(messages[0].content, 'policy');
  const context = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
  assert.deepEqual(context.permissions, data.permissions);
  assert.equal(context.latest.at(-1).error, 'working file missing');
  assert.equal(context.workflow.archive, data.workflow.archive);
  assert.ok(stats.sent <= 3000 && stats.duplicates >= 1);
});

test('working assignment prioritizes approver notes, test conflicts and actual endpoint contracts over duplicate planning prose', () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ id: 'REQ-' + i, title: 'record ' + i, description: '长篇背景'.repeat(300) }));
  const contract = { method: 'POST', path: '/api/keep-actual', response: '{ ok, name }' };
  const prompt = buildCoderUserPrompt({ focused: true, requirements: 'keep business rule', spec: { apiRoutes: [contract], requirements: items },
    taskPlan: { tasks: items.map(t => ({ ...t, acceptance: t.description })) },
    retryNote: 'preserve operator note', feedback: { reviewGaps: [{ key: 'disputed-case', target: 'http.test.mjs:42' }],
      blockingIssues: [{ key: 'fix', target: 'src/one.mjs', title: 'wrong amount', detail: 'repair logic' }] } });
  assert.ok(estimateTokens(prompt) <= 6000);
  for (const detail of ['keep business rule', '/api/keep-actual', 'preserve operator note', 'disputed-case', 'wrong amount', 'query_facts']) assert.ok(prompt.includes(detail), detail);
});

test('a mutation invalidates search hits and self-checks but keeps hits in other files and the current revision', async () => {
  const input = [...prefix,
    ...pair('write1', 'write_file', { path: 'one.js', content: 'stale-body' }, { ok: true, path: 'one.js' }),
    ...pair('search', 'grep_search', {}, { ok: true, matches: [
      { path: 'one.js', text: 'obsolete' }, { path: 'two.js', text: 'still correct' }] }),
    ...pair('check', 'run_self_check', {}, { ok: true, sourceHash: 'before', note: 'obsolete check' }),
    ...pair('write2', 'write_file', { path: 'one.js', content: 'y'.repeat(5000) },
      { ok: true, path: 'one.js', revision: 'fresh', outline: 'exports:[render]' })];
  const { messages, stats } = await windowOf(input, []);
  assert.equal(stats.invalidated, 3);
  const body = JSON.stringify(messages);
  assert.doesNotMatch(body, /stale-body|obsolete|yyyyyyyy/);
  assert.match(body, /still correct/);
  assert.match(body, /fresh/);
  assert.match(body, /render/);
  const noChange = [...prefix, ...read('get', 'one.js', 'same content'),
    ...pair('same', 'edit_file', { path: 'one.js' }, { ok: true, unchanged: true })];
  assert.match(JSON.stringify((await windowOf(noChange, [])).messages), /same content/);
});

test('recovered window stats contain no provider payload or user text', async () => {
  const { summarizeWindows } = await import('../lib/agentic/working-set.mjs');
  const receipts = [{ contextWindow: { sent: 4000, before: 7000, removed: 3000, duplicates: 2, invalidated: 3, text: 'secret' } },
    { contextWindow: { sent: 2000, removed: 0 } }, {}];
  assert.deepEqual(summarizeWindows(receipts), { measured: 2, compacted: 1, estimatedRemoved: 3000,
    invalidated: 3, duplicates: 2, peakEstimate: 4000 });
});
