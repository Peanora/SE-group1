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

test('local prompt archive survives pruning, clips no system or user text, excludes raw tools and masks credentials', async t => {
  const { archivePrompt, readPrompt } = await import('../lib/agentic/delivery/prompt-archive.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-prompts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracer = createPipelineTracer({ savePrompt: (node, record) => archivePrompt(dir, node, record) });
  const system = 'system '.repeat(2200);
  const messages = [{ role: 'system', content: system },
    { role: 'user', content: 'note '.repeat(3000) + 'Bearer private-value\nend-of-user' },
    ...turn('a', 'read_file', {}, { data: 'a'.repeat(500) + 'raw-tool-tail' })];
  for (let i = 0; i < 26; i++) tracer.recordPrompt('coding', { role: 'coding', purpose: 'turn', messages });
  const node = tracer.snapshot().coding;
  assert.equal(node.promptIndex.length, 26);
  assert.equal(node.promptsSent.length, 20);
  assert.ok(JSON.stringify(node.promptsSent).length < 125_000, 'old previews must not keep 20 copies of a long context');
  assert.equal(node.promptsSent[0].truncated, true);
  assert.ok(node.promptsSent.at(-1).systemPrompt.length > 10_000);
  assert.equal((await readPrompt(dir, node, '7')).systemPrompt, system);
  const record = await readPrompt(dir, node, '2');
  assert.equal(record.systemPrompt, system);
  assert.match(record.userPrompt, /end-of-user/u);
  assert.doesNotMatch(JSON.stringify(record), /private-value|raw-tool-tail/u);
  await assert.rejects(readPrompt(dir, { ...node, nodeId: 'planning' }, '2'), { status: 404 });
  await assert.rejects(readPrompt(dir, node, '../2'), { status: 404 });
});

test('controller recovers only an obsolete official WindowsApps path and respects an explicit sandbox setting', async () => {
  const { controllerSandbox } = await import('../lib/agentic/delivery/controller-sandbox.mjs');
  const old = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe';
  const current = old.replace('1.0.0.0', '2.0.0.0');
  const options = { platform: 'win32', programFiles: 'C:\\Program Files', appCli: current, locate: () => null, exists: value => value === current };
  assert.equal(controllerSandbox(old, options), current);
  assert.equal(controllerSandbox(old, { ...options, appCli: '', locate: () => current }), current);
  assert.equal(controllerSandbox(old, { ...options, exists: () => true }), old);
  assert.equal(controllerSandbox('', options), '');
  assert.equal(controllerSandbox('D:\\bin\\explicit.exe', options), 'D:\\bin\\explicit.exe');
  assert.equal(controllerSandbox(old.replace('2p2nqsd0c76g0', 'different'), options), old.replace('2p2nqsd0c76g0', 'different'));
  assert.equal(controllerSandbox(old.replace('x64', 'arm64'), options), old.replace('x64', 'arm64'));
  assert.equal(controllerSandbox(old, { ...options, appCli: 'D:\\other\\codex.exe', exists: p => p.includes('other') }), old);
});

test('a live delivery and a retry follow an official package update after planning', { skip: process.platform !== 'win32' }, async t => {
  const { mkdtemp, mkdir, writeFile, rm, unlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { createServiceState } = await import('../lib/agentic/delivery/service-state.mjs');
  const { createDeliveryContext, cleanupDeliveryContext } = await import('../lib/agentic/nodes/context.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'tf-update-'));
  const cli = version => path.join(root, 'WindowsApps', 'OpenAI.Codex_' + version + '.0.0.0_x64__2p2nqsd0c76g0', 'app', 'resources', 'codex.exe');
  const variables = ['ProgramFiles', 'CODEX_APP_RUNTIME_CLI_PATH', 'EXECUTION_SANDBOX_EXE'];
  const previous = new Map(variables.map(name => [name, process.env[name]]));
  t.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  for (const file of [cli(1), cli(2)]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '');
  }
  process.env.ProgramFiles = root;
  process.env.EXECUTION_SANDBOX_EXE = cli(1);
  process.env.CODEX_APP_RUNTIME_CLI_PATH = cli(2);
  const state = createServiceState({ dataDir: root });
  const ctx = await createDeliveryContext({ requirements: 'Demo', rootDir: root, executable: state.executable });
  try {
    assert.equal(ctx.executable, cli(1));
    await unlink(cli(1));
    assert.equal(ctx.executable, cli(2));
    assert.equal(state.executable, cli(2));
    assert.equal(ctx.useSandbox, true);
    assert.equal(ctx.coldStartCheck, true);
  } finally { await cleanupDeliveryContext(ctx); }
});

test('trace bursts persist only the latest snapshot without crossing lifecycle events or losing the real stage', async () => {
  const { createServiceState, STAGE_MAP } = await import('../lib/agentic/delivery/service-state.mjs');
  const { handleProgressEvent } = await import('../lib/agentic/delivery/progress-tracker.mjs');
  const run = { id: 'run', events: [], automaticDelivery: { status: 'running', phase: 'playwright_agents' } };
  const saves = [];
  const state = createServiceState({ dataDir: '.', store: {
    getRun: () => ({ project: {}, run }),
    async save() { saves.push([run.nodeTraces?.version, run.automaticDelivery.phase]); },
  } });
  const ctx = { projectId: 'p', runId: run.id, workflowTemplate: 'standard' };
  const frame = version => handleProgressEvent(state, ctx, { phase: 'trace_update', nodeTraces: { version } });
  frame(1); frame(2); frame(3);
  handleProgressEvent(state, ctx, { phase: 'execute_browser' });
  frame(4); frame(5);
  handleProgressEvent(state, ctx, { phase: 'model_reconnect', reason: 'ECONNRESET' });
  await state.persistQueues.get(run.id);
  assert.equal(run.automaticDelivery.phase, 'execute_browser');
  assert.deepEqual(saves, [[3, 'playwright_agents'], [3, 'execute_browser'], [5, 'execute_browser'], [5, 'execute_browser']]);
  assert.equal(STAGE_MAP.playwright_agents, 'testing');
  assert.equal(STAGE_MAP.execute_browser, 'testing');
});

test('compact old failing tool batches without losing failure location or last full probe', () => {
  const messages = [{ role: 'system', content: 'tools' }, { role: 'user', content: 'Implement' }];
  for (let i = 0; i < 12; i++) {
    messages.push(...turn('p' + i, 'probe_browser', { steps: [{ action: 'fill', value: 'demo'.repeat(420) }] }, {
      ok: false, error: 'check expired', visibleTestIds: ['old'.repeat(1400)],
      steps: [{ ok: true, value: 'verbose' }, { ok: false, index: 4, action: 'click', target: 'save', error: 'disabled' }],
      failedRequests: [{ status: 401, url: '/api/devices' }],
    }));
    messages.push(...turn('s' + i, 'finish', {}, { ok: false, selfCheck: {
      sourceHash: 'revision-' + i, syntax: { errors: [{ file: 'src/app.mjs', error: 'bad statement' }] },
      tests: { failed: 1, failures: [{ name: 'new user', message: 'wrong identity\n' + 'x'.repeat(3200) }] },
      smoke: { error: 'Not HTML' },
    } }));
  }
  const original = structuredClone(messages);
  const result = compactCoderMessages(messages);
  assert.deepEqual(messages, original);
  assert.deepEqual(result.slice(-4), original.slice(-4));
  assert.equal(result.length, original.length);
  assert.ok(JSON.stringify(result).length < 34_000);
  const first = JSON.parse(result[3].content), second = JSON.parse(result[5].content);
  assert.equal(first.ok, false);
  assert.equal(second.sourceHash, 'revision-0');
  assert.match(result[3].content, /save.+disabled/u);
  assert.match(result[3].content, /401.+devices/u);
  for (const term of ['src/app.mjs', 'bad statement', 'new user', 'wrong identity', 'Not HTML']) assert.ok(result[5].content.includes(term));
  for (const item of result) if (item.tool_calls) JSON.parse(item.tool_calls[0].function.arguments);
});

test('Dev retry keeps the latest direction by the task and drops resolved errors', async () => {
  const { draftFeedback } = await import('../lib/agentic/nodes/coding.mjs');
  const { buildCoderUserPrompt } = await import('../lib/agentic/prompts/coder.mjs');
  const ctx = { codingDraft: { feedback: { probeError: 'obsolete failure' } } };
  const feedback = draftFeedback(ctx, { error: 'budget', probeError: null }, null);
  assert.equal(feedback.probeError, null);
  const prompt = buildCoderUserPrompt({
    requirements: 'Create an item', feedback, retryNote: 'Correct the display label',
    existingFiles: [{ path: 'public/ui.js', content: 'visible form' }],
  });
  assert.ok(prompt.indexOf('Correct the display label') > prompt.indexOf('visible form'));
  assert.doesNotMatch(prompt, /private|obsolete failure|new-request/u);
});

test('the incremental Dev sees implemented route and return keys even when a dependency exceeds the source allowance', async () => {
  const { buildCoderUserPrompt } = await import('../lib/agentic/prompts/coder.mjs');
  const task = { id: 'TASK-002', dependsOn: ['TASK-001'], writePaths: ['public/app.js'] };
  const prompt = buildCoderUserPrompt({
    requirements: 'Expose saved items',
    taskPlan: { tasks: [{ id: 'TASK-001', writePaths: ['src/routes.mjs'] }, task] },
    layerContext: { index: 1, total: 2, layer: 1, isFinalLayer: true, task },
    existingFiles: [
      { path: 'src/routes.mjs', content: [
        '/*' + 'padding'.repeat(3000) + '*/',
        "function dashboard(){ return { currentlyBorrowed: 1, ownerName: 'private demo value' }; }",
        "function list(row){ return { applicantUsername: row.owner, id: row.id }; }",
        "function handle(path){ if (path === '/api/assets') return json(200, {items: rows.map(list)}); }",
      ].join('\n') },
      { path: 'src/unfinished.mjs', content: '// partial draft\nexport function broken(' },
    ],
  });
  assert.match(prompt, /src\/routes.mjs:2.*dashboard.*currentlyBorrowed.*ownerName/u);
  assert.match(prompt, /list.*applicantUsername/u);
  assert.match(prompt, /handle.*items/u);
  assert.match(prompt, /\/api\/assets/u);
  assert.doesNotMatch(prompt, /private demo value|paddingpadding/u);
  assert.ok(prompt.length < 5200);
});

test('source compaction can keep complementary current ranges beyond the latest three reads', () => {
  const path = 'public/app.js';
  const messages = [{ role: 'system', content: 'tools' }, { role: 'user', content: 'Switch user' },
    ...turn('old', 'read_file', { path }, { ok: true, path, content: 'stale'.repeat(16000) }),
    ...turn('change', 'edit_file', { path }, { ok: true, path })];
  for (let i = 0; i < 7; i++) {
    messages.push(...turn('recent-' + i, 'read_file', { path, startLine: i * 50 + 1 },
      { ok: true, path, startLine: i * 50 + 1, endLine: (i + 1) * 50, totalLines: 700, content: ('fragment-' + i).repeat(230) }));
  }
  const result = compactCoderMessages(messages);
  const source = JSON.stringify(result);
  assert.doesNotMatch(source, /stalestale/u);
  assert.ok(source.length < 24000);
  for (let i = 0; i < 7; i++) assert.ok(source.includes('fragment-' + i));
  assert.deepEqual(result.map(r => r.tool_call_id), messages.map(r => r.tool_call_id));
});

test('a focused coding handoff keeps the approved contract and current controls without resending stale files', async () => {
  const { buildCoderUserPrompt } = await import('../lib/agentic/prompts/coder.mjs');
  const options = {
    requirements: 'Handle rapid logout', retryNote: 'Preserve all assertions',
    requirementsBaseline: { hash: 'current', decisions: ['Students see only their own requests'] },
    existingFiles: [{ path: 'public/app.js', content: 'const obsoleteBody = true;' }],
  };
  assert.match(buildCoderUserPrompt(options), /obsoleteBody/u);
  const prompt = buildCoderUserPrompt({ ...options, includeSource: false });
  assert.doesNotMatch(prompt, /obsoleteBody/u);
  for (const text of ['public/app.js', 'Preserve all assertions', 'Students see only their own requests']) assert.ok(prompt.includes(text));
});

test('an aborted Edge navigation stops promptly and cannot produce a passing smoke result', { timeout: 22_000 }, async t => {
  const controller = new AbortController();
  let requestAt;
  const server = http.createServer(() => {
    requestAt ??= Date.now();
    controller.abort();
    // A wedged local renderer never answers.
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await probeHeadlessEdgeSmoke({
    url: 'http://127.0.0.1:' + server.address().port,
    signal: controller.signal, timeoutMs: 15_000,
  });
  assert.ok(requestAt);
  assert.equal(result.ok, false);
  assert.match(result.error, /cancelled|aborted/i);
  assert.ok(Date.now() - requestAt < 8_000);
});

test('entry route diagnostics explain an empty shell only for a matching HTML form', async () => {
  const { entryRouteHint } = await import('../lib/agentic/coder/probe-diagnostics.mjs');
  const files = [{ path: 'public/index.html', content: '<form><input type="text"><button>Send</button></form>' },
    { path: 'src/app.mjs', content: 'const secret = "dont-copy";\nif (url.pathname === "/") return oldPage;\n' }];
  const shell = { ok: true, interactiveControls: 0, visibleTestIds: [], hiddenTestIds: [] };
  const diagnostic = entryRouteHint(files, shell);
  assert.match(diagnostic, /GET \/.*public\/index.html/u);
  assert.doesNotMatch(diagnostic, /dont-copy/u);
  assert.equal(entryRouteHint(files, { ...shell, interactiveControls: 2 }), '');
  assert.equal(entryRouteHint(files, { ...shell, hiddenTestIds: ['form'] }), '');
  assert.equal(entryRouteHint([], shell), '');
});

test('Dev keeps the general data binding hint without an imposed account journey', async () => {
  const { buildCoderSystemPrompt } = await import('../lib/agentic/prompts/coder.mjs');
  for (const prompt of [buildCoderSystemPrompt(), buildCoderSystemPrompt({ isFinalLayer: false })]) {
    assert.match(prompt, /actual route response keys/u);
    assert.doesNotMatch(prompt, /saveAndLogout|rapid user switching|delayInitialSession|switch probe/iu);
  }
});

test('probe_browser assertText matches any element sharing a data-testid instead of only the first', async t => {
  const { runDeclarativeBrowserProbe } = await import('../lib/agentic/coder/browser-probe.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const workspace = await mkdtemp(path.join(tmpdir(), 'probe-assert-text-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<body><div data-testid="card">First task</div><div data-testid="card">Second task</div></body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const startRuntime = async () => ({
    url: 'http://127.0.0.1:' + server.address().port,
    async stop() { return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true }; },
  });
  const report = await runDeclarativeBrowserProbe({
    workspace, startRuntime,
    steps: [{ action: 'assertText', testId: 'card', value: 'Second task' }],
  });
  assert.equal(report.ok, true, report.error);
  assert.equal(report.steps[0].value, 'Second task');
});

test('createAgenticLlm retries transient fetch failed transport drops and succeeds', async () => {
  const { createAgenticLlm } = await import('../lib/agentic/llm.mjs');
  let attempts = 0;
  const llm = createAgenticLlm({
    config: { baseUrl: 'https://local.example/v1', model: 'demo-model' },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('fetch failed');
      return Response.json({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] });
    },
  });
  const res = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(attempts, 2);
  assert.equal(res.content, '{"ok":true}');
});

test('createAgenticLlm aborts a stalled request after requestTimeoutMs and retries', async () => {
  const { createAgenticLlm } = await import('../lib/agentic/llm.mjs');
  let attempts = 0;
  const llm = createAgenticLlm({
    config: { baseUrl: 'https://local.example/v1', model: 'demo-model' },
    requestTimeoutMs: 40,
    fetchImpl: async (_url, init) => {
      attempts += 1;
      if (attempts === 1) {
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      }
      return Response.json({ choices: [{ message: { content: '{"recovered":true}' }, finish_reason: 'stop' }] });
    },
  });
  const res = await llm.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(attempts, 2);
  assert.equal(res.content, '{"recovered":true}');
});

test('runSyntaxCheck catches invalid builtin and local ESM named imports before layer commit', async t => {
  const { runSyntaxCheck } = await import('../lib/agentic/coder/self-check.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'import-check-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  const files = [
    { path: 'src/db.mjs', content: 'export const ok = 1;\n' },
    { path: 'src/app.mjs', content: 'import { fsSync } from "node:fs";\nimport { missingFn } from "./db.mjs";\nexport const x = [fsSync, missingFn];\n' },
  ];
  for (const f of files) await writeFile(path.join(dir, f.path), f.content, 'utf8');
  const result = await runSyntaxCheck(dir, files);
  assert.equal(result.ok, false);
  const msg = result.errors.map(e => e.error).join('\n');
  assert.match(msg, /node:fs.*fsSync/u);
  assert.match(msg, /\.\/db\.mjs.*missingFn/u);
});

test('runSyntaxCheck reports exact line numbers for CSP inline style violations in public HTML/JS without flagging normal JS variables', async t => {
  const { runSyntaxCheck } = await import('../lib/agentic/coder/self-check.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'csp-style-check-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(dir, 'public'), { recursive: true });
  const files = [
    { path: 'public/index.html', content: '<!doctype html>\n<div class="bar" style="width: 50%"></div>\n' },
    { path: 'public/app.js', content: 'const style = "clean";\nconst html = `<span style="color:red">x</span>`;\nconsole.log(style, html);\n' },
  ];
  for (const f of files) await writeFile(path.join(dir, f.path), f.content, 'utf8');
  const result = await runSyntaxCheck(dir, files);
  assert.equal(result.ok, false);
  const htmlErr = result.errors.find(e => e.file === 'public/index.html');
  const jsErr = result.errors.find(e => e.file === 'public/app.js');
  assert.match(htmlErr?.error || '', /line\(s\) 2\b/u);
  assert.match(jsErr?.error || '', /line\(s\) 2\b/u);
});

test('middle incremental task unlocks editing prior files after a failing self-check while still blocking deletes and future files', async t => {
  const { dispatchCoderToolCall } = await import('../lib/agentic/coder/tool-handlers.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'prior-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  const ctx = {
    workspace: dir,
    executeIncrementalLayerCheck: async () => ({ ok: false, error: 'unit test failed in src/app.mjs' }),
  };
  const stageState = {
    requireFullSelfCheck: false,
    writePaths: ['tests/app.test.mjs'],
    allowPriorEdits: false,
    before: new Map([['src/app.mjs', 'export const v = 1;\n']]),
    lastFailSig: null,
    repeatedFailCount: 0,
  };
  const blocked = await dispatchCoderToolCall(ctx, { name: 'edit_file', arguments: { path: 'src/app.mjs', target: 'v = 1', replacement: 'v = 2' } }, {}, stageState);
  assert.equal(blocked.output.ok, false);
  await dispatchCoderToolCall(ctx, { name: 'run_self_check', arguments: {} }, {}, stageState);
  assert.equal(stageState.allowPriorEdits, true);
  const fixed = await dispatchCoderToolCall(ctx, { name: 'edit_file', arguments: { path: 'src/app.mjs', target: 'v = 1', replacement: 'v = 2' } }, {}, stageState);
  assert.equal(fixed.output.ok, true);
  const delBlocked = await dispatchCoderToolCall(ctx, { name: 'delete_file', arguments: { path: 'src/app.mjs' } }, {}, stageState);
  assert.equal(delBlocked.output.ok, false);
  const futureBlocked = await dispatchCoderToolCall(ctx, { name: 'write_file', arguments: { path: 'public/app.js', content: 'console.log(1);' } }, {}, stageState);
  assert.equal(futureBlocked.output.ok, false);
});
