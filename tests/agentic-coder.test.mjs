import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { codingNode } from '../lib/agentic/nodes/coding.mjs';
import { AGENTIC_BUDGET, cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { createAgenticLlm } from '../lib/agentic/llm.mjs';
import { verifyWebShell } from '../lib/runtime/web-delivery.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

function createLocalMockRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const dbPath = path.join(workspace, '.platform', 'tmp', 'test.sqlite');
    const app = await mod.createApp({ databasePath: dbPath });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key.toLowerCase()] = value;
      }
      const out = await app.handle({ method: req.method, path: req.url, headers, body });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: process.pid,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

function scriptedLlm(turns) {
  let index = 0;
  return {
    async chat({ messages, purpose }) {
      const step = turns[index++];
      assert.ok(step, `Unexpected LLM turn ${index} (${purpose})`);
      const response = typeof step === 'function' ? step(messages) : step;
      const usageKnown = response.usageKnown !== false;
      const inputTokens = usageKnown ? (response.inputTokens ?? 100) : null;
      const outputTokens = usageKnown ? (response.outputTokens ?? 50) : null;
      return {
        content: response.content ?? '',
        toolCalls: (response.toolCalls ?? []).map((call, i) => ({
          id: `call_${index}_${i + 1}`,
          name: call.name,
          arguments: call.arguments ?? {},
          argumentsText: JSON.stringify(call.arguments ?? {}),
          parseError: null,
        })),
        finishReason: response.toolCalls?.length ? 'tool_calls' : 'stop',
        usage: { inputTokens, outputTokens, usageKnown },
        receipt: {
          role: 'coding',
          purpose,
          model: 'mock-coder',
          finishReason: response.toolCalls?.length ? 'tool_calls' : 'stop',
          inputTokens,
          outputTokens,
          usageKnown,
          durationMs: 10,
          error: null,
        },
      };
    },
  };
}

test('agentic coder self-debugs a failing unit test via tool loop and freezes verified git commit', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-test-'));
  try {
    const llm = scriptedLlm([
      {
        // Turn 1: write buggy src/app.mjs + public/index.html + tests/app.test.mjs
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'export async function createApp() {',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Counter</h1>" };',
                '      if (req.path === "/api/add") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ sum: 999 }) };',
                '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'tests/app.test.mjs',
              content: [
                'import test from "node:test";',
                'import assert from "node:assert/strict";',
                'import { createApp } from "../src/app.mjs";',
                'test("add returns 3", async () => {',
                '  const app = await createApp({ databasePath: ":memory:" });',
                '  const res = await app.handle({ method: "GET", path: "/api/add", headers: {}, body: "" });',
                '  assert.equal(JSON.parse(res.body).sum, 3);',
                '  app.close();',
                '});',
              ].join('\n'),
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      // Turn 2: verify tool output contains the real assertion failure, then fix with edit_file + re-check
      messages => {
        const checkMsg = messages.filter(m => m.role === 'tool').at(-1);
        const parsed = JSON.parse(checkMsg.content);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.tests.failed, 1);
        assert.match(parsed.tests.failures[0].message, /999|3/u);
        return {
          usageKnown: false,
          toolCalls: [
            {
              name: 'edit_file',
              arguments: { path: 'src/app.mjs', target: 'sum: 999', replacement: 'sum: 3' },
            },
            { name: 'run_self_check', arguments: {} },
          ],
        };
      },
      // Turn 3: self-check passed, call finish
      messages => {
        const checkMsg = messages.filter(m => m.role === 'tool').at(-1);
        const parsed = JSON.parse(checkMsg.content);
        assert.equal(parsed.ok, true);
        assert.equal(parsed.tests.passed, 1);
        assert.equal(parsed.smoke.ok, true);
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Fixed /api/add to return 3.',
            },
          }],
        };
      },
    ]);

    const result = await runAgenticCoder({
      llm,
      requirements: 'Build a simple endpoint /api/add returning sum: 3.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 6,
    });

    assert.equal(result.status, 'completed');
    assert.match(result.candidateCommit, /^[a-f0-9]{40}$/u);
    assert.match(result.sourceHash, /^[a-f0-9]{64}$/u);
    assert.equal(result.turns, 3);
    assert.equal(result.usage.calls, 3);
    assert.equal(result.usage.unknownUsageCalls, 1);
    assert.equal(result.usage.inputTokens, 200);
    await verifyWebShell({ workspace: result.workspace });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

const incrementalApp = [
  'export async function createApp() {',
  '  return { async handle() { return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Ready</h1>" }; }, close() {} };',
  '}',
].join('\n');

function writeAndFinish(file, content) {
  return { toolCalls: [
    { name: 'write_file', arguments: { path: file, content } },
    { name: 'finish', arguments: { summary: file } },
  ] };
}

async function runIncrement(t, pathsByLayer, turns, options = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'coding-increment-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const tasks = [];
  const layers = pathsByLayer.map((paths, layer) => ({
    layer,
    taskIds: paths.map(file => {
      const id = 'TASK-' + String(tasks.length + 1).padStart(3, '0');
      tasks.push({ id, title: 'Implement ' + id, writePaths: [file], acceptance: ['Check ' + id] });
      return id;
    }),
  }));
  return runAgenticCoder({
    llm: scriptedLlm(turns), rootDir, requirements: 'Incremental delivery',
    taskPlan: { tasks }, layeredPlan: { layers }, useSandbox: false,
    startRuntime: createLocalMockRuntime(), maxTurns: 12, ...options,
  });
}

function mockChatWithTools(replies, requests, apiKey = '') {
  return createAgenticLlm({
    config: { model: 'mock', baseUrl: 'https://example.invalid/v1', apiKey },
    fetchImpl: async (_url, { body }) => {
      const message = replies[requests.length];
      assert.ok(message, 'Unexpected model request');
      requests.push(JSON.parse(body));
      return Response.json({ choices: [{ finish_reason: 'tool_calls', message }] });
    },
  });
}

test('Gemini tool metadata survives the real coder loop and stays in the task that received it', async t => {
  const requests = [];
  const extra = tag => ({ google: { thought_signature: 'opaque-fixture-' + tag } });
  const call = (id, { name, arguments: args = {} }) => ({
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
  });
  const [write, finish] = writeAndFinish('src/db.mjs', 'export const stock = 1;').toolCalls;
  const replies = [
    { role: 'assistant', content: null, extra_content: extra('message'),
      tool_calls: [{ ...call('list', { name: 'list_files' }), extra_content: extra('list') }] },
    { role: 'assistant', content: null, tool_calls: [
      { ...call('write', write), extra_content: extra('write') },
      call('inspect', { name: 'list_files' }),
    ] },
    { role: 'assistant', content: null, tool_calls: [call('finish', finish)] },
    { role: 'assistant', content: null, tool_calls: writeAndFinish('src/app.mjs', incrementalApp).toolCalls.map((item, i) => call('app-' + i, item)) },
  ];
  const llm = mockChatWithTools(replies, requests);
  const result = await runIncrement(t, [['src/db.mjs'], ['src/app.mjs']], [], { llm });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].messages[2], replies[0]);
  assert.deepEqual(requests[2].messages.filter(m => m.role === 'assistant'), replies.slice(0, 2));
  assert.deepEqual(requests[2].messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['list', 'write', 'inspect']);
  assert.doesNotMatch(JSON.stringify([requests[3], result.receipts, result.toolCalls]), /opaque-fixture/u);
});

test('Gemini tool metadata with a credential is rejected before it can be replayed', async () => {
  const apiKey = 'offline-fixture-not-a-key';
  const extra = { google: { thought_signature: apiKey } };
  for (const message of [{ extra_content: extra }, { tool_calls: [{ extra_content: extra }] }]) {
    const llm = mockChatWithTools([message], [], apiKey);
    await assert.rejects(llm.chat({ messages: [] }), { code: 'credential_response' });
  }
});

test('coding increment dispatches siblings separately, resets context and reads earlier source on demand', async t => {
  const snapshots = [];
  const result = await runIncrement(t, [['src/db.mjs', 'src/app.mjs']], [
    messages => {
      snapshots.push(messages[1].content);
      return writeAndFinish('src/db.mjs', 'export const version = 1;\n// private-detail-' + 'x'.repeat(30000));
    },
    messages => {
      snapshots.push(messages[1].content);
      assert.equal(messages.length, 2);
      assert.doesNotMatch(messages[1].content, /private-detail/u);
      assert.match(messages[1].content, /src\/db.mjs/u);
      return { toolCalls: [{ name: 'read_file', arguments: { path: 'src/db.mjs', startLine: 1, endLine: 1 } }] };
    },
    messages => {
      const read = JSON.parse(messages.at(-1).content);
      assert.equal(read.content, 'export const version = 1;');
      assert.equal(read.totalLines, 2);
      return writeAndFinish('src/app.mjs', incrementalApp);
    },
  ]);
  assert.equal(result.status, 'completed', result.error);
  assert.match(snapshots[0], /Check TASK-001/u);
  assert.doesNotMatch(snapshots[0], /Check TASK-002/u);
  assert.match(snapshots[1], /Check TASK-002/u);
  assert.deepEqual(result.layerCommits.map(c => [c.layer, c.taskIds]), [[0, ['TASK-001']], [0, ['TASK-002']]]);
  assert.deepEqual(Object.values(result.taskStatuses).map(s => s.modelCalls), [1, 2]);
  assert.equal(result.selfChecks.length, 1);
  assert.equal(result.selfChecks[0].sourceHash, result.sourceHash);
});

test('coding increment visits a shared file again instead of inferring completion from its name', async t => {
  const updated = 'export const stock = 5;';
  const result = await runIncrement(t, [['src/db.mjs'], ['src/db.mjs'], ['src/app.mjs']], [
    writeAndFinish('src/db.mjs', 'export const stock = 1;'),
    writeAndFinish('src/db.mjs', updated),
    writeAndFinish('src/app.mjs', incrementalApp),
  ]);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.files.find(f => f.path === 'src/db.mjs').content, updated);
  assert.deepEqual(Object.values(result.taskStatuses).map(s => s.codingRounds), [1, 1, 1]);
  assert.equal(new Set(result.layerCommits.map(c => c.commitSha)).size, 3);
});

function taskTurns(file, content, count) {
  const edits = Array.from({ length: count - 1 }, (_, i) => ({
    toolCalls: [{ name: 'write_file', arguments: { path: file, content: '/* draft ' + i + ' */' } }],
  }));
  return [...edits, writeAndFinish(file, content)];
}

async function runBudgetedCodingNode(t, { budget, priorCalls = 0, turns }) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'coding-budget-'));
  const llm = scriptedLlm(turns);
  const progress = [];
  const ctx = await createDeliveryContext({
    rootDir, requirements: 'Incremental delivery', budget, llmForRole: () => llm,
    startRuntime: createLocalMockRuntime(), useSandbox: false, runBrowser: false,
    resumeFrom: { priorReceipts: Array.from({ length: priorCalls }, () => ({ role: 'coding', usageKnown: false })) },
    onProgress(event) { if (event.phase === 'coding_turn') progress.push(event); },
  });
  t.after(async () => {
    await cleanupDeliveryContext(ctx);
    await rm(rootDir, { recursive: true, force: true });
  });
  const tasks = ['src/db.mjs', 'src/service.mjs', 'public/styles.css', 'src/app.mjs'].map((file, index) => ({
    id: 'TASK-00' + (index + 1), title: file, writePaths: [file], acceptance: ['Check ' + file],
  }));
  tasks[3].writePaths.push('tests/app.test.mjs');
  const layers = [[0], [1, 2], [3]].map((indexes, layer) => ({ layer, taskIds: indexes.map(i => tasks[i].id) }));
  Object.assign(ctx, {
    attemptNumber: 1, attemptId: 'attempt-1', specResult: { spec: {} },
    taskPlan: { tasks, planRevision: 'test' }, planSchedule: { layers },
  });
  await codingNode.run(ctx);
  return { ctx, progress };
}

test('incremental budget keeps frontend and integration turns after 6 database and 14 backend calls', async t => {
  const { ctx, progress } = await runBudgetedCodingNode(t, {
    budget: AGENTIC_BUDGET, priorCalls: 54,
    turns: [
      ...taskTurns('src/db.mjs', 'export const stock = 1;', 6),
      ...taskTurns('src/service.mjs', 'export const list = () => [];', 14),
      ...taskTurns('public/styles.css', 'body { color: black; }', 7),
      { toolCalls: [{ name: 'write_file', arguments: {
        path: 'tests/app.test.mjs',
        content: [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { createApp } from '../src/app.mjs';",
          "test('ready', async () => assert.equal((await (await createApp()).handle()).status, 200));",
        ].join('\n'),
      } }] },
      writeAndFinish('src/app.mjs', incrementalApp),
    ],
  });
  assert.equal(ctx.lastCoding.status, 'completed', ctx.lastCoding.error);
  assert.deepEqual(Object.values(ctx.latestTaskStatuses).map(s => s.modelCalls), [6, 14, 7, 2]);
  assert.equal(ctx.totalCalls, 83);
  assert.equal(ctx.allLayerCommits.length, 4);
  assert.equal(ctx.lastSelf.ok, true);
  assert.equal(ctx.lastSelf.sourceHash, ctx.lastCoding.sourceHash);
  assert.equal(progress.at(-1).maxTurns, 4 * 48);
  assert.deepEqual(progress.filter(p => p.taskTurn === 1).map(p => p.turn), [1, 7, 21, 28]);
  assert.ok(ctx.limits.maxTotalCalls >= 54 + 4 * 48);
  assert.ok(ctx.limits.timeoutMs >= 4 * 600_000);
  assert.equal(ctx.limits.maxCoderTurnsPerAttempt, 26);
});

test('incremental budget stops a task at its own limit even when other tasks have spare turns', async t => {
  const result = await runIncrement(t, [['src/db.mjs'], ['src/app.mjs']], [
    ...taskTurns('src/db.mjs', 'export const stock = 1;', 3),
    writeAndFinish('src/app.mjs', incrementalApp),
  ], { maxTurnsPerTask: 2 });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /TASK-001 .* in 2 turns/u);
  assert.equal(result.turns, 2);
  assert.equal(result.layerCommits.length, 0);
  assert.equal(result.taskStatuses['TASK-002'].status, 'pending');
});

test('incremental budget honors explicit delivery and attempt caps including prior calls', async t => {
  const budget = { maxTotalCalls: 5, maxCoderTurnsPerAttempt: 3, maxCoderTurnsPerTask: 2, timeoutMs: 55_000 };
  const { ctx, progress } = await runBudgetedCodingNode(t, {
    budget, priorCalls: 4,
    turns: [writeAndFinish('src/db.mjs', 'export const stock = 1;')],
  });
  assert.equal(ctx.lastCoding.status, 'failed');
  assert.match(ctx.lastCoding.error, /delivery call budget \(5\)/u);
  assert.equal(ctx.totalCalls, 5);
  assert.equal(ctx.limits.timeoutMs, 55_000);
  assert.equal(progress[0].maxTurns, 3);
  assert.equal(progress[0].maxTaskTurns, 2);
});

test('coding increment cannot claim completion when the next task never got a turn', async t => {
  const result = await runIncrement(t, [['src/app.mjs'], ['src/extra.mjs']], [
    writeAndFinish('src/app.mjs', incrementalApp),
  ], { maxTurns: 1 });
  assert.equal(result.status, 'failed');
  assert.notEqual(result.taskStatuses['TASK-002'].status, 'passed');
  assert.ok(result.layerCommits.length <= 1);
});

test('coding increment cannot overwrite earlier work or prewrite a later task during a middle step', async t => {
  const result = await runIncrement(t, [['src/db.mjs'], ['src/service.mjs'], ['src/app.mjs']], [
    writeAndFinish('src/db.mjs', 'export const stock = 1;'),
    { toolCalls: [
      { name: 'delete_file', arguments: { path: 'src/db.mjs' } },
      { name: 'write_file', arguments: { path: 'src/app.mjs', content: incrementalApp } },
    ] },
    messages => {
      for (const item of messages.slice(-2)) assert.equal(JSON.parse(item.content).ok, false);
      return writeAndFinish('src/service.mjs', 'export const list = () => [];');
    },
    writeAndFinish('src/app.mjs', incrementalApp),
  ]);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.files.find(f => f.path === 'src/db.mjs').content, 'export const stock = 1;');
  assert.equal(result.layerCommits[1].fileCount, 2);
});

test('coding increment does not freeze a failed or empty edit at the turn boundary', async t => {
  const result = await runIncrement(t, [['src/app.mjs'], ['src/extra.mjs']], [
    writeAndFinish('src/app.mjs', incrementalApp),
    { toolCalls: [{ name: 'edit_file', arguments: { path: 'src/extra.mjs', target: 'missing', replacement: 'x' } }] },
  ], { maxTurns: 2 });
  assert.equal(result.status, 'failed');
  assert.equal(result.taskStatuses['TASK-002'].status, 'failed');
  assert.equal(result.layerCommits.length, 1);
});

test('program-checked finish accepts a summary without source citations in every task', async t => {
  const messages = [];
  const inner = scriptedLlm([
    writeAndFinish('src/db.mjs', 'export const stock = 1;'),
    writeAndFinish('src/app.mjs', incrementalApp),
  ]);
  const llm = { async chat(request) {
    const finish = request.tools.find(tool => tool.function.name === 'finish').function;
    messages.push(request.messages[0].content);
    assert.deepEqual(finish.parameters.required, ['summary']);
    assert.deepEqual(Object.keys(finish.parameters.properties), ['summary']);
    return inner.chat(request);
  } };
  const result = await runIncrement(t, [['src/db.mjs'], ['src/app.mjs']], [], { llm, maxTurns: 2 });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(messages.length, 2);
  for (const prompt of messages) assert.doesNotMatch(prompt, /checklist|REV-PERSIST|逐条对照|源码行证据/iu);
  assert.equal(result.layerCommits.length, 2);
  assert.equal(result.selfChecks.length, 1);
  assert.equal(result.selfChecks[0].sourceHash, result.sourceHash);
  assert.equal(result.selfChecks[0].smoke.status, 200);
});

test('program-checked finish ignores stale REV-PERSIST quotes and stops after the accepted tool', async t => {
  const source = 'export const stock = 1;\n// note\n// note';
  const step = writeAndFinish('src/db.mjs', source);
  const old = buildValidCodingChecklist('src/db.mjs', source);
  Object.assign(old.checks.find(c => c.id === 'REV-PERSIST'), {
    status: 'pass', evidence: { path: 'src/db.mjs', startLine: 88, endLine: 88, quote: '// note' },
  });
  step.toolCalls[1].arguments.checklistSelfCheck = old;
  step.toolCalls.push({ name: 'delete_file', arguments: { path: 'src/db.mjs' } });
  const result = await runIncrement(t, [['src/db.mjs'], ['src/app.mjs']], [
    step, writeAndFinish('src/app.mjs', incrementalApp),
  ], { maxTurnsPerTask: 1 });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.taskStatuses['TASK-001'].modelCalls, 1);
  assert.equal(result.files.find(f => f.path === 'src/db.mjs').content, source);
  assert.equal(result.toolCalls.some(c => c.tool === 'delete_file'), false);
  assert.equal(result.codingChecklists?.length ?? 0, 0);
});

test('program-checked finish rechecks changed source even after a successful self-check', async t => {
  const result = await runIncrement(t, [['src/db.mjs'], ['src/app.mjs']], [
    writeAndFinish('src/db.mjs', 'export const stock = 1;'),
    { toolCalls: [
      { name: 'write_file', arguments: { path: 'src/app.mjs', content: incrementalApp } },
      { name: 'run_self_check', arguments: {} },
      ...writeAndFinish('src/app.mjs', 'export const broken = ;').toolCalls,
    ] },
  ], { maxTurnsPerTask: 1 });
  assert.equal(result.status, 'failed');
  assert.equal(result.layerCommits.length, 1);
  assert.deepEqual(result.selfChecks.map(check => check.syntax.ok), [true, false]);
  assert.notEqual(result.selfChecks[0].sourceHash, result.selfChecks[1].sourceHash);
  assert.equal(result.taskStatuses['TASK-002'].status, 'failed');
});

test('coding increment keeps syntax checks local and requires a real final runtime check', async t => {
  const brokenApp = incrementalApp.replace('status: 200', 'status: 500');
  const result = await runIncrement(t, [['src/model.mjs'], ['src/app.mjs']], [
    writeAndFinish('src/model.mjs', 'export const invalid = ;'),
    messages => {
      const response = JSON.parse(messages.at(-1).content);
      assert.equal(response.layerCheck.syntax.ok, false);
      return writeAndFinish('src/model.mjs', 'export const valid = 1;');
    },
    writeAndFinish('src/app.mjs', brokenApp),
  ], { maxTurns: 3 });
  assert.equal(result.status, 'failed');
  assert.equal(result.selfChecks.length, 1);
  assert.equal(result.selfChecks[0].smoke.status, 500);
  assert.equal(result.layerCommits.length, 1);
  assert.equal(result.taskStatuses['TASK-002'].status, 'failed');
});

test('coding increment preserves the original single-stage path on review rework', async t => {
  const result = await runIncrement(t, [['src/model.mjs'], ['src/app.mjs']], [
    messages => {
      assert.match(messages[1].content, /fix the review finding/u);
      assert.doesNotMatch(messages[1].content, /## Current task/u);
      return writeAndFinish('src/app.mjs', incrementalApp);
    },
  ], { attempt: 2, feedback: 'fix the review finding' });
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.turns, 1);
  assert.equal(result.receipts[0].purpose, 'coding_turn_1');
  assert.equal(result.selfChecks.length, 1);
});

test('agentic coder blocks protected shell writes and rejects premature finish()', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-guard-'));
  try {
    const llm = scriptedLlm([
      {
        // Attempt to overwrite server.mjs, package.json, and escape path, plus write broken syntax
        toolCalls: [
          { name: 'write_file', arguments: { path: 'server.mjs', content: 'hacked' } },
          { name: 'write_file', arguments: { path: 'package.json', content: '{}' } },
          { name: 'write_file', arguments: { path: '../outside.mjs', content: 'x' } },
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: 'export function broken( {' } },
          { name: 'finish', arguments: { summary: 'Pretend done' } },
        ],
      },
      messages => {
        const toolResults = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
        assert.equal(toolResults[0].ok, false);
        assert.match(toolResults[0].error, /platform-owned/u);
        assert.equal(toolResults[1].ok, false);
        assert.equal(toolResults[2].ok, false);
        // finish() was rejected because syntax check failed
        assert.equal(toolResults[4].ok, false);
        assert.equal(toolResults[4].accepted, false);
        assert.equal(toolResults[4].selfCheck.syntax.ok, false);
        const fixedSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close(){} }; }\n';
        return {
          toolCalls: [
            { name: 'write_file', arguments: { path: 'src/app.mjs', content: fixedSource } },
            { name: 'finish', arguments: { summary: 'Fixed syntax.' } },
          ],
        };
      },
    ]);

    const result = await runAgenticCoder({
      llm,
      requirements: 'Minimal page.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 5,
    });

    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.turns, 2);
    assert.deepEqual(result.selfChecks.map(check => check.ok), [false, true]);
    assert.equal(result.selfChecks[1].sourceHash, result.sourceHash);
    await verifyWebShell({ workspace: result.workspace });
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder stops cleanly after 2 consecutive no-progress turns', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-stall-'));
  try {
    const llm = scriptedLlm([
      { content: 'Thinking about it...', toolCalls: [] },
      { content: 'Still thinking...', toolCalls: [] },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Minimal page.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 6,
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.turns, 2);
    assert.match(result.error, /2 consecutive turns/u);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder allows inspecting multiple files before editing during rework', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-rework-read-'));
  try {
    const initialFiles = [
      { path: 'src/app.mjs', content: 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>old</main>" }; }, close(){} }; }\n' },
      { path: 'public/index.html', content: '<main>old</main>\n' },
    ];
    const llm = scriptedLlm([
      { toolCalls: [{ name: 'read_file', arguments: { path: 'src/app.mjs' } }] },
      { toolCalls: [{ name: 'read_file', arguments: { path: 'public/index.html' } }] },
      { toolCalls: [{ name: 'edit_file', arguments: { path: 'src/app.mjs', target: 'old', replacement: 'fixed' } }, { name: 'finish', arguments: { summary: 'Fixed after reading both files.' } }] },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Render fixed.',
      rootDir,
      initialFiles,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 6,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder browserSmoke catches client JS pageerror in real Edge and lets coder self-fix', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-browser-smoke-'));
  try {
    const llm = scriptedLlm([
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'import fs from "node:fs";',
                'export async function createApp() {',
                '  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");',
                '  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: html };',
                '      if (req.path === "/app.js") return { status: 200, headers: { "content-type": "application/javascript" }, body: js };',
                '      return { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/index.html',
              content: '<!doctype html><html><body><main data-testid="app-root">Hello</main><div data-testid="empty-state" hidden>Empty</div><script src="/app.js"></script></body></html>',
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/app.js',
              content: 'undefinedBrokenFn();',
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      messages => {
        const checkMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkMsg.ok, false);
        assert.equal(checkMsg.smoke.browserSmoke.ok, false);
        assert.ok(checkMsg.smoke.browserSmoke.pageErrors.some(e => /undefinedBrokenFn/u.test(e)));
        assert.ok(checkMsg.smoke.browserSmoke.visibleTestIds.includes('app-root'));
        assert.ok(checkMsg.smoke.browserSmoke.hiddenTestIds.includes('empty-state'));
        return {
          toolCalls: [
            {
              name: 'edit_file',
              arguments: {
                path: 'public/app.js',
                target: 'undefinedBrokenFn();',
                replacement: 'document.querySelector("[data-testid=empty-state]").hidden = false;',
              },
            },
            { name: 'run_self_check', arguments: {} },
          ],
        };
      },
      messages => {
        const checkMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkMsg.ok, true);
        assert.equal(checkMsg.smoke.browserSmoke.ok, true);
        assert.ok(checkMsg.smoke.browserSmoke.visibleTestIds.includes('empty-state'));
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Fixed client JS error and unhid empty state.',
            },
          }],
        };
      },
    ]);

    const result = await runAgenticCoder({
      llm,
      requirements: 'Render empty state cleanly.',
      rootDir,
      useSandbox: false,
      browserSmoke: true,
      startRuntime: createLocalMockRuntime(),
      maxTurns: 5,
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder probe_browser runs declarative Edge interaction steps and reports real DOM text', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-probe-'));
  try {
    const llm = scriptedLlm([
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'import fs from "node:fs";',
                'export async function createApp() {',
                '  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");',
                '  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: html };',
                '      if (req.path === "/app.js") return { status: 200, headers: { "content-type": "application/javascript" }, body: js };',
                '      return { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/index.html',
              content: '<!doctype html><html><body><input data-testid="name-input"><button type="button" data-testid="add-btn">Add</button><div data-testid="greeting">Empty</div><script src="/app.js"></script></body></html>',
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/app.js',
              content: 'document.querySelector("[data-testid=add-btn]").addEventListener("click", () => { document.querySelector("[data-testid=greeting]").textContent = "Hi " + document.querySelector("[data-testid=name-input]").value; });',
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      {
        toolCalls: [
          {
            name: 'probe_browser',
            arguments: {
              viewport: 'desktop',
              steps: [
                { action: 'fill', testId: 'name-input', value: 'Taskflow' },
                { action: 'click', testId: 'add-btn' },
                { action: 'text', testId: 'greeting' },
                { action: 'assertNoOverflow' },
              ],
            },
          },
        ],
      },
      messages => {
        const probeMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(probeMsg.ok, true);
        assert.equal(probeMsg.steps.length, 4);
        assert.equal(probeMsg.steps[2].value, 'Hi Taskflow');
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Verified interactive flow via probe_browser.',
            },
          }],
        };
      },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Interactive greeting.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      browserSmoke: true,
      maxTurns: 6,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 3);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('agentic coder browserSmoke tolerates expected HTTP 401 on /api/auth/me during unauthenticated initial load', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'agentic-coder-auth401-'));
  try {
    const llm = scriptedLlm([
      {
        toolCalls: [
          {
            name: 'write_file',
            arguments: {
              path: 'src/app.mjs',
              content: [
                'import fs from "node:fs";',
                'export async function createApp() {',
                '  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");',
                '  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");',
                '  return {',
                '    async handle(req) {',
                '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: html };',
                '      if (req.path === "/app.js") return { status: 200, headers: { "content-type": "application/javascript" }, body: js };',
                '      if (req.path === "/api/auth/me") return { status: 401, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "unauthorized" }) };',
                '      return { status: 404, headers: { "content-type": "text/plain" }, body: "not found" };',
                '    },',
                '    close() {},',
                '  };',
                '}',
              ].join('\n'),
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/index.html',
              content: '<!doctype html><html><body><main data-testid="login-view">Please sign in</main><script src="/app.js"></script></body></html>',
            },
          },
          {
            name: 'write_file',
            arguments: {
              path: 'public/app.js',
              content: 'fetch("/api/auth/me").catch(() => {});',
            },
          },
          { name: 'run_self_check', arguments: {} },
        ],
      },
      messages => {
        const checkMsg = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkMsg.ok, true);
        assert.equal(checkMsg.smoke.browserSmoke.ok, true);
        assert.deepEqual(checkMsg.smoke.browserSmoke.failedRequests, []);
        return {
          toolCalls: [{
            name: 'finish',
            arguments: {
              summary: 'Auth-gated homepage passed smoke cleanly.',
            },
          }],
        };
      },
    ]);
    const result = await runAgenticCoder({
      llm,
      requirements: 'Auth gated web app.',
      rootDir,
      useSandbox: false,
      startRuntime: createLocalMockRuntime(),
      browserSmoke: true,
      maxTurns: 5,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.turns, 2);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('a resumed integration repair gets one full work slot without shrinking the delivery budget', async t => {
  const { allocateCodingBudget } = await import('../lib/agentic/nodes/context.mjs');
  const ctx = {
    limits: { ...AGENTIC_BUDGET }, totalCalls: 104, budgetOverrides: {}, controller: new AbortController(),
    startedAt: Date.now(), codingDraft: { taskId: null }, taskPlan: { tasks: Array(6).fill({}) },
  };
  t.after(() => clearTimeout(ctx.timer));
  const full = allocateCodingBudget(ctx, 6);
  const previous = { ...ctx.limits };
  const retry = allocateCodingBudget(ctx, 0);
  assert.equal(retry.maxTurns, full.maxTurnsPerTask);
  assert.equal(retry.timeoutMs, full.timeoutMs / 6);
  assert.equal(ctx.limits.timeoutMs, previous.timeoutMs);
  assert.equal(ctx.limits.maxTotalCalls, previous.maxTotalCalls);
  ctx.budgetOverrides = { maxTotalCalls: 120, timeoutMs: 58_000, maxCoderTurnsPerAttempt: 8 };
  Object.assign(ctx.limits, ctx.budgetOverrides);
  assert.equal(allocateCodingBudget(ctx, 0).maxTurns, 8);
  assert.equal(ctx.limits.maxTotalCalls, 120);
  assert.equal(ctx.limits.timeoutMs, 58_000);
});

test('restoring directly at verification still allocates work for the planned browser journeys and respects explicit budgets', async t => {
  const { allocateVerificationBudget } = await import('../lib/agentic/nodes/context.mjs');
  const ctx = { limits: { ...AGENTIC_BUDGET }, totalCalls: 36, budgetOverrides: {}, runBrowser: true,
    controller: new AbortController(), startedAt: Date.now(), specResult: { spec: {} },
    designReview: { testPlan: { testMatrix: [
      ...Array(6).fill({ viewport: 'desktop' }), ...Array(30).fill({ viewport: 'api' }),
    ] } },
  };
  t.after(() => clearTimeout(ctx.timer));
  allocateVerificationBudget(ctx);
  assert.ok(ctx.limits.maxTotalCalls > ctx.totalCalls + 120);
  assert.ok(ctx.limits.timeoutMs > 900_000);
  const first = { ...ctx.limits };
  allocateVerificationBudget(ctx);
  assert.deepEqual(ctx.limits, first);
  ctx.designReview.testPlan.testMatrix.push(...Array(40).fill({ viewport: 'api' }));
  allocateVerificationBudget(ctx);
  assert.deepEqual(ctx.limits, first);
  ctx.budgetOverrides = { maxTotalCalls: 57, timeoutMs: 15_000 };
  Object.assign(ctx.limits, ctx.budgetOverrides);
  allocateVerificationBudget(ctx);
  assert.equal(ctx.limits.maxTotalCalls, 57);
  assert.equal(ctx.limits.timeoutMs, 15_000);
});

test('failed increment retains actual test location and the checked source without claiming a full check', async t => {
  const file = 'tests/asset.test.mjs';
  const source = 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("approve", () => {\n  assert.equal(stock, 1);\n});';
  const failure = { file, name: 'approve', message: '3 !== 1', stack: 'AssertionError at TestContext.<anonymous> (tests/asset.test.mjs:4:10)' };
  const runTests = async () => ({ ok: false, passed: 0, failed: 1, failures: [failure], cases: [{ name: 'approve', passed: false }] });
  const result = await runIncrement(t, [['src/app.mjs'], [file], ['public/ui.js']], [
    writeAndFinish('src/app.mjs', incrementalApp),
    writeAndFinish(file, source),
  ], { maxTurns: 2, maxTurnsPerTask: 1, runTests });
  assert.equal(result.status, 'failed');
  assert.equal(result.selfChecks.length, 0);
  assert.equal(result.layerCommits.length, 1);
  const report = result.lastIncrementalCheck;
  assert.equal(report?.ok, false);
  assert.equal(report.sourceHash, (await import('../lib/agentic/coder/workspace.mjs')).computeSourceHash(result.files));
  assert.equal(report.tests.failed, 1);
  assert.equal(report.tests.failures[0].name, 'approve');
  assert.match(report.tests.failures[0].location, /asset\.test\.mjs:4.*assert.equal\(stock, 1\)/u);
  assert.ok(!report.smoke);
});

test('a blocking implementation defect cannot pass by repeating green checks on identical files', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'dev-rework-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const before = [{ path: 'src/app.mjs', content: incrementalApp }];
  const feedback = { blockingIssues: [{ severity: 'blocking', category: 'code_defect',
    target: 'src/app.mjs', title: 'Wrong welcome', detail: 'Show Ready now instead of Ready.' }] };
  const options = { rootDir, initialFiles: before, feedback, attempt: 2, requirements: 'Welcome',
    startRuntime: createLocalMockRuntime(), useSandbox: false, browserSmoke: false };
  const finish = { toolCalls: [{ name: 'finish', arguments: { summary: 'Everything passed' } }] };
  const budget = await runAgenticCoder({ ...options, maxTurns: 1, llm: scriptedLlm([finish]) });
  assert.equal(budget.status, 'failed');
  assert.match(budget.error, /unchanged.*Wrong welcome/iu);
  const fix = await runAgenticCoder({ ...options, maxTurns: 3, llm: scriptedLlm([
    finish,
    messages => {
      assert.match(messages.at(-1).content, /unchanged.*Wrong welcome/iu);
      return writeAndFinish('src/app.mjs', incrementalApp.replace('Ready', 'Ready now'));
    },
  ]) });
  assert.equal(fix.status, 'completed', fix.error);
  assert.equal(fix.turns, 2);
  assert.match(fix.files.find(f => f.path === 'src/app.mjs').content, /Ready now/u);
});

test('only final integration can borrow unused default turns without exceeding an explicit task or attempt ceiling', async t => {
  const run = options => runIncrement(t, [['src/db.mjs'], ['src/app.mjs']], [
    writeAndFinish('src/db.mjs', 'export const stock = 1;'),
    ...taskTurns('src/app.mjs', incrementalApp, 49),
  ], { maxTurns: 50, ...options });
  const ok = await run({});
  assert.equal(ok.status, 'completed', ok.error);
  assert.equal(ok.turns, 50);
  assert.equal(ok.selfChecks.at(-1).sourceHash, ok.sourceHash);
  assert.equal(ok.layerCommits.length, 2);
  const limited = await run({ maxTurnsPerTask: 2 });
  assert.equal(limited.status, 'failed');
  assert.equal(limited.turns, 3);
  assert.equal(limited.layerCommits.length, 1);
  const short = await run({ maxTurns: 4 });
  assert.equal(short.status, 'failed');
  assert.equal(short.turns, 4);
});
