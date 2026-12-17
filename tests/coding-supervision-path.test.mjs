import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { executeIncrementalLayerCheck } from '../lib/agentic/coder/stage-loop.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tf-supervise-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startRuntime() {
  const server = createServer((req, res) => res.end('Ready'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
    },
  };
}

const write = (path, content) => ({ name: 'write_file', arguments: { path, content } });
const check = { name: 'run_self_check', arguments: {} };
const finish = { name: 'finish', arguments: { summary: 'verified' } };
const testFile = 'tests/rules.test.mjs';
const testContent = "import test from 'node:test'; test('approval rejects', () => {});";
const rules = 'src/rules.mjs';
const app = 'export async function createApp() { return { async handle() { return { status: 200, body: "Ready" }; } }; }';
const pass = { ok: true, passed: 1, failed: 0, skipped: false };
const fail = { ok: false, passed: 0, failed: 1, failures: [{ name: 'approval rejects', message: 'wrong status' }] };

async function runTurns(t, turns, runTests) {
  const tasks = [
    { id: 'TASK-001', title: '规则', writePaths: [rules, testFile], ownedTestPath: testFile },
    { id: 'TASK-002', title: '接口', writePaths: ['src/app.mjs'] },
  ];
  const seen = [];
  const llm = { async chat({ messages }) {
    const index = seen.length;
    seen.push(structuredClone(messages));
    assert.ok(turns[index], 'unexpected additional coding call');
    return {
      content: '', toolCalls: turns[index].map((call, i) => ({ ...call, id: 'call-' + index + '-' + i })),
      receipt: { model: 'fixture' },
    };
  } };
  const events = [];
  const result = await runAgenticCoder({
    llm, rootDir: await root(t), requirements: '审批', taskPlan: { tasks }, useSandbox: false, startRuntime, runTests,
    layeredPlan: { layers: tasks.map((task, layer) => ({ layer, taskIds: [task.id] })) },
    maxTurns: turns.length, maxTurnsPerTask: turns.length, maxParallelDevs: 1,
    tracer: { recordPrompt() {}, registerArtifact() {}, log(...args) { events.push(args); } },
  });
  return { result, events, seen };
}

test('the actual coding loop gives one read-only diagnostic before another ineffective edit, using no extra call', async t => {
  const { result, events, seen } = await runTurns(t, [
    [write(rules, 'export const status = 200;'), write(testFile, testContent), check],
    [write(rules, 'export const status = 201;'), check],
    [write(rules, 'export const status = 409;'), finish],
    [write('src/app.mjs', app), finish],
  ], async ({ files }) => files.find(f => f.path === rules)?.content.includes('409') ? pass : fail);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(seen.length, 4);
  const hints = seen[2].filter(m => m.role === 'user' && m.content.includes('recurring_ineffective_edits'));
  assert.equal(hints.length, 1);
  assert.match(hints[0].content, /approval rejects/);
  assert.equal(events.filter(e => e[2] === 'coding_supervision').length, 1);
});

test('repeated out-of-scope writes stop the stage before unrelated files are changed', async t => {
  const { result, events } = await runTurns(t, [
    [write('src/outside.mjs', 'export const first = 1;')],
    [write('src/outside.mjs', 'export const second = 2;')],
    [write('src/outside.mjs', 'export const third = 3;')],
  ], async () => pass);
  assert.equal(result.status, 'failed');
  assert.equal(result.layerCommits.length, 0);
  assert.ok(events.some(e => e[2] === 'coding_supervision' && JSON.stringify(e).includes('repeated_scope_violation')));
});

test('edits to completed tasks cannot silently skip their previously verified owner regression', async t => {
  const workspace = await root(t);
  await installWebShell({ workspace });
  const base = new Map([[rules, 'export const n = 1;'], [testFile, testContent]]);
  await applyProjectFiles({ workspace, files: [{ path: rules, content: 'export const n = 2;' }, { path: testFile, content: testContent }] });
  const tasksById = new Map([
    ['A', { id: 'A', title: '规则', writePaths: [rules], ownedTestPath: testFile }],
    ['B', { id: 'B', title: '未开始', writePaths: [rules], ownedTestPath: 'tests/later.test.mjs' }],
  ]);
  const ctx = {
    workspace, tasksById, combinedSignal: new AbortController().signal,
    verifiedTests: new Map([[testFile, testContent]]), taskStatuses: { A: { status: 'passed' }, B: { status: 'pending' } },
    runTests: async () => ({ ok: false, skipped: true, passed: 0, failed: 0 }),
  };
  const stage = { before: base, taskId: 'C' };
  const skipped = await executeIncrementalLayerCheck(ctx, stage);
  assert.equal(skipped.ok, false);
  assert.deepEqual(skipped.impact.requiredRegressionTests, [testFile]);
  assert.deepEqual(skipped.impact.impactedOwners.map(o => o.ownerTaskId), ['A']);
  assert.match(skipped.error, /rules\.test\.mjs/);
  ctx.runTests = async ({ files }) => {
    assert.ok(files.some(f => f.path === testFile));
    return pass;
  };
  const verified = await executeIncrementalLayerCheck(ctx, stage);
  assert.equal(verified.ok, true);
  assert.equal(verified.impact.crossTaskModified, true);
});
