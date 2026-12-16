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
  const partial = summarizeWindows([{ inputTokens: 9000, contextWindow: { sent: 4000, overlapLines: 11 } },
    { inputTokens: null, contextWindow: { sent: 6500 } }, { inputTokens: 22100 }]);
  assert.equal(partial.measured, 2);
  assert.equal(partial.peakEstimate, 6500);
  assert.equal(partial.reported, 1);
  assert.equal(partial.peakReported, 9000);
  assert.equal(partial.overlapLines, 11);
});

function ranged(id, startLine, endLine, make = n => 'row_' + n + ' = ' + '界'.repeat(34)) {
  const path = 'public/list.js';
  const content = Array.from({ length: endLine - startLine + 1 }, (_, i) => make(startLine + i)).join('\n');
  return pair(id, 'read_file', { path, startLine, endLine },
    { ok: true, path, startLine, endLine, totalLines: 243, content });
}

test('overlapping ranges retain each unique line once including both ends of a split result', async () => {
  const log = [...prefix, ...ranged('whole', 1, 65), ...ranged('inside', 18, 44), ...ranged('cross', 40, 55)];
  const original = structuredClone(log);
  const { messages, stats } = await windowOf(log, []);
  assert.deepEqual(log, original);
  const payload = JSON.stringify(messages);
  for (let i = 1; i <= 65; i++) assert.equal(payload.split('row_' + i + ' =').length, 2, 'duplicate or missing line ' + i);
  assert.equal(stats.overlapLines, 43);
  const { segments } = JSON.parse(messages.find(m => m.tool_call_id === 'whole').content);
  assert.deepEqual(segments.map(s => [s.startLine,s.endLine]), [[1,17],[56,65]]);
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['whole','inside','cross']);
  assert.ok(stats.removed > 1000);
});

test('compaction keeps new lines not visible in a clipped probe and does not equate mismatched content', async () => {
  const segment = n => n === 22 ? 'newest-tail-marker' : 'row-' + n;
  const log = [...prefix, ...ranged('target', 22, 22, segment),
    ...ranged('bulk', 1, 45, n => n === 22 ? segment(n) : 'dense'.repeat(500))];
  const { messages } = await windowOf(log, [], { budget: 1800 });
  assert.match(JSON.stringify(messages), /newest-tail-marker/);
  const diff = await windowOf([...prefix, ...ranged('first', 10, 14), ...ranged('other', 12, 16, n => 'other-' + n)], []);
  assert.equal(diff.stats.overlapLines ?? 0, 0);
  assert.match(JSON.stringify(diff.messages), /other-12/);
});

test('short tool results release unused space for large reads in the same batch', async () => {
  const one = ranged('many', 1, 35);
  const two = pair('tiny', 'list_files', {}, { ok: true, files: ['src/z.mjs'] });
  const input = [...prefix, { role: 'assistant', tool_calls: [one[0].tool_calls[0],two[0].tool_calls[0]] }, one[1], two[1]];
  const budget = estimateMessagesTokens(input, []) + 10;
  const { messages, stats } = await windowOf(input, [], { budget });
  assert.match(JSON.stringify(messages), /row_35 =/u);
  assert.ok(stats.sent <= budget);
});

test('submission state survives history loss and only applies to the exact revision checked', async () => {
  const stage = { full: true, browser: true, planned: ['README.md','src/app.mjs'], existing: new Set(['src/app.mjs']) };
  const input = [...prefix, ...pair('pass','run_self_check',{},{
    ok: true, sourceHash: 'pass-1', tests: { passed: 16, failed: 0 }, smoke: { status: 200 } })];
  for (let i = 0; i < 15; i++) input.push(...ranged('later-' + i, i + 1, i + 10));
  const view = async () => (await windowOf(input, [], { stage, budget: 2200 })).messages;
  const first = await view();
  assert.deepEqual(first.slice(0,2),prefix);
  assert.equal(first.at(-1).tool_call_id,'later-14');
  assert.match(first[2].content,/pass-1/);
  assert.match(first[2].content,/16/);
  assert.match(first[2].content,/probe_browser/);
  assert.match(first[2].content,/README\.md/);
  input.push(...pair('try','probe_browser',{}, {ok:false, error:'Step #4 (waitFor) failed',
    steps:[{ok:false,index:4,target:'picker-option',action:'waitFor'}]}));
  assert.match((await view())[2].content,/picker-option/);
  input.push(...pair('done','probe_browser',{}, {ok:true, steps:[{ok:true}]}));
  assert.doesNotMatch((await view())[2].content,/picker-option/);
  input.push(...pair('write','write_file',{path:'README.md'},{ok:true,path:'README.md',revision:'next-2'}));
  const changed = (await view())[2].content;
  assert.doesNotMatch(changed,/pass-1|picker-option|README\.md/);
  assert.match(changed,/run_self_check/);
  input.push(...pair('next','run_self_check',{}, {ok:true, sourceHash:'pass-3',tests:{passed:18}}));
  const latest = (await view())[2].content;
  assert.match(latest,/pass-3/);
  assert.doesNotMatch(latest,/pass-1/);
  assert.match(latest,/probe_browser/);
});

test('a single large requested fact stays identifiable with a useful preview and no false empty result', async () => {
  const full = {kind:'contract', factId:'API-099', versionHash:'v4', payload:{definition:'POST /services ' + 'large'.repeat(3500)}};
  const input = [...prefix, ...pair('lookup','query_facts',{ ids:['API-099'] },{ok:true,total:1,facts:[full]})];
  const { messages } = await windowOf(input, [], { budget: 690 });
  const receipt = JSON.parse(messages.at(-1).content);
  assert.ok(receipt.truncated);
  assert.equal(receipt.total,1);
  assert.equal(receipt.facts[0].factId,'API-099');
  assert.match(JSON.stringify(receipt.facts[0]),/POST \/services/);
});

test('repair remembers only observed test ids for unchanged UI, never inputs, API data or proof of a pass', async () => {
  const { updateBrowserHints, browserHints } = await import('../lib/agentic/coder/browser-hints.mjs');
  const files = [{path:'public/main.js',content:'page'}, {path:'src/app.mjs',content:'router'}];
  const probe = (target,ok) => ({steps:[{index:1,action:'waitFor',target,ok,error:ok ? null : 'Timeout 5000ms exceeded',value:'private-user-value'}],
    ok, responses:[{url:'secret-route'}]});
  const args = testId => ({steps:[{action:'waitFor',testId}]});
  const failed = updateBrowserHints(null, files, args('resource-1'), probe('resource-1',false));
  const fixed = updateBrowserHints(failed, files, args('resource-item-1'), probe('resource-item-1',true));
  const safe = updateBrowserHints(fixed, files, {steps:[{selector:'private-selector'}]},probe('private-selector',true));
  assert.doesNotMatch(JSON.stringify(safe), /private-|secret-route|responses|passed/);
  const copied = structuredClone(safe);
  const hints = browserHints(copied, [...files, {path:'src/db.mjs',content:'repaired'}]);
  assert.deepEqual(hints.observed,['resource-item-1']);
  assert.deepEqual(hints.timedOut,['resource-1']);
  const stage = { full:true, browser:true, hints };
  const checked = [...prefix,...pair('check','run_self_check',{},{ok:true,sourceHash:'review-2'})];
  const prompt = await windowOf(checked,[],{stage});
  assert.match(prompt.messages[2].content,/resource-item-1/);
  assert.match(prompt.messages[2].content,/probe_browser/);
  const changed = await windowOf([...checked,...edit('ui','public/main.js',true)],[],{stage});
  assert.doesNotMatch(JSON.stringify(changed.messages),/resource-item-1/);
  for (const path of ['src/app.mjs','public/main.js']) {
    assert.equal(browserHints(copied,files.map(f => f.path===path?{...f,content:'edited'}:f)),undefined);
  }
  const hidden = updateBrowserHints(safe,files,{steps:[{testId:'missing',state:'hidden',action:'waitFor'}]},probe('missing',true));
  assert.ok(!hidden.observed.includes('missing'));
  const now = updateBrowserHints(safe,files,args('resource-1'),probe('resource-1',true));
  assert.ok(!now.timedOut.includes('resource-1'));
});

function together(...pairs) {
  return [{ role: 'assistant', tool_calls: pairs.flatMap(p => p[0].tool_calls) }, ...pairs.map(p => p[1])];
}
const lookup = (id, ...facts) => pair(id, 'query_facts', {}, { ok: true, total: facts.length, facts });
const contract = (n, versionHash = 'v1', note = 'value-' + n) => ({
  kind: 'contract', factId: 'API-' + n, versionHash, payload: { note, description: 'title'.repeat(100) },
});

test('one batch uses the visible union of overlapping reads and versioned facts without dropping result pairs', async () => {
  const log = [...prefix, ...together(ranged('wide', 4, 30), ranged('middle', 8, 12), ranged('tail', 24, 36),
    lookup('many', contract(1), contract(2)), lookup('shared', contract(2), contract(3)))];
  const { messages, stats } = await windowOf(log, []);
  const payload = JSON.stringify(messages);
  for (let i = 4; i <= 36; i++) assert.equal(payload.split('row_' + i + ' =').length, 2, 'source line ' + i);
  for (let i = 1; i <= 3; i++) assert.equal(payload.split('value-' + i).length, 2, 'fact ' + i);
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['wide','middle','tail','many','shared']);
  assert.equal(stats.overlapLines, 12);
  assert.equal(stats.duplicateFacts, 1);
});

test('a repeated fact is safe to omit only when an identical, complete copy remains in the sent window', async () => {
  const log = [...prefix, ...lookup('old', contract(5), contract(3), contract(7, 'v1', 'conflicting-value')),
    ...lookup('new', contract(5), contract(3, 'v2', 'different-revision'), contract(7))];
  const { messages, stats } = await windowOf(log, []);
  const older = JSON.parse(messages.find(m => m.tool_call_id === 'old').content);
  assert.equal(older.total, 3);
  assert.deepEqual(older.duplicateFactIds, ['API-5']);
  assert.deepEqual(older.facts.map(x => x.payload.note), ['value-3','conflicting-value']);
  assert.equal(stats.duplicateFacts, 1);
  const huge = contract(8, 'v1', 'long'.repeat(5000));
  const clipped = await windowOf([...prefix, ...lookup('earlier', huge), ...lookup('later', huge)], [], { budget: 1700 });
  assert.equal(clipped.stats.duplicateFacts ?? 0, 0);
  assert.equal(JSON.parse(clipped.messages.at(-1).content).facts[0].truncated, true);
});

test('a discarded large group cannot hide earlier matching results that still fit', async () => {
  const small = ranged('kept', 23, 23);
  const repeated = ranged('same', 23, 23);
  const huge = { role: 'assistant', extra_content: { signature: 'x'.repeat(16000) }, tool_calls: repeated[0].tool_calls };
  const tail = pair('tiny', 'list_files', {}, { ok: true, files: ['src/z.mjs'] });
  const { messages, stats } = await windowOf([...prefix, ...small, huge, repeated[1], ...tail], [], { budget: 1300 });
  assert.match(JSON.stringify(messages), /row_23 =/u);
  assert.equal(stats.olderGroups, 1);
});
