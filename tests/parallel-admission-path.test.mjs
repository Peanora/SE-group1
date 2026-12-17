import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { normalizeTaskDag } from '../lib/agentic/planning.mjs';
import { buildFrozenCrossModuleContract } from '../lib/agentic/design-review.mjs';
import { selectDisjointParallelBatch } from '../lib/agentic/coder/parallel-plan.mjs';
import { runPostMergeContractCheck } from '../lib/agentic/coder/contract-check.mjs';
import { runGreenfieldParallelBatch } from '../lib/agentic/coder/parallel-layer.mjs';

const spec = {
  requirements: [{ id: 'REQ-001', title: '会员充值与预约扣次', description: '排课、预约都要维护剩余名额和余额' }],
  apiRoutes: ['GET /healthz', 'POST /login', 'GET /schedule', 'POST /bookings'],
  publicRoutes: ['GET /schedule'], protectedRoutes: ['POST /bookings'],
};
const task = (id, title, file, sharedEntities) => ({
  id: 'TASK-00' + id, title, description: title, taskRole: 'module',
  requirementIds: ['REQ-001'], writePaths: [file], sharedEntities,
});
const modules = [
  task(2, '排课并充值', 'src/schedules.mjs', ['seats_remaining', 'member_balance']),
  task(3, '会员预约与退款', 'src/booking.mjs', ['seats_remaining', 'member_balance']),
  task(4, '只读预约看板', 'src/dashboard.mjs', []),
];
const select = (tasks, crossModuleContract) => selectDisjointParallelBatch(tasks, { maxParallelDevs: 3, crossModuleContract });

test('normalization and inferred contracts do not silently authorize shared writes', () => {
  const tasks = normalizeTaskDag(modules, spec);
  assert.deepEqual(tasks[1].sharedEntities, modules[1].sharedEntities);
  const contract = buildFrozenCrossModuleContract({ spec });
  assert.ok(contract.sharedEntities.length >= 2);
  assert.ok(contract.sharedEntities.every(entry => !entry.frozen));
  assert.deepEqual(contract.protectedRoutes, ['POST /bookings']);
  assert.deepEqual(contract.publicRoutes, ['GET /schedule']);
  assert.deepEqual(select(tasks, contract).parallelTasks.map(t => t.id), ['TASK-002', 'TASK-004']);
  const changed = { ...contract, sharedEntities: contract.sharedEntities.map(e => ({ ...e, frozen: true })) };
  assert.equal(select(tasks, changed).parallelTasks.length, 0);
});

test('missing PM entity labels still serialize identifiable shared writes while a read-only task remains eligible', () => {
  const tasks = normalizeTaskDag(modules.map(({ sharedEntities, ...item }) => item), spec);
  const batch = select(tasks, buildFrozenCrossModuleContract({ spec }));
  assert.deepEqual(batch.parallelTasks.map(t => t.id), ['TASK-002', 'TASK-004']);
  assert.ok(batch.skippedReasons.some(r => r.entities?.includes('member_balance')));
});

test('the selected stack policy preserves non-web source and owned test paths', () => {
  const stackProfile = resolveProjectProfile({ archetypeId: 'api-service', stackId: 'python-fastapi-api' });
  const input = { ...task(1, '处理 API', 'src/main.py'), ownedTestPath: 'tests/test_app.py', writePaths: ['requirements.txt', 'src/main.py', 'tests/test_app.py'] };
  const [result] = normalizeTaskDag([input], spec, { stackProfile });
  assert.deepEqual(result.writePaths, input.writePaths);
  assert.equal(result.ownedTestPath, input.ownedTestPath);
});

const splitFiles = [
  { path: 'src/app.mjs', content: 'function route(body) { const result = loginUser(db, body.username, body.password);\nreturn errorResponse(result.status || 400, result.error); }' },
  { path: 'tests/db_auth.test.mjs', content: "const failRes = loginUser(db,'student','wrong-pass');\nassert.equal(failRes.ok, false);\nassert.equal(failRes.status, 401);" },
  { path: 'tests/app.test.mjs', content: "const badLoginRes = await request('POST', '/api/auth/login', {username:'student',password:'wrong-pass'});\nassert.equal(badLoginRes.status, 400);" },
];

test('wrong credential status conflicts survive intervening assertions and wrapper fallbacks', () => {
  const report = runPostMergeContractCheck({ files: splitFiles });
  assert.equal(report.contractConflicts.length, 1);
  const [issue] = report.contractConflicts;
  assert.deepEqual(issue.statuses, [400, 401]);
  assert.deepEqual(issue.passthroughFiles, ['src/app.mjs']);
  assert.deepEqual(issue.assertions.map(item => item.line), [3, 2]);
  assert.doesNotMatch(JSON.stringify(issue), /student|wrong-pass/);
});

test('password format checks, missing fields, separate local variables and independent status translation are not login conflicts', () => {
  const login = { path: 'tests/db.test.mjs', content: "assert.equal(login('wrong').status, 401)" };
  const reset = { path: 'tests/password.test.mjs', content: "assert.equal(resetPassword('invalid-format').status, 400)" };
  const separate = { path: reset.path, content: "function a(){const res=loginUser('a','wrong');} function b(){const res=resetPassword('invalid');assert.equal(res.status,400)}" };
  const missing = { path: reset.path, content: "assert.equal(handleLogin({password:''}).status,400)" };
  const mapped = { ...splitFiles[0], content: 'function route(){const result=loginUser();return errorResponse(400, result.error)}' };
  for (const files of [[login, reset], [splitFiles[0], login, separate], [splitFiles[0], login, missing], [mapped, ...splitFiles.slice(1)]]) {
    assert.deepEqual(runPostMergeContractCheck({ files }).contractConflicts, []);
  }
});

function replies(tasks, valid) {
  const seen = new Set();
  return { async chat({ messages }) {
    const id = /"id":"(TASK-\d+)"/u.exec(String(messages[1].content))?.[1];
    const target = tasks.find(t => t.id === id);
    const name = valid ? 'seats' : 'quota';
    const content = id === tasks[0].id ? 'export const seats=1;\n'
      : 'import { ' + name + ' } from "./schedules.mjs";\nexport const available=()=>' + name + ';\n';
    const calls = [{ name: 'finish', arguments: { summary: 'ok' } }];
    if (!seen.has(id)) calls.unshift({ name: 'write_file', arguments: { path: target.writePaths[0], content } });
    seen.add(id);
    const toolCalls = calls.map((c, i) => ({ ...c, id: id + i, argumentsText: JSON.stringify(c.arguments) }));
    return { content: '', toolCalls, receipt: { model: 'stub', inputTokens: 1, outputTokens: 1 } };
  } };
}

async function setupBatch(t, valid) {
  const workspace = await mkdtemp(join(tmpdir(), 'tf-early-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await installWebShell({ workspace });
  const base = 'export const quota=1,seats=1;\n';
  await applyProjectFiles({ workspace, files: [
    { path: 'src/schedules.mjs', content: base },
    { path: 'src/app.mjs', content: 'export function createApp(){return {handle(){},close(){}}}\n' },
  ] });
  const tasks = [modules[0], modules[2]];
  const signal = new AbortController().signal;
  const ctx = {
    workspace, filePolicy: null, rawLlm: replies(tasks, valid), requirements: '独立模块', spec: null,
    taskPlan: { tasks }, testPlan: null, stackProfile: null, executable: null, useSandbox: false,
    startRuntime: async () => ({ request: async () => ({ status: 200 }), stop: async () => {} }),
    runTests: async () => ({ ok: true, passed: 1, failed: 0, failures: [] }),
    maxTurns: 20, maxTurnsPerTask: 6, turns: 0, attempt: 1, tracer: { log() {}, recordPrompt() {}, registerArtifact() {} },
    signal, combinedSignal: signal, onProgress() {}, receipts: [], toolLog: [], selfCheckHistory: [],
    tasksById: new Map(), taskStatuses: {}, layerCommits: [], gitInitialized: false,
    lastCommittedSha: null, lastShellHash: null, emitTaskStatuses() {},
  };
  return { ctx, base, tasks };
}

test('the default parallel batch rejects an incompatible merged export before any increment and keeps the draft', async t => {
  const { ctx, base, tasks } = await setupBatch(t, false);
  const result = await runGreenfieldParallelBatch(ctx, { layer: 1, tasks, totalTasks: 4 });
  assert.equal(result.preCommitRejected, true);
  assert.equal(ctx.layerCommits.length, 0);
  assert.ok(result.contractCheck.issues.some(i => i.code === 'missing_named_export'));
  assert.deepEqual(result.failedDraft.affectedTaskIds, tasks.map(task => task.id));
  assert.equal(await readFile(join(ctx.workspace, 'src/schedules.mjs'), 'utf8'), base);
  assert.ok(tasks.every(task => ctx.taskStatuses[task.id].status !== 'running'));
});

test('a valid parallel module batch advances exactly one increment after successful checks', async t => {
  const { ctx, tasks } = await setupBatch(t, true);
  const result = await runGreenfieldParallelBatch(ctx, { layer: 1, tasks, totalTasks: 4 });
  assert.equal(result.preCommitRejected, false);
  assert.equal(ctx.layerCommits.length, 1);
  assert.deepEqual(result.appliedTaskIds, tasks.map(t => t.id));
  assert.ok(result.contractCheck?.ok);
});

test('a merged-only business failure is checked in a fresh workspace and snapshotted separately from commits', async t => {
  const { ctx, tasks } = await setupBatch(t, true);
  const checks = [];
  const rejected = [];
  await applyProjectFiles({ workspace: ctx.workspace, files: [
    { path: 'tests/booking.test.mjs', content: "import test from 'node:test'; test('single debit',()=>{});\n" },
  ] });
  ctx.onRejectedBatch = async catalog => rejected.push(structuredClone(catalog));
  ctx.onIncrement = async () => assert.fail('rejected changes cannot advance the committed baseline');
  ctx.runTests = async ({ workspace, files }) => {
    const merged = files.some(f => f.path === 'src/dashboard.mjs') && files.some(f => f.path === 'tests/booking.test.mjs');
    checks.push({ workspace, merged });
    return merged ? { ok: false, passed: 0, failed: 1, failures: [{ name: 'single debit', message: 'incorrect balance' }] }
      : { ok: true, passed: 1, failed: 0, failures: [] };
  };
  const result = await runGreenfieldParallelBatch(ctx, { layer: 1, tasks, totalTasks: 4 });
  assert.ok(checks.some(check => check.merged && check.workspace !== ctx.workspace));
  assert.equal(result.preCommitRejected, true);
  assert.equal(result.contractCheck.mergedTests.failed, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].commits.length, 0);
  const [draft] = rejected[0].rejectedBatches;
  assert.equal(draft.sourceHash.length, 64);
  assert.deepEqual(draft.affectedTaskIds, tasks.map(item => item.id));
  for (const file of draft.tree) assert.ok(Object.hasOwn(rejected[0].contents, file.sha256));
});

test('uncommitted parent edits during verification survive, even with the same commit id', async t => {
  const { ctx, tasks } = await setupBatch(t, true);
  const external = { path: 'src/schedules.mjs', content: 'export const seats=9;\n' };
  const result = await runGreenfieldParallelBatch(ctx, {
    layer: 1, tasks, totalTasks: 4,
    async onBeforeCommitVerify() {
      await applyProjectFiles({ workspace: ctx.workspace, files: [external] });
      return { ok: true };
    },
  });
  assert.equal(await readFile(join(ctx.workspace, external.path), 'utf8'), external.content);
  assert.equal(result.preCommitRejected, true);
  assert.equal(result.reasonCode, 'baseline_drifted');
  assert.equal(ctx.layerCommits.length, 0);
  assert.equal(result.failedDraft.files.find(f => f.path === external.path).content, 'export const seats=1;\n');
});

test('an exception in a verifier keeps the draft, preserves its origin and does not expose exception data', async t => {
  const { ctx, base, tasks } = await setupBatch(t, true);
  const rejected = [];
  ctx.onRejectedBatch = async catalog => rejected.push(structuredClone(catalog));
  const result = await runGreenfieldParallelBatch(ctx, {
    layer: 1, tasks, totalTasks: 4,
    async onBeforeCommitVerify() { throw new Error('fixture-private-error'); },
  });
  assert.equal(result.preCommitRejected, true);
  assert.equal(result.reasonCode, 'verification_error');
  assert.equal(rejected[0].commits.length, 0);
  assert.equal(rejected[0].rejectedBatches[0].reasonCode, 'verification_error');
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(rejected), /fixture-private-error/u);
  assert.equal(await readFile(join(ctx.workspace, 'src/schedules.mjs'), 'utf8'), base);
});

test('skipped regression execution cannot advance a merged layer containing runnable tests', async t => {
  const { ctx, tasks } = await setupBatch(t, true);
  const events = [];
  ctx.tracer.log = (_stage, _level, name) => events.push(name);
  await applyProjectFiles({ workspace: ctx.workspace, files: [
    { path: 'tests/known.test.mjs', content: "import test from 'node:test'; test('known',()=>{});\n" },
  ] });
  ctx.runTests = async () => ({ ok: false, skipped: true, passed: 0, failed: 0 });
  const result = await runGreenfieldParallelBatch(ctx, { layer: 1, tasks, totalTasks: 4 });
  assert.equal(result.preCommitRejected, true);
  assert.equal(result.contractCheck.mergedTests.skipped, true);
  assert.equal(result.reasonCode, 'merged_regression_unavailable');
  assert.ok(events.includes('parallel_batch_held'));
  assert.ok(!events.includes('parallel_worker_fallback'));
  assert.equal(ctx.layerCommits.length, 0);
});

test('a future app entry defers dependent tests without claiming a pass or blocking the preceding layer', async t => {
  const { ctx, tasks } = await setupBatch(t, true);
  await unlink(join(ctx.workspace, 'src/app.mjs'));
  ctx.taskPlan = { tasks: [...tasks, { id: 'TASK-004', writePaths: ['src/app.mjs'] }] };
  await applyProjectFiles({ workspace: ctx.workspace, files: [
    { path: 'tests/app.test.mjs', content: "import { createApp } from '../src/app.mjs';\n" },
  ] });
  const result = await runGreenfieldParallelBatch(ctx, {
    layer: 1, tasks, totalTasks: 4,
    onPostMergeCheck: (_, files) => runPostMergeContractCheck({ files, futureWritePaths: ['src/app.mjs'] }),
  });
  assert.equal(result.preCommitRejected, false);
  assert.equal(result.contractCheck?.mergedTests?.reason, 'awaiting_app_entry');
  assert.equal(result.contractCheck?.mergedTests?.passed, 0);
  assert.equal(ctx.layerCommits.length, 1);
});

test('a baseline changed during verification cannot be overwritten by its older parallel draft', async t => {
  const { ctx, tasks } = await setupBatch(t, true);
  ctx.lastCommittedSha = 'a'.repeat(40);
  const result = await runGreenfieldParallelBatch(ctx, {
    layer: 1, tasks, totalTasks: 4,
    async onBeforeCommitVerify() {
      ctx.lastCommittedSha = 'b'.repeat(40);
      return { ok: true };
    },
  });
  assert.equal(result.preCommitRejected, true);
  assert.equal(ctx.layerCommits.length, 0);
  assert.equal(ctx.lastCommittedSha, 'b'.repeat(40));
});
