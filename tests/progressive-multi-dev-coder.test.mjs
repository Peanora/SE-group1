import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { runPostMergeContractCheck } from '../lib/agentic/coder/contract-check.mjs';
import { escapeControlCharsInJsonStrings, extractJsonObject } from '../lib/agentic/llm.mjs';
import { parseModelJson, requestDirectRepairVerdict } from '../lib/agentic/acceptance/playwright-direct.mjs';
import { extractFairWhiteboxUi } from '../lib/agentic/acceptance/playwright-whitebox.mjs';
import { runDeclarativeBrowserProbe } from '../lib/agentic/coder/browser-probe.mjs';
import { compactCoderMessages } from '../lib/agentic/coder/workspace.mjs';
import { buildReworkFeedback } from '../lib/agentic/nodes/acceptance.mjs';
import { missingDomIdHints } from '../lib/agentic/coder/probe-diagnostics.mjs';
import { buildRescueUserPrompt, isRecoverableCodingStall } from '../lib/agentic/coder/rescue.mjs';
import { selectIncrementalTestFiles } from '../lib/agentic/coder/stage-loop.mjs';
import { updateProbeFailureCounters } from '../lib/agentic/coder/tool-handlers.mjs';
import { runLayeredBrownfieldCoding } from '../lib/agentic/parallel-coder.mjs';
import { buildCoderSystemPrompt } from '../lib/agentic/prompts/coder.mjs';

const execFileAsync = promisify(execFile);

function createLocalMockRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const dbPath = path.join(workspace, '.platform', 'tmp', 'test.sqlite');
    const app = await mod.createApp({ databasePath: dbPath });
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: Buffer.concat(chunks).toString('utf8') });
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

function makeToolReply(toolCalls, purpose) {
  return {
    content: '',
    toolCalls: toolCalls.map((call, idx) => ({
      id: `tc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${idx}`,
      name: call.name,
      arguments: call.arguments ?? {},
      argumentsText: JSON.stringify(call.arguments ?? {}),
      parseError: null,
    })),
    finishReason: 'tool_calls',
    usage: { inputTokens: 80, outputTokens: 40, usageKnown: true },
    receipt: {
      role: 'coding',
      purpose,
      model: 'mock-parallel',
      finishReason: 'tool_calls',
      inputTokens: 80,
      outputTokens: 40,
      usageKnown: true,
      durationMs: 12,
      error: null,
    },
  };
}

function extractTaskId(messages) {
  const userText = String(messages[1]?.content ?? '');
  const match = /"id":"(TASK-\d+)"/u.exec(userText);
  return match ? match[1] : 'UNKNOWN';
}

function buildDiamondPlan() {
  const tasks = [
    { id: 'TASK-001', title: 'Foundation DB', taskRole: 'foundation', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/db.mjs'] },
    { id: 'TASK-002', title: 'Orders Module', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'], writePaths: ['src/orders.mjs', 'tests/orders.test.mjs'] },
    { id: 'TASK-003', title: 'Users Module', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-003'], writePaths: ['src/users.mjs', 'tests/users.test.mjs'] },
    { id: 'TASK-004', title: 'App Integration', taskRole: 'integration', dependsOn: ['TASK-002', 'TASK-003'], requirementIds: ['REQ-001', 'REQ-002', 'REQ-003'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/app.test.mjs'] },
  ];
  const layeredPlan = {
    layers: [
      { layer: 0, taskIds: ['TASK-001'] },
      { layer: 1, taskIds: ['TASK-002', 'TASK-003'] },
      { layer: 2, taskIds: ['TASK-004'] },
    ],
  };
  return { taskPlan: { planRevision: 'rev-diamond-1', architecture: { overview: 'Diamond test app' }, tasks }, layeredPlan };
}

const DB_SRC = 'export function createStore() { return { orders: ["o1"], users: ["u1"] }; }\n';
const ORDERS_SRC = 'export function listOrders(store) { return store.orders; }\n';
const ORDERS_TEST = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createStore } from "../src/db.mjs";\nimport { listOrders } from "../src/orders.mjs";\ntest("orders", () => { assert.deepEqual(listOrders(createStore()), ["o1"]); });\n';
const USERS_SRC = 'export function listUsers(store) { return store.users; }\n';
const USERS_TEST = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createStore } from "../src/db.mjs";\nimport { listUsers } from "../src/users.mjs";\ntest("users", () => { assert.deepEqual(listUsers(createStore()), ["u1"]); });\n';
const APP_SRC = [
  'import { createStore } from "./db.mjs";',
  'import { listOrders } from "./orders.mjs";',
  'import { listUsers } from "./users.mjs";',
  'export async function createApp() {',
  '  const store = createStore();',
  '  return {',
  '    async handle(req) {',
  '      if (req.path === "/") return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>OK</h1>" };',
  '      if (req.path === "/api/summary") return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ orders: listOrders(store), users: listUsers(store) }) };',
  '      return { status: 404, headers: { "content-type": "application/json" }, body: "{}" };',
  '    },',
  '    close() {},',
  '  };',
  '}',
].join('\n');
const APP_TEST = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createApp } from "../src/app.mjs";\ntest("summary", async () => { const app = await createApp({ databasePath: ":memory:" }); const r = await app.handle({ method: "GET", path: "/api/summary", headers: {}, body: "" }); assert.equal(JSON.parse(r.body).orders[0], "o1"); assert.equal(JSON.parse(r.body).users[0], "u1"); app.close(); });\n';

test('Stage 1: greenfield diamond middle layer runs 2 Devs concurrently in lightweight clones and integrates cleanly', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-stage1-par-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const { taskPlan, layeredPlan } = buildDiamondPlan();
  const turnsByTask = new Map();
  let activeParallel = 0;
  let peakParallel = 0;
  // Scheduling a second isolated clone easily takes longer than a fixed
  // sleep on a busy machine. Neither worker may finish its first call until
  // the other actually enters; serial execution must still fail this test.
  const firstCalls = new Set();
  const bothStarted = Promise.withResolvers();

  const llm = {
    async chat({ messages, purpose }) {
      const taskId = extractTaskId(messages);
      const step = (turnsByTask.get(taskId) ?? 0) + 1;
      turnsByTask.set(taskId, step);

      if (taskId === 'TASK-002' || taskId === 'TASK-003') {
        activeParallel += 1;
        peakParallel = Math.max(peakParallel, activeParallel);
        if (step === 1) {
          firstCalls.add(taskId);
          if (firstCalls.size === 2) bothStarted.resolve();
          await Promise.race([bothStarted.promise, delay(5000, null, { ref: false }).then(() => {
            throw Error('Both workers must enter their first call before either can finish');
          })]);
        }
        activeParallel -= 1;
      }

      if (taskId === 'TASK-001') {
        if (step === 1) return makeToolReply([{ name: 'write_file', arguments: { path: 'src/db.mjs', content: DB_SRC } }, { name: 'finish', arguments: { summary: 'db done' } }], purpose);
      }
      if (taskId === 'TASK-002') {
        if (step === 1) return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/orders.mjs', content: ORDERS_SRC } },
          { name: 'write_file', arguments: { path: 'tests/orders.test.mjs', content: ORDERS_TEST } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
        const checkOut = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkOut.ok, true);
        assert.equal(checkOut.tests.passed, 1);
        return makeToolReply([{ name: 'finish', arguments: { summary: 'orders done' } }], purpose);
      }
      if (taskId === 'TASK-003') {
        if (step === 1) return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/users.mjs', content: USERS_SRC } },
          { name: 'write_file', arguments: { path: 'tests/users.test.mjs', content: USERS_TEST } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
        const checkOut = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
        assert.equal(checkOut.ok, true);
        assert.equal(checkOut.tests.passed, 1);
        return makeToolReply([{ name: 'finish', arguments: { summary: 'users done' } }], purpose);
      }
      if (taskId === 'TASK-004') {
        if (step === 1) return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: APP_SRC } },
          { name: 'write_file', arguments: { path: 'public/index.html', content: '<h1>OK</h1>' } },
          { name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: APP_TEST } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
        return makeToolReply([{ name: 'finish', arguments: { summary: 'integrated' } }], purpose);
      }
      throw new Error(`Unexpected turn ${step} for ${taskId}`);
    },
  };

  const result = await runAgenticCoder({
    llm,
    requirements: 'Build diamond orders + users app',
    taskPlan,
    layeredPlan,
    maxParallelDevs: 2,
    rootDir,
    useSandbox: false,
    startRuntime: createLocalMockRuntime(),
    maxTurnsPerTask: 6,
  });

  assert.equal(result.status, 'completed', result.error || '');
  assert.deepEqual([...firstCalls].sort(), ['TASK-002', 'TASK-003']);
  assert.equal(peakParallel, 2, 'TASK-002 and TASK-003 must execute concurrently');
  assert.equal(result.parallelSummary.succeededInParallel, 2);
  assert.equal(result.parallelSummary.fallbackToSerial, 0);
  assert.equal(result.parallelSummary.mergeConflicts, 0);
  assert.equal(result.taskStatuses['TASK-002'].executionMode, 'parallel');
  assert.equal(result.taskStatuses['TASK-003'].executionMode, 'parallel');
  assert.ok(result.files.some(f => f.path === 'src/orders.mjs'));
  assert.ok(result.files.some(f => f.path === 'src/users.mjs'));
});

function handleFallbackTaskThree(messages, purpose, count, state) {
  const isParallelRun = String(messages[0]?.content ?? '').includes('PARALLEL module task');
  if (!isParallelRun) {
    if (String(messages[1]?.content ?? '').includes('src/orders.mjs')) state.serialFallbackSawOrders = true;
    return makeToolReply([{ name: 'write_file', arguments: { path: 'src/users.mjs', content: USERS_SRC } }, { name: 'finish', arguments: { summary: 'users serial recovery' } }], purpose);
  }
  if (count === 1) {
    return makeToolReply([{ name: 'write_file', arguments: { path: 'src/db.mjs', content: '// illegal edit' } }], purpose);
  }
  const lastTool = JSON.parse(messages.filter(m => m.role === 'tool').at(-1).content);
  if (lastTool.ok === false && /Parallel worker strict write scope/u.test(lastTool.error)) {
    state.scopeRejectionSeen = true;
  }
  return { content: 'stuck in parallel', toolCalls: [], finishReason: 'stop', receipt: { role: 'coding', purpose, model: 'mock', inputTokens: 20, outputTokens: 10, usageKnown: true, durationMs: 5, error: null } };
}

test('Stage 1: strictWriteScope blocks out-of-scope edits, retains succeeded sibling, and degrades failed worker to serial fallback', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-stage1-fallback-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const { taskPlan, layeredPlan } = buildDiamondPlan();
  const state = { scopeRejectionSeen: false, serialFallbackSawOrders: false };
  const callsByTask = new Map();

  const llm = {
    async chat({ messages, purpose }) {
      const taskId = extractTaskId(messages);
      const count = (callsByTask.get(taskId) ?? 0) + 1;
      callsByTask.set(taskId, count);

      if (taskId === 'TASK-001') {
        return makeToolReply([{ name: 'write_file', arguments: { path: 'src/db.mjs', content: DB_SRC } }, { name: 'finish', arguments: { summary: 'db' } }], purpose);
      }
      if (taskId === 'TASK-002') {
        return makeToolReply([{ name: 'write_file', arguments: { path: 'src/orders.mjs', content: ORDERS_SRC } }, { name: 'finish', arguments: { summary: 'orders' } }], purpose);
      }
      if (taskId === 'TASK-003') return handleFallbackTaskThree(messages, purpose, count, state);
      if (taskId === 'TASK-004') {
        if (count === 1) return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: APP_SRC } },
          { name: 'write_file', arguments: { path: 'public/index.html', content: '<h1>OK</h1>' } },
          { name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: APP_TEST } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
        return makeToolReply([{ name: 'finish', arguments: { summary: 'integrated' } }], purpose);
      }
      throw new Error(`Unexpected task ${taskId}`);
    },
  };

  const result = await runAgenticCoder({
    llm,
    requirements: 'Test partial parallel fallback',
    taskPlan,
    layeredPlan,
    maxParallelDevs: 2,
    rootDir,
    useSandbox: false,
    startRuntime: createLocalMockRuntime(),
    maxTurnsPerTask: 6,
  });

  assert.equal(result.status, 'completed', result.error || '');
  assert.equal(state.scopeRejectionSeen, true);
  assert.equal(state.serialFallbackSawOrders, true);
  assert.equal(result.parallelSummary.succeededInParallel, 1);
  assert.equal(result.parallelSummary.fallbackToSerial, 1);
  assert.deepEqual(result.parallelSummary.batches[0].appliedTaskIds, ['TASK-002']);
  assert.deepEqual(result.parallelSummary.batches[0].fallbackTaskIds, ['TASK-003']);
});

test('Stage 1: parallel batch increments persist and resume deterministically without rerunning completed parallel tasks', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-stage1-resume-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const { taskPlan, layeredPlan } = buildDiamondPlan();
  let savedCatalog = null;

  const firstRunLlm = {
    async chat({ messages, purpose }) {
      const taskId = extractTaskId(messages);
      if (taskId === 'TASK-001') return makeToolReply([{ name: 'write_file', arguments: { path: 'src/db.mjs', content: DB_SRC } }, { name: 'finish', arguments: { summary: 'db' } }], purpose);
      if (taskId === 'TASK-002') return makeToolReply([{ name: 'write_file', arguments: { path: 'src/orders.mjs', content: ORDERS_SRC } }, { name: 'finish', arguments: { summary: 'orders' } }], purpose);
      if (taskId === 'TASK-003') return makeToolReply([{ name: 'write_file', arguments: { path: 'src/users.mjs', content: USERS_SRC } }, { name: 'finish', arguments: { summary: 'users' } }], purpose);
      if (taskId === 'TASK-004') throw new Error('simulated_crash_at_integration');
      throw new Error(`Unexpected ${taskId}`);
    },
  };

  const failed = await runAgenticCoder({
    llm: firstRunLlm,
    requirements: 'Resume parallel batch test',
    taskPlan,
    layeredPlan,
    maxParallelDevs: 2,
    rootDir,
    useSandbox: false,
    startRuntime: createLocalMockRuntime(),
    onIncrement: async catalog => { savedCatalog = structuredClone(catalog); },
    maxTurnsPerTask: 4,
  });
  assert.equal(failed.status, 'failed');
  assert.ok(savedCatalog);
  assert.equal(savedCatalog.commits.length, 2);
  assert.equal(savedCatalog.commits[1].kind, 'parallel_batch');
  assert.deepEqual(savedCatalog.commits[1].taskIds, ['TASK-002', 'TASK-003']);

  const resumedTasksCalled = [];
  let resumeStep = 0;
  const resumeLlm = {
    async chat({ messages, purpose }) {
      const taskId = extractTaskId(messages);
      resumedTasksCalled.push(taskId);
      resumeStep += 1;
      if (resumeStep === 1) {
        return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: APP_SRC } },
          { name: 'write_file', arguments: { path: 'public/index.html', content: '<h1>OK</h1>' } },
          { name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: APP_TEST } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
      }
      return makeToolReply([{ name: 'finish', arguments: { summary: 'resumed integration ok' } }], purpose);
    },
  };

  const resumed = await runAgenticCoder({
    llm: resumeLlm,
    requirements: 'Resume parallel batch test',
    taskPlan,
    layeredPlan,
    increments: savedCatalog,
    maxParallelDevs: 2,
    rootDir,
    useSandbox: false,
    startRuntime: createLocalMockRuntime(),
    maxTurnsPerTask: 4,
  });
  assert.equal(resumed.status, 'completed', resumed.error || '');
  assert.deepEqual([...new Set(resumedTasksCalled)], ['TASK-004'], 'Only TASK-004 should execute on resume');
});

test('Stage 2: 3-way parallel batch runs post-merge contract check and hands off export drift diagnostics to integration Dev', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-stage2-drift-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const tasks = [
    { id: 'TASK-001', title: 'DB', taskRole: 'foundation', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/db.mjs'] },
    { id: 'TASK-002', title: 'Orders', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'], writePaths: ['src/orders.mjs'] },
    { id: 'TASK-003', title: 'Users', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-003'], writePaths: ['src/users.mjs'] },
    { id: 'TASK-004', title: 'Reports', taskRole: 'module', dependsOn: ['TASK-001'], requirementIds: ['REQ-004'], writePaths: ['src/reports.mjs'] },
    { id: 'TASK-005', title: 'Integrate', taskRole: 'integration', dependsOn: ['TASK-002', 'TASK-003', 'TASK-004'], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs', 'public/index.html', 'tests/app.test.mjs'] },
  ];
  const layeredPlan = {
    layers: [
      { layer: 0, taskIds: ['TASK-001'] },
      { layer: 1, taskIds: ['TASK-002', 'TASK-003', 'TASK-004'] },
      { layer: 2, taskIds: ['TASK-005'] },
    ],
  };
  let integrationSawDriftPrompt = false;
  let intStep = 0;

  const llm = {
    async chat({ messages, purpose }) {
      const taskId = extractTaskId(messages);
      if (taskId === 'TASK-001') return makeToolReply([{ name: 'write_file', arguments: { path: 'src/db.mjs', content: DB_SRC } }, { name: 'finish', arguments: { summary: 'db' } }], purpose);
      if (taskId === 'TASK-002') return makeToolReply([{ name: 'write_file', arguments: { path: 'src/orders.mjs', content: ORDERS_SRC } }, { name: 'finish', arguments: { summary: 'orders' } }], purpose);
      if (taskId === 'TASK-003') return makeToolReply([{ name: 'write_file', arguments: { path: 'src/users.mjs', content: USERS_SRC } }, { name: 'finish', arguments: { summary: 'users' } }], purpose);
      if (taskId === 'TASK-004') {
        // Intentional semantic drift: imports getOrders instead of listOrders!
        return makeToolReply([{ name: 'write_file', arguments: { path: 'src/reports.mjs', content: 'import { getOrders } from "./orders.mjs";\nexport function reportCount(s) { return getOrders(s).length; }\n' } }, { name: 'finish', arguments: { summary: 'reports' } }], purpose);
      }
      if (taskId === 'TASK-005') {
        intStep += 1;
        if (intStep === 1) {
          const userPrompt = String(messages[1]?.content ?? '');
          integrationSawDriftPrompt = userPrompt.includes('Post-Merge Cross-Module Contract Diagnostics') && userPrompt.includes('getOrders') && userPrompt.includes('listOrders');
          return makeToolReply([
            { name: 'edit_file', arguments: { path: 'src/reports.mjs', target: 'getOrders', replacement: 'listOrders', replace_all: true } },
            { name: 'write_file', arguments: { path: 'src/app.mjs', content: APP_SRC } },
            { name: 'write_file', arguments: { path: 'public/index.html', content: '<h1>OK</h1>' } },
            { name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: APP_TEST } },
            { name: 'run_self_check', arguments: {} },
          ], purpose);
        }
        return makeToolReply([{ name: 'finish', arguments: { summary: 'fixed drift and integrated' } }], purpose);
      }
      throw new Error(`Unexpected ${taskId}`);
    },
  };

  const result = await runAgenticCoder({
    llm,
    requirements: '3-way parallel drift test',
    taskPlan: { planRevision: 'rev-3way', architecture: { overview: '3-way' }, tasks },
    layeredPlan,
    maxParallelDevs: 3,
    rootDir,
    useSandbox: false,
    startRuntime: createLocalMockRuntime(),
    maxTurnsPerTask: 6,
  });

  assert.equal(result.status, 'completed', result.error || '');
  assert.equal(result.parallelSummary.succeededInParallel, 3);
  assert.equal(integrationSawDriftPrompt, true, 'Integration Dev must receive post-merge contract drift diagnostics');
  assert.ok(result.postMergeDiagnostics.issues.some(i => i.code === 'missing_named_export' && i.imported === 'getOrders'));
});

async function gitCmd(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

test('Stage 3: runLayeredBrownfieldCoding executes multi-layer DAGs and recovers failed parallel workers serially on integration worktree', async t => {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-layered-repo-'));
  const worktreesRoot = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-layered-wt-'));
  t.after(async () => {
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  });

  await gitCmd(repoDir, ['init', '-b', 'main']);
  await gitCmd(repoDir, ['config', 'user.name', 'Test User']);
  await gitCmd(repoDir, ['config', 'user.email', 'test@local.invalid']);
  await mkdir(path.join(repoDir, 'src'), { recursive: true });
  await mkdir(path.join(repoDir, 'test'), { recursive: true });
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'bf-layered', type: 'module', scripts: { test: 'node --test' } }, null, 2));
  await writeFile(path.join(repoDir, 'src/a.mjs'), 'export const A = 1;\n');
  await writeFile(path.join(repoDir, 'src/b.mjs'), 'export const B = 2;\n');
  await writeFile(path.join(repoDir, 'src/index.mjs'), 'import { A } from "./a.mjs";\nimport { B } from "./b.mjs";\nexport const sum = () => A + B;\n');
  await writeFile(path.join(repoDir, 'test/app.test.mjs'), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sum } from "../src/index.mjs";\ntest("sum", () => { assert.equal(sum(), 30); });\n');
  await gitCmd(repoDir, ['add', '-A']);
  await gitCmd(repoDir, ['commit', '-m', 'init']);
  const baseHead = await gitCmd(repoDir, ['rev-parse', 'HEAD']);

  const tasks = [
    { id: 'T1', title: 'Update A to 10', writePaths: ['src/a.mjs'], dependsOn: [] },
    { id: 'T2', title: 'Update B to 20', writePaths: ['src/b.mjs'], dependsOn: [] },
    { id: 'T3', title: 'Expose total in index', writePaths: ['src/index.mjs'], dependsOn: ['T1', 'T2'] },
  ];

  let t2Attempts = 0;
  const llmForRole = (_role, task) => {
    let step = 0;
    return {
      async chat() {
        step += 1;
        if (task.id === 'T2' && t2Attempts === 0) {
          t2Attempts += 1;
          throw new Error('simulated_transient_parallel_failure');
        }
        if (step === 1) {
          const contentById = {
            T1: { path: 'src/a.mjs', content: 'export const A = 10;\n' },
            T2: { path: 'src/b.mjs', content: 'export const B = 20;\n' },
            T3: { path: 'src/index.mjs', content: 'import { A } from "./a.mjs";\nimport { B } from "./b.mjs";\nexport const sum = () => A + B;\nexport const integrated = true;\n' },
          };
          const target = contentById[task.id];
          return {
            content: '',
            toolCalls: [{ id: `${task.id}-w`, function: { name: 'write_file', arguments: JSON.stringify(target) } }],
            receipt: { model: 'mock', inputTokens: 10, outputTokens: 10, durationMs: 5 },
          };
        }
        return {
          content: '',
          toolCalls: [{ id: `${task.id}-f`, function: { name: 'finish', arguments: JSON.stringify({ summary: `${task.id} done` }) } }],
          receipt: { model: 'mock', inputTokens: 5, outputTokens: 5, durationMs: 5 },
        };
      },
    };
  };

  const out = await runLayeredBrownfieldCoding({
    llmForRole,
    repoPath: repoDir,
    requirements: 'Update A, B and wire index',
    tasks,
    worktreesRoot,
    runId: 'bf-layered-1',
    enforceWriteScope: true,
  });

  assert.equal(out.ok, true, out.summary);
  assert.deepEqual(out.parallelSummary.fallbackTaskIds, ['T2']);
  assert.equal(await gitCmd(repoDir, ['rev-parse', 'HEAD']), baseHead, 'Host repo HEAD must remain untouched');
  const idxAfter = await readFile(path.join(out.worktreePath, 'src/index.mjs'), 'utf8');
  assert.match(idxAfter, /export const integrated = true/u);
});

test('Stage 2: sandbox auth transport prompt and advisory post-merge authHints catch Authorization/Secure pitfalls', () => {
  const sysPrompt = buildCoderSystemPrompt(null, false, { needsAuth: true });
  assert.match(sysPrompt, /STRIPS `Authorization` headers/u);
  assert.match(sysPrompt, /NEVER add the `Secure` cookie attribute/u);

  const report = runPostMergeContractCheck({
    files: [
      { path: 'src/auth.mjs', content: 'export function cookieHeader(tok) { return `app_session=${tok}; HttpOnly; Path=/; Secure`; }\n' },
      { path: 'public/api.js', content: 'export function apiFetch(url, tok) { return fetch(url, { headers: { Authorization: `Bearer ${tok}` } }); }\n' },
    ],
  });
  assert.equal(report.ok, true, 'authHints must stay advisory and never block merges');
  assert.equal(report.authHints.length, 2);
  assert.ok(report.authHints.some(h => h.code === 'sandbox_strips_authorization_header' && h.file === 'public/api.js'));
  assert.ok(report.authHints.some(h => h.code === 'cookie_secure_flag_on_http' && h.file === 'src/auth.mjs'));

  const domHints = missingDomIdHints([
    { path: 'public/index.html', content: '<input id="username-input" data-testid="login-username"><button data-testid="login-submit">Go</button><div id="view-login"></div>' },
    {
      path: 'public/app.js',
      content: [
        'const ok1 = document.getElementById("username-input");',
        'const okFallback = document.querySelector(\'[data-testid="login-submit"]\') || document.getElementById("login-submit");',
        'const okIdFallback = document.getElementById("username-input") || document.getElementById("legacy-user");',
        'const bad1 = document.getElementById("login-username");',
        'const bad2 = document.getElementById("login-section");',
        'const dyn = `<div id="tab-${name}"></div>`;',
        'const okDyn = document.getElementById("tab-devices");',
      ].join('\n'),
    },
  ]);
  assert.equal(domHints.length, 2);
  assert.match(domHints[0], /#login-username \(exists as data-testid, not id!\)/u);
  assert.match(domHints[1], /#login-section \(not found/u);

  const probeState = {};
  const failStep = [{ action: 'waitFor', target: 'tab-devices', ok: false, error: 'Timeout 5000ms' }];
  updateProbeFailureCounters(probeState, { steps: failStep, alerts: ['用户名或密码错误'], responses: ['POST /api/auth/login 401'] }, 'hash-1');
  assert.equal(probeState.sameProbeStepCount, 1);
  // Same source & same cause increments counter
  updateProbeFailureCounters(probeState, { steps: failStep, alerts: ['用户名或密码错误'], responses: ['POST /api/auth/login 401'] }, 'hash-1');
  assert.equal(probeState.sameProbeStepCount, 2);
  // Source changed AND root diagnostic cause changed -> resets sameProbeStepCount while keeping probeFailCount
  updateProbeFailureCounters(probeState, { steps: failStep, alerts: [], responses: ['GET /api/auth/me 401'] }, 'hash-2');
  assert.equal(probeState.sameProbeStepCount, 1);
  assert.equal(probeState.probeFailCount, 3);
  // Source changed but exact same root cause still increments
  updateProbeFailureCounters(probeState, { steps: failStep, alerts: [], responses: ['GET /api/auth/me 401'] }, 'hash-3');
  assert.equal(probeState.sameProbeStepCount, 2);
  assert.equal(probeState.probeFailCount, 4);
});

test('Layer 0 standalone unit tests run before src/app.mjs exists while deferring app.mjs tests', () => {
  const files = [
    { path: 'src/db.mjs', content: 'export const x = 1;' },
    { path: 'tests/db_auth.test.mjs', content: 'import { x } from "../src/db.mjs";' },
    { path: 'tests/app.test.mjs', content: 'import { createApp } from "../src/app.mjs";' },
  ];
  const selected = selectIncrementalTestFiles({ parallelWorker: false }, files);
  assert.ok(selected);
  assert.deepEqual(selected.map(f => f.path), ['src/db.mjs', 'tests/db_auth.test.mjs']);
});

test('Fresh-context stall rescue auto-injects imported dependency source and routes integration/rescue to tiered LLMs', async t => {
  assert.equal(isRecoverableCodingStall('Coding agent stalled: code edits did not resolve recurring failure across 3 checks (x).'), true);
  assert.equal(isRecoverableCodingStall('TASK-001 did not submit a verified change in 2 turns.'), false);
  assert.equal(isRecoverableCodingStall('Coding agent stopped calling tools for 2 consecutive turns without finishing.'), false);

  const previewPrompt = buildRescueUserPrompt({
    task: { id: 'TASK-004', title: 'Backend closure', writePaths: ['src/app.mjs', 'tests/app.test.mjs'] },
    error: 'Coding agent stalled: code edits did not resolve recurring failure across 3 checks',
    failureReport: {
      tests: {
        failures: [{ file: 'tests/app.test.mjs', name: 'auth', location: 'tests/app.test.mjs:10', message: '401 !== 200' }],
        diagnostics: ['[stdout] set-cookie=app_session=[object Object]'],
      },
    },
    files: [
      { path: 'src/auth.mjs', content: 'export function createSession() { return { sid: "abc" }; }\n' },
      { path: 'src/app.mjs', content: 'import { createSession } from "./auth.mjs";\nexport const sid = createSession();\n' },
      { path: 'tests/app.test.mjs', content: 'import { sid } from "../src/app.mjs";\n' },
    ],
  });
  assert.match(previewPrompt, /--- FILE: src\/auth\.mjs ---/u);
  assert.match(previewPrompt, /set-cookie=app_session=\[object Object\]/u);

  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'tf-rescue-tier-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const taskPlan = {
    planRevision: 'rev-rescue-1',
    architecture: { overview: 'Rescue tier test' },
    tasks: [
      { id: 'TASK-001', title: 'Auth foundation', taskRole: 'foundation', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/auth.mjs'] },
      { id: 'TASK-002', title: 'App integration', taskRole: 'integration', dependsOn: ['TASK-001'], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs', 'tests/app.test.mjs'] },
    ],
  };
  const layeredPlan = { layers: [{ layer: 0, taskIds: ['TASK-001'] }, { layer: 1, taskIds: ['TASK-002'] }] };

  const tierCalls = { base: 0, integration: 0, rescue: 0 };
  const authSrc = 'export function createSession() { return { sid: "ok-token" }; }\n';
  const brokenApp = 'import { createSession } from "./auth.mjs";\nexport async function createApp() { return { async handle() { return { status: 200, headers: { "content-type": "text/html", "set-cookie": `app_session=${createSession()}` }, body: "<h1>OK</h1>" }; }, close() {} }; }\n';
  const fixedApp = 'import { createSession } from "./auth.mjs";\nexport async function createApp() { return { async handle() { const { sid } = createSession(); return { status: 200, headers: { "content-type": "text/html", "set-cookie": `app_session=${sid}` }, body: "<h1>OK</h1>" }; }, close() {} }; }\n';
  const appTest = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createApp } from "../src/app.mjs";\ntest("cookie is token", async () => { const app = await createApp({ databasePath: ":memory:" }); const r = await app.handle({ method: "GET", path: "/", headers: {}, body: "" }); assert.equal(r.headers["set-cookie"], "app_session=ok-token"); app.close(); });\n';

  const llm = {
    async chat({ purpose }) {
      tierCalls.base += 1;
      return makeToolReply([
        { name: 'write_file', arguments: { path: 'src/auth.mjs', content: authSrc } },
        { name: 'finish', arguments: { summary: 'auth done' } },
      ], purpose);
    },
  };
  const integrationLlm = {
    async chat({ purpose }) {
      tierCalls.integration += 1;
      if (tierCalls.integration === 1) {
        return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: brokenApp } },
          { name: 'write_file', arguments: { path: 'tests/app.test.mjs', content: appTest } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
      }
      // Make two ineffective edits that trigger ineffectiveEditCount >= 3 stall
      return makeToolReply([
        { name: 'edit_file', arguments: { path: 'src/app.mjs', target: '<h1>OK</h1>', replacement: `<h1>OK-${tierCalls.integration}</h1>` } },
        { name: 'run_self_check', arguments: {} },
      ], purpose);
    },
  };
  let rescueSawAuthSource = false;
  const rescueLlm = {
    async chat({ messages, purpose }) {
      tierCalls.rescue += 1;
      if (tierCalls.rescue === 1) {
        rescueSawAuthSource = String(messages[1]?.content ?? '').includes('return { sid: "ok-token" }');
        return makeToolReply([
          { name: 'write_file', arguments: { path: 'src/app.mjs', content: fixedApp } },
          { name: 'run_self_check', arguments: {} },
        ], purpose);
      }
      return makeToolReply([{ name: 'finish', arguments: { summary: 'rescued cookie destructuring' } }], purpose);
    },
  };

  const result = await runAgenticCoder({
    llm,
    integrationLlm,
    rescueLlm,
    requirements: 'Auth cookie app',
    taskPlan,
    layeredPlan,
    rootDir,
    useSandbox: false,
    startRuntime: createLocalMockRuntime(),
    maxTurnsPerTask: 14,
  });

  assert.equal(result.status, 'completed', result.error || '');
  assert.equal(tierCalls.base, 1);
  assert.equal(tierCalls.integration, 3);
  assert.equal(tierCalls.rescue, 2);
  assert.equal(rescueSawAuthSource, true, 'Fresh-context rescue prompt must auto-include imported src/auth.mjs source');
  assert.equal(result.rescueSummary?.length, 1);
  assert.equal(result.rescueSummary[0].taskId, 'TASK-002');
  assert.equal(result.rescueSummary[0].recovered, true);
});

test('JSON control-char sanitizer recovers raw newlines/tabs inside JSON strings for extractJsonObject and parseModelJson', () => {
  const brokenJson = '{\n  "tests": [\n    {\n      "name": "Case 1",\n      "code": "const a = 1;\n\tconst b = \\"ok\\";\u0007"\n    }\n  ]\n}';
  assert.throws(() => JSON.parse(brokenJson), /Bad control character/u);
  const sanitized = escapeControlCharsInJsonStrings(brokenJson);
  const parsed = JSON.parse(sanitized);
  assert.equal(parsed.tests[0].name, 'Case 1');
  assert.equal(parsed.tests[0].code, 'const a = 1;\n\tconst b = "ok";\u0007');

  const fromExtract = extractJsonObject('```json\n' + brokenJson + '\n```');
  assert.equal(fromExtract.tests[0].name, 'Case 1');

  const fromPlaywright = parseModelJson({ content: 'Here is JSON:\n' + brokenJson });
  assert.equal(fromPlaywright.tests[0].code, 'const a = 1;\n\tconst b = "ok";\u0007');
});

test('E2E multi-module whitebox preserves all UI module testIds, seed hints, demo-submit note, and flags unwired CustomEvents', () => {
  const pad = '/* padding */\n'.repeat(600);
  const shortPad = '/* padding */\n'.repeat(150);
  const candidateFiles = [
    { path: 'src/db.mjs', content: 'const seedUsers = [{ username: "student", role: "student", real_name: "张同学" }];\nconst seedDevs = [{ code: "DEV-1001", name: "示波器" }];\n' },
    { path: 'public/index.html', content: '<button data-testid="demo-btn-student">学生</button><button data-testid="btn-login-submit">登录</button>\n' + shortPad },
    { path: 'public/app.js', content: 'document.querySelectorAll(".demo-btn").forEach(b => b.addEventListener("click", () => { usernameInput.value = b.dataset.username; }));\n' + shortPad },
    { path: 'public/api.js', content: 'export const api = {};\n' + pad },
    { path: 'public/ui_devices.js', content: pad + 'export function render() { return `<button data-testid="btn-borrow-${d.id}">借用</button>`; }\nwindow.dispatchEvent(new CustomEvent("open-borrow-modal"));\n' },
    { path: 'public/ui_borrows.js', content: pad + 'export function render() { return `<div data-testid="borrow-modal"><input data-testid="borrow-start-date"></div>`; }\n' },
    { path: 'public/ui_repairs.js', content: pad + 'export function render() { return `<button data-testid="btn-open-repair">报修</button>`; }\nwindow.dispatchEvent(new CustomEvent("wired-ev"));\n' },
    { path: 'public/ui_dashboard.js', content: pad + 'window.addEventListener("wired-ev", () => {});\nexport function render() { return `<div data-testid="stat-total-devices"></div>`; }\n' },
  ];

  const wb = extractFairWhiteboxUi(candidateFiles, { maxChars: 12_000, focusText: 'borrow-modal btn-borrow' });
  assert.match(wb, /public\/ui_devices\.js: data-testid=\[btn-borrow-\*\]/u);
  assert.match(wb, /public\/ui_borrows\.js: data-testid=\[borrow-modal, borrow-start-date\]/u);
  assert.match(wb, /public\/ui_repairs\.js: data-testid=\[btn-open-repair\]/u);
  assert.match(wb, /public\/ui_dashboard\.js: data-testid=\[stat-total-devices\]/u);
  assert.match(wb, /Demo login note: demo buttons only fill/u);
  assert.match(wb, /WARNING \(unwired CustomEvent\): public\/ui_devices\.js dispatches "open-borrow-modal"/u);
  assert.doesNotMatch(wb, /WARNING \(unwired CustomEvent\):.*wired-ev/u);
  assert.match(wb, /student="张同学"/u);
  assert.match(wb, /DEV-1001/u);
  assert.match(wb, /### File: public\/ui_devices\.js/u);
  assert.match(wb, /### File: public\/ui_borrows\.js/u);

  const contract = runPostMergeContractCheck({ files: candidateFiles });
  assert.equal(contract.ok, true);
  assert.equal(contract.eventHints.length, 1);
  assert.equal(contract.eventHints[0].event, 'open-borrow-modal');
  assert.equal(contract.eventHints[0].file, 'public/ui_devices.js');
});

test('requestDirectRepairVerdict retries once when healer returns JS syntax error in patch code', async () => {
  let calls = 0;
  const verdict = await requestDirectRepairVerdict({
    input: {
      requirements: 'Demo app',
      candidateFiles: [],
      async chat({ messages }) {
        calls += 1;
        if (calls === 1) {
          return { content: JSON.stringify({ action: 'patch', cause: 'selector', diagnosis: 'fix', code: 'import { test } from "./fixtures.mjs";\ntest("a", async ({ page }) => { await page.click("x");' }) };
        }
        assert.match(messages.at(-1).content, /failed validation/u);
        return { content: JSON.stringify({ action: 'patch', cause: 'selector', diagnosis: 'fixed syntax', code: 'import { test, expect } from "./fixtures.mjs";\ntest("a", async ({ page }) => { await expect(page.getByTestId("ok")).toBeVisible(); });' }) };
      },
    },
    scenario: { name: 'a' },
    code: 'import { test } from "./fixtures.mjs";\ntest("a", async () => {});',
    observation: { signal: 'timeout', observed: 'timeout' },
    failure: { message: 'timeout', snapshot: null },
    whiteboxUi: '',
    history: [],
  });
  assert.equal(calls, 2);
  assert.equal(verdict.action, 'patch');
  assert.equal(verdict.diagnosis, 'fixed syntax');
});

test('Rework feedback strips unverified root-cause guesses, probe_browser flags bad step args cleanly, and failed edit_file does not wipe prior read_file', async () => {
  const feedback = buildReworkFeedback(1, {
    review: {
      blockingCodeDefects: [
        { bugId: 'BUG-1', key: 'verified_bug', category: 'code_defect', severity: 'blocking', target: 'public/ui_borrows.js', evidenceStatus: 'verified', detail: 'Exact verified mismatch', rootCause: 'value="approve"' },
        { bugId: 'BUG-2', key: 'guessed_debounce', category: 'code_defect', severity: 'blocking', target: 'public/ui_devices.js', evidenceStatus: 'unverified', symptom: 'devices-success-banner stayed hidden', detail: 'Speculative undefined debounce() call', rootCause: 'Missing debounce helper' },
      ],
    },
    execution: { http: { passed: 25, failures: [] }, browserSuite: { failures: [] } },
  });
  assert.equal(feedback.blockingIssues[0].rootCause, 'value="approve"');
  assert.equal(feedback.blockingIssues[1].evidenceStatus, 'unverified');
  assert.equal(feedback.blockingIssues[1].symptom, 'devices-success-banner stayed hidden');
  assert.equal(feedback.blockingIssues[1].rootCause, undefined);
  assert.equal(feedback.blockingIssues[1].detail, undefined);
  assert.match(feedback.blockingIssues[1].note, /NOT verified/u);

  let runtimeBooted = false;
  const badProbe = await runDeclarativeBrowserProbe({
    workspace: '.',
    steps: [{ action: '' }],
    startRuntime: async () => { runtimeBooted = true; throw new Error('should not boot'); },
  });
  assert.equal(runtimeBooted, false);
  assert.equal(badProbe.ok, false);
  assert.equal(badProbe.invalidArguments, true);
  assert.match(badProbe.error, /Supported actions:.*click.*fill/u);

  const bigRead = JSON.stringify({ ok: true, path: 'public/ui_devices.js', startLine: 1, endLine: 200, content: 'const line = 1;\n'.repeat(120) });
  const bigSearch = JSON.stringify({ ok: true, matches: Array.from({ length: 60 }, (_, idx) => ({ path: 'src/app.mjs', line: idx + 1, text: 'x'.repeat(220) })) });
  const messagesWithFailedEdit = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'assignment' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"public/ui_devices.js"}' } }] },
    { role: 'tool', tool_call_id: 'r1', content: bigRead },
    { role: 'assistant', content: null, tool_calls: [{ id: 'e1', type: 'function', function: { name: 'edit_file', arguments: '{"path":"public/ui_devices.js","target":"missing","replacement":"x"}' } }] },
    { role: 'tool', tool_call_id: 'e1', content: JSON.stringify({ ok: false, error: 'Target string not found.' }) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'g1', type: 'function', function: { name: 'grep_search', arguments: '{"pattern":"foo"}' } }] },
    { role: 'tool', tool_call_id: 'g1', content: bigSearch },
    { role: 'assistant', content: null, tool_calls: [{ id: 'g2', type: 'function', function: { name: 'grep_search', arguments: '{"pattern":"bar"}' } }] },
    { role: 'tool', tool_call_id: 'g2', content: bigSearch },
    { role: 'assistant', content: null, tool_calls: [{ id: 'g3', type: 'function', function: { name: 'grep_search', arguments: '{"pattern":"baz"}' } }] },
    { role: 'tool', tool_call_id: 'g3', content: bigSearch },
  ];
  const compactedFailed = compactCoderMessages(messagesWithFailedEdit, 2, 20_000);
  assert.match(compactedFailed[3].content, /const line = 1;/u, 'Failed edit_file must NOT erase prior read_file result');

  const messagesWithSucceededEdit = structuredClone(messagesWithFailedEdit);
  messagesWithSucceededEdit[5].content = JSON.stringify({ ok: true, path: 'public/ui_devices.js' });
  const compactedSucceeded = compactCoderMessages(messagesWithSucceededEdit, 2, 20_000);
  assert.match(compactedSucceeded[3].content, /omitted/u, 'Succeeded edit_file should still compact stale read_file result');
});
