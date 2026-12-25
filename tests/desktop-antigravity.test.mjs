import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agents, createRegistry } from '../desktop/cli/catalog.mjs';
import { createCliConfig } from '../desktop/cli/model.mjs';
import { createDesktopWorkflows } from '../desktop/cli/workflow.mjs';
import { createNativeSessions } from '../desktop/cli/native-coder.mjs';
import { runAntigravity } from '../desktop/cli/antigravity.mjs';

const item = { ...agents.find(a => a.key === 'agy'), command: process.execPath, prefix: [],
  model: 'gemini-test', reasoningEffort: 'high' };
const result = { event: 'result', result: { status: 'SUCCESS', response: '已完成',
  usage: { input_tokens: 15, output_tokens: 8, cache_read_tokens: 7 } } };
const mock = async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-agy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = path.join(root, 'agy.cjs');
  await writeFile(cli, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    const arg = name => args[args.indexOf(name)+1];
    assert.equal(arg('--model'), 'gemini-test');
    assert.equal(arg('--effort'), 'high');
    assert.equal(arg('--input-format'), 'stream-json');
    assert.equal(arg('--output-format'), 'stream-json');
    assert(!args.includes('--dangerously-skip-permissions'));
    assert(!args.join(' ').includes('用户需求'));
    const settings = JSON.parse(arg('--settings'));
    assert(settings.permissions.deny.includes('mcp(*)'));
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    assert.equal(input.event,'user');
    assert(input.message.content.includes('用户需求'));
    const emit = x => console.log(JSON.stringify(x));
    emit({event:'init', init:{model:arg('--model'),permission_mode:settings.toolPermission}});
    if(input.message.content.includes('等待取消')) {
      emit({event:'step_update',step_update:{step_type:'agent_response',text_delta:'开始'}});
      setTimeout(()=>process.exit(1),10000);
      return;
    }
    if(arg('--mode') === 'accept-edits') {
      assert(args.includes('--sandbox'));
      assert.equal(settings.toolPermission,'proceed-in-sandbox');
      assert(!fs.existsSync('.gemini'));
      assert(!fs.existsSync('GEMINI.md'));
      fs.writeFileSync('app.js','updated');
      for(const state of ['ACTIVE','DONE']) emit({event:'step_update',step_update:{
        step_type:'tool',state,step_index:1,tool_name:'run_command'}});
      emit({event:'step_update',step_update:{step_type:'tool',state:'DONE',step_index:2,
        tool_name:'write_to_file',tool_info:{parameters:{TargetFile:'app.js'}}}});
    } else {
      assert.equal(settings.toolPermission,'strict');
      assert(settings.permissions.deny.includes('command(*)'));
      assert(settings.permissions.deny.includes('read_file(*)'));
      for(const text_delta of ['已','完成']) emit({event:'step_update',step_update:{step_type:'agent_response',text_delta}});
    }
    emit(${JSON.stringify(result)});
  `);
  return { root, launch: { ...item, prefix: [cli] } };
};
const messages = [{ role: 'user', content: '用户需求' }];
test('Antigravity supervisor streams text and reports cached tokens through real pipes', async t => {
  const { launch } = await mock(t);
  const chunks = [];
  const reply = await createCliConfig(launch).cliStream({ messages, onChunk: c => chunks.push(c) });
  assert.deepEqual(chunks, ['已','完成']);
  assert.equal(reply.text, '已完成');
  assert.equal(reply.usage.cacheReadTokens, 7);
});

test('Antigravity supports managed tools but rejects local actions, failed and missing receipts', async () => {
  const call = async events => {
    const config = createCliConfig(item, async () => ({
      terminationConfirmed: true, exitCode: 0, stdout: events.map(e => JSON.stringify(e)).join('\n'),
    }));
    const reply = await config.cliFetch(config.baseUrl + '/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: item.model, messages, tools: [{function:{name:'finish'}}] }) });
    return (await reply.json()).choices[0].message;
  };
  const ok = { event: 'result', result: { status:'SUCCESS', response: JSON.stringify({calls:[{name:'finish',arguments:{}}]}) } };
  assert.equal((await call([ok])).tool_calls[0].function.name, 'finish');
  await assert.rejects(call([{event:'step_update', step_update:{step_type:'tool'}},ok]));
  await assert.rejects(call([{event:'init',init:{permission_mode:'always-proceed'}},ok]));
  await assert.rejects(call([{event:'result', result:{...ok.result,status:'ERROR'}}]));
  await assert.rejects(call([ok,ok]));
  await assert.rejects(call([]));
});

test('Antigravity cancellation after the first delta stops the process before a receipt', async t => {
  const { launch } = await mock(t);
  const ac = new AbortController();
  const pending = createCliConfig(launch).cliStream({
    messages: [{role:'user', content:'用户需求 等待取消'}], signal:ac.signal,
    onChunk: () => ac.abort(Error('用户已取消')),
  });
  await assert.rejects(pending, /用户已取消/);
});

test('Antigravity runs coding and read-only steps natively, imports scoped changes and leaves the original untouched', async t => {
  const { root, launch } = await mock(t);
  const registry = createRegistry({ scan: async () => [launch] });
  const row = (await registry.refresh()).find(x => x.key === 'agy');
  assert.ok(row.role && row.configured);
  const sessions = createNativeSessions();
  const routes = createDesktopWorkflows(registry, {}, sessions);
  const plan = routes.select({targetId:'cli-agy', executor:'native', model:item.model, reasoningEffort:'high'});
  const reviewer = routes.resolve('review',plan,{id:'r',projectId:'p'});
  assert.equal(reviewer.nativeAgent, true);
  assert.equal(reviewer.readOnly, true);
  const managedPlan = routes.select({targetId:'cli-agy', executor:'managed', model:item.model, reasoningEffort:'high'});
  assert.ok(!routes.resolve('review',managedPlan).nativeAgent);
  const coder = routes.resolve('coding',plan,{id:'r',projectId:'p'});
  const workspace = await mkdtemp(path.join(root,'repo-'));
  for (const file of ['app.js','.gemini','GEMINI.md']) await writeFile(path.join(workspace,file),'original');
  const activity = [];
  const opts = {messages, purpose:'test',nativeTask:{taskId:'coding',workspace,canWrite:p => p === 'app.js',
    onActivity: event => activity.push(event)}};
  const reply = await coder.chat(opts);
  assert.deepEqual(reply.changes,[{path:'app.js',content:'updated'}]);
  assert.equal(reply.receipt.transport, 'antigravity-cli');
  assert.equal(reply.receipt.inputTokens,15);
  assert.equal(activity.at(-1).commands,1);
  assert.deepEqual(activity.at(-1).files,['app.js']);
  assert.equal(await readFile(path.join(workspace,'app.js'),'utf8'),'original');
  assert.deepEqual(sessions.list('p','r'),[]);
  await assert.rejects(coder.chat({...opts,nativeTask:{...opts.nativeTask,canWrite:()=>false}}),/范围/);
});

test('runAntigravity skips --resume in ephemeral tf-native/tf-read snapshots and mismatched cwds', async () => {
  const seenArgs = [];
  const fakeRun = async (_cmd, args) => {
    seenArgs.push(args);
    const stdout = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-sticky', init: { permission_mode: 'proceed-in-sandbox' } }),
      JSON.stringify({ event: 'result', conversation_id: 'conv-sticky', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join('\n');
    return { terminationConfirmed: true, exitCode: 0, stdout };
  };
  const base = { launch: item, env: process.env, model: item.model, reasoningEffort: 'low', prompt: 'hi', native: true, run: fakeRun };
  const persistentA = path.join(tmpdir(), 'persisted-wt-a');
  const persistentB = path.join(tmpdir(), 'persisted-wt-b');
  const ephemeral = path.join(tmpdir(), 'tf-native-xyz123');

  await runAntigravity({ ...base, cwd: persistentA, resumeConversationId: null });
  await runAntigravity({ ...base, cwd: persistentA, resumeConversationId: 'conv-sticky' });
  await runAntigravity({ ...base, cwd: persistentB, resumeConversationId: 'conv-sticky' });
  await runAntigravity({ ...base, cwd: ephemeral, resumeConversationId: 'conv-sticky' });

  assert.equal(seenArgs[0].includes('--resume'), false);
  assert.equal(seenArgs[1].includes('--resume'), true);
  assert.equal(seenArgs[2].includes('--resume'), false);
  assert.equal(seenArgs[3].includes('--resume'), false);
});

test('createNativeReader recovers from empty resumed and fresh replies via clean session and textOnlyRetry fallback', async () => {
  const { createNativeReader } = await import('../desktop/cli/native-coder.mjs');
  const sessions = createNativeSessions();
  const calls = [];
  const execute = async args => {
    calls.push({ resume: args.resumeConversationId || null, textOnlyRetry: Boolean(args.textOnlyRetry), prompt: args.prompt });
    if (calls.length === 1) return { text: '{"ok":true}', conversationId: 'conv-dr-1', usage: { inputTokens: 10, outputTokens: 5 } };
    if (calls.length === 2) return { text: '', conversationId: 'conv-dr-1', usage: { inputTokens: 10, outputTokens: 5000 } };
    if (calls.length === 3) return { text: '', conversationId: 'conv-dr-2', usage: { inputTokens: 10, outputTokens: 5000 } };
    return { text: '{"verdict":"pass"}', conversationId: null, usage: { inputTokens: 10, outputTokens: 20 } };
  };
  const reader = createNativeReader({
    launch: item,
    model: item.model,
    run: { id: 'run-empty', projectId: 'proj-empty' },
    role: 'review',
    scope: { nodeId: 'design_review', commit: 'abc' },
    nativeSessions: sessions,
    execute,
  });
  const first = await reader.chat({ messages, purpose: 'design_review_gate', jsonMode: { type: 'json_object' } });
  assert.equal(first.content, '{"ok":true}');
  const second = await reader.chat({ messages, purpose: 'design_review_gate', jsonMode: { type: 'json_object' } });
  assert.equal(second.content, '{"verdict":"pass"}');
  assert.equal(calls.length, 4);
  assert.equal(calls[1].resume, 'conv-dr-1');
  assert.equal(calls[2].resume, null);
  assert.equal(calls[2].textOnlyRetry, false);
  assert.equal(calls[3].resume, null);
  assert.equal(calls[3].textOnlyRetry, true);
  assert.match(calls[3].prompt, /\[FORMAT REPAIR\]/u);
});

test('runAntigravity automatically retries premature empty [] responses without file edits and strips --resume on retry', async () => {
  const seenArgs = [];
  let attempts = 0;
  const fakeRun = async (_cmd, args) => {
    attempts += 1;
    seenArgs.push(args);
    const events = [
      { event: 'init', conversation_id: 'conv-glitch', init: { permission_mode: 'proceed-in-sandbox' } },
      { event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', step_index: 1, tool_name: 'run_command' } },
      attempts === 1
        ? { event: 'result', conversation_id: 'conv-glitch', result: { status: 'SUCCESS', response: '[]', usage: { input_tokens: 100, output_tokens: 10 } } }
        : { event: 'result', conversation_id: 'conv-ok', result: { status: 'SUCCESS', response: 'Fixed _atlas typo.', usage: { input_tokens: 100, output_tokens: 50 } } },
    ];
    return { terminationConfirmed: true, exitCode: 0, stdout: events.map(e => JSON.stringify(e)).join('\n') };
  };
  const out = await runAntigravity({
    launch: item,
    cwd: path.join(tmpdir(), 'persisted-wt-retry'),
    env: process.env,
    model: item.model,
    reasoningEffort: 'low',
    prompt: 'Fix UiDirector.cs',
    native: true,
    resumeConversationId: null,
    run: fakeRun,
  });
  assert.equal(attempts, 2);
  assert.equal(out.text, 'Fixed _atlas typo.');
});

test('runAntigravity grants --add-dir read access for mounted readOnlyExternalDirs while denying writes to them', async () => {
  const seenArgs = [];
  const fakeRun = async (_cmd, args) => {
    seenArgs.push(args);
    const stdout = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-ext', init: { permission_mode: 'proceed-in-sandbox' } }),
      JSON.stringify({ event: 'result', conversation_id: 'conv-ext', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join('\n');
    return { terminationConfirmed: true, exitCode: 0, stdout };
  };
  const extDir = path.join(tmpdir(), 'curated-realistic-assets');
  await runAntigravity({
    launch: item,
    cwd: path.join(tmpdir(), 'tf-native-ext-test'),
    env: process.env,
    model: item.model,
    reasoningEffort: 'low',
    prompt: 'Inspect Assets/ExternalAssets/Realistic',
    native: true,
    readOnlyExternalDirs: [extDir, extDir],
    run: fakeRun,
  });
  const args = seenArgs[0];
  const addDirIdx = args.indexOf('--add-dir');
  assert.ok(addDirIdx >= 0, 'expected --add-dir flag for external asset dir');
  assert.equal(args[addDirIdx + 1], path.resolve(extDir));
  assert.equal(args.filter(a => a === '--add-dir').length, 1, 'duplicate external dirs should be deduped');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.allowNonWorkspaceAccess, false);
  const posixDir = path.resolve(extDir).replace(/\\/gu, '/').replace(/\/+$/u, '');
  assert.ok(settings.permissions.deny.includes(`write_file(${posixDir}/**)`));
  assert.ok(settings.permissions.deny.includes(`edit_file(${posixDir}/**)`));
});

test('runAntigravity grants 30m default timeout for native coding while keeping 15m for native readOnly', async () => {
  const timeouts = [];
  const fakeRun = async (_cmd, _args, opts) => {
    timeouts.push(opts.timeoutMs);
    const stdout = [
      JSON.stringify({ event: 'init', conversation_id: 'conv-to', init: { permission_mode: 'proceed-in-sandbox' } }),
      JSON.stringify({ event: 'result', conversation_id: 'conv-to', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 1, output_tokens: 1 } } }),
    ].join('\n');
    return { terminationConfirmed: true, exitCode: 0, stdout };
  };
  const base = { launch: item, cwd: path.join(tmpdir(), 'tf-native-to'), env: process.env, model: item.model, reasoningEffort: 'low', prompt: 'hi', native: true, run: fakeRun };
  await runAntigravity({ ...base, readOnly: false });
  await runAntigravity({ ...base, readOnly: true });
  assert.deepEqual(timeouts, [30 * 60 * 1000, 15 * 60 * 1000]);
});

test('runAntigravity retries transient zero-work model catalog startup hiccups cleanly', async () => {
  let attempts = 0;
  const fakeRun = async () => {
    attempts += 1;
    if (attempts === 1) {
      return {
        terminationConfirmed: true,
        exitCode: 1,
        stdout: JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'invalid model selection: model gemini-4-neon-medium is not recognized as a known model or custom model in settings', num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } } }),
        stderr: '',
      };
    }
    return {
      terminationConfirmed: true,
      exitCode: 0,
      stdout: [
        JSON.stringify({ event: 'init', conversation_id: 'conv-ok', init: { permission_mode: 'proceed-in-sandbox' } }),
        JSON.stringify({ event: 'result', conversation_id: 'conv-ok', result: { status: 'SUCCESS', response: 'ok', usage: { input_tokens: 10, output_tokens: 5 } } }),
      ].join('\n'),
      stderr: '',
    };
  };
  const out = await runAntigravity({
    launch: item,
    cwd: path.join(tmpdir(), 'tf-native-model-hiccup'),
    env: process.env,
    model: 'gemini-4-neon-medium',
    reasoningEffort: 'medium',
    prompt: 'hi',
    native: true,
    run: fakeRun,
  });
  assert.equal(attempts, 2);
  assert.equal(out.text, 'ok');
});
