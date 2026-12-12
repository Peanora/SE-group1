import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { dispatchCoderToolCall } from '../lib/agentic/coder/tool-handlers.mjs';
import { generatePmTaskPlan, MAX_TASK_WRITE_PATHS, normalizeTaskDag, validateTaskDagStructure } from '../lib/agentic/planning.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

const planningPolicy = 'vertical_slices';
const spec = { requirements: [{ id: 'REQ-001', title: 'Workflow', description: 'Serve the workflow states.' }] };
const entry = 'src/app.mjs';
const publicFiles = [
  { path: 'public/index.html', content: '<main>Workflow</main>' },
  { path: 'public/app.js', content: 'document.title = "Workflow";' },
  { path: 'public/styles.css', content: 'main { color: navy; }' },
];
const fixture = [
  { id: 'TASK-001', writePaths: [entry, 'tests/open.test.mjs'] },
  { id: 'TASK-002', writePaths: [entry, 'tests/review.test.mjs'], dependsOn: ['TASK-001'] },
  { id: 'TASK-003', writePaths: publicFiles.map(file => file.path), dependsOn: ['TASK-001'] },
  { id: 'TASK-004', writePaths: [entry, 'tests/close.test.mjs'], dependsOn: ['TASK-002', 'TASK-003'] },
].map(task => ({
  dependsOn: [], requirementIds: ['REQ-001'], acceptance: ['Serve the expected workflow state.'],
  sliceId: task.id.replace('TASK', 'SLICE'), ...task,
}));

const normalized = raw => normalizeTaskDag(raw, spec, { planningPolicy });
const plan = { planningPolicy, planRevision: 'fixture-plan', tasks: normalized(fixture) };
const validate = raw => validateTaskDagStructure({ rawTasks: raw, tasks: normalized(raw), spec, planningPolicy });

const application = (states, gate = 'open') => ({
  path: entry,
  content: 'export const gate = ' + JSON.stringify(gate) + ';\n'
    + 'export function createApp() { return { handle: ({ path }) => ({ status: 200, body: '
    + JSON.stringify(states) + '[path] ?? "unknown" }) }; }\n',
});

function unitTest(file, endpoint, expected, conditional = false) {
  const body = 'test(' + JSON.stringify(expected) + ', { skip: gate === "skip" }, () => '
    + 'assert.equal(createApp().handle({ path: ' + JSON.stringify(endpoint) + ' }).body, ' + JSON.stringify(expected) + '));\n';
  return {
    path: file,
    content: 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n'
      + 'import { createApp, gate } from "../src/app.mjs";\n'
      + (conditional ? 'if (gate !== "omit") { ' + body + '}\n' : body),
  };
}

const openTest = unitTest('tests/open.test.mjs', '/open', 'open', true);
const reviewTest = unitTest('tests/review.test.mjs', '/review', 'review');
const closeTest = unitTest('tests/close.test.mjs', '/close', 'closed');
const changes = {
  'TASK-001': [application({ '/open': 'open' }), openTest],
  'TASK-002': [application({ '/open': 'open', '/review': 'review' }), reviewTest],
  'TASK-003': publicFiles,
  'TASK-004': [application({ '/open': 'open', '/review': 'review', '/close': 'closed' }), closeTest],
};

function reply(purpose, actions) {
  return {
    content: '', receipt: { purpose, model: 'slice-fixture' },
    toolCalls: actions.map(([name, args], index) => ({
      id: purpose + '-' + index, name, arguments: args, argumentsText: JSON.stringify(args),
    })),
  };
}

function writeAndFinish(purpose, files) {
  return reply(purpose, [...files.map(file => ['write_file', file]), ['finish', {
    summary: 'Fixture outcome',
    checklistSelfCheck: buildValidCodingChecklist(files[0].path, files[0].content),
  }]]);
}

async function tempDir(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tf-slice-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

async function localRuntime({ workspace }) {
  const source = pathToFileURL(path.join(workspace, entry));
  const { createApp } = await import(source.href + '?' + Date.now());
  const app = await createApp();
  const server = createServer(async (request, response) => {
    const result = await app.handle({ path: request.url });
    response.writeHead(result.status);
    response.end(result.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, sourceUnchanged: true, terminationConfirmed: true };
    },
  };
}

async function runFixture(t, handler, options = {}) {
  const { rootDir = await tempDir(t), ...overrides } = options;
  const calls = [];
  const coding = await runAgenticCoder({
    requirements: 'Implement the workflow.', spec, taskPlan: plan, rootDir, maxTurns: 2,
    useSandbox: false, startRuntime: localRuntime,
    llm: { async chat(request) {
      const task = request.purpose.match(/TASK-\d+/u)?.[0];
      calls.push(task);
      return await handler?.(task, request, rootDir) ?? writeAndFinish(request.purpose, changes[task]);
    } },
    ...overrides,
  });
  return { coding, calls };
}

test('vertical DAG constrains benchmark slices, exclusive tests, ordering and startup; unmarked plans retain legacy semantics', async () => {
  assert.equal(MAX_TASK_WRITE_PATHS, 3);
  assert.equal(validate(fixture).ok, true);
  const unordered = fixture.map(task => task.id === 'TASK-002' ? { ...task, dependsOn: [] } : task);
  assert.match(validate(unordered).sliceErrors.join(' '), /without an ordering dependency/u);
  const duplicate = fixture.map(task => task.id === 'TASK-002' ? { ...task, writePaths: [entry, openTest.path] } : task);
  assert.match(validate(duplicate).sliceErrors.join(' '), /share test ownership/u);
  const untested = fixture.map(task => task.id === 'TASK-002' ? { ...task, writePaths: [entry] } : task);
  assert.match(validate(untested).sliceErrors.join(' '), /dedicated tests/u);
  const extra = { ...fixture[3], id: 'TASK-005', sliceId: 'SLICE-005', writePaths: ['public/extra.js'] };
  assert.match(validate([...fixture, extra]).sliceErrors.join(' '), /3–4 vertical slices/u);
  const legacy = normalizeTaskDag(unordered, spec);
  assert.equal(validateTaskDagStructure({ rawTasks: unordered, tasks: legacy, spec }).ok, true);
  assert.equal(Object.hasOwn(legacy[0], 'sliceId'), false);
  const generate = raw => generatePmTaskPlan({ requirements: 'Workflow', spec, planningPolicy,
    llm: { async chat() { return { content: JSON.stringify({ tasks: raw }) }; } },
  });
  const marked = await generate(fixture);
  assert.equal(marked.planningPolicy, planningPolicy);
  assert.equal(marked.tasks[0].ownedTestPath, openTest.path);
  const changed = await generate(fixture.map(task => ({ ...task, sliceId: task.sliceId + '-new' })));
  assert.notEqual(marked.planRevision, changed.planRevision);
});

test('four slices including a same-layer UI slice commit independently, preload refs, and reuse passing cumulative checks', async t => {
  const checkpoints = [];
  const { coding, calls } = await runFixture(t, (task, request) => {
    if (task === 'TASK-002') assert.match(request.messages[1].content, /OWNED FILE: src\/app\.mjs[^]*Source references:/u);
    if (task === 'TASK-001') {
      return reply(request.purpose, [
        ...changes[task].map(file => ['write_file', file]), ['run_self_check', {}],
        ['finish', { checklistSelfCheck: buildValidCodingChecklist(entry, changes[task][0].content) }],
      ]);
    }
    return null;
  }, { onSliceCheckpoint: state => checkpoints.push(state) });
  assert.equal(coding.status, 'completed', coding.error);
  assert.deepEqual(calls, fixture.map(task => task.id));
  const entries = Object.values(coding.taskLedger);
  assert.equal(new Set(entries.map(entry => entry.commitSha)).size, 4);
  assert.equal(coding.layerCommits.length, 4);
  assert.equal(checkpoints.length, 4);
  assert.equal(coding.selfChecks.length, 4);
  assert.deepEqual(entries.map(entry => Object.keys(entry.checkEvidence.testInventory).length), [1, 2, 2, 3]);
  assert.equal(entries[1].parentCommit, entries[0].commitSha);
  assert.notEqual(entries[0].fileHashes[entry], entries[1].fileHashes[entry]);
  assert.equal(entries[3].priorTestInventory[openTest.path].hash, entries[0].ownedTestHash);
});

test('a failing independent scenario stops the slice before commit and preserves prior checkpoints', async t => {
  const { freezeScenarios } = await import('../lib/agentic/acceptance/scenarios.mjs');
  const scenarios = freezeScenarios([{ id: 'TC-001', layer: 'api', reqIds: ['REQ-001'],
    checks: [{ path: '/close', status: 409 }] }]);
  const checkpoints = [];
  const { coding } = await runFixture(t, null, { scenarios, onSliceCheckpoint: state => checkpoints.push(state) });
  assert.equal(coding.status, 'failed');
  assert.match(coding.error, /Expected HTTP 409, received 200/u);
  assert.equal(coding.scenarioFailure.cases[0].hash, scenarios[0].hash);
  assert.equal(checkpoints.length, 3);
  assert.equal(coding.taskLedger['TASK-004'].status, 'failed');
  assert.deepEqual(coding.taskLedger['TASK-001'].checkEvidence.pendingScenarios, ['TC-001']);
});

for (const failureMode of ['break', 'skip', 'omit', 'delete']) {
  test('slice refuses earlier test regression: ' + failureMode, async t => {
    const { coding } = await runFixture(t, async (task, request, root) => {
      if (task !== 'TASK-002') return null;
      if (failureMode === 'delete') {
        const [dir] = (await readdir(root)).filter(name => name.startsWith('agentic-candidate-'));
        await rm(path.join(root, dir, openTest.path), { force: true });
      }
      const gate = failureMode === 'break' ? 'open' : failureMode;
      const app = application({ '/open': failureMode === 'break' ? 'broken' : 'open', '/review': 'review' }, gate);
      return writeAndFinish(request.purpose, [app, reviewTest]);
    });
    assert.equal(coding.status, 'failed');
    assert.equal(coding.taskLedger['TASK-001'].status, 'passed');
    assert.equal(coding.taskLedger['TASK-002'].status, 'failed');
    assert.equal(coding.recoveryState.lastCommittedSha, coding.taskLedger['TASK-001'].commitSha);
    assert.ok(coding.recoveryState.files.some(file => file.path === openTest.path));
    if (failureMode !== 'delete') {
      assert.ok(coding.selfChecks.some(check => !check.ok && check.tests.failures.some(failure => failure.file === openTest.path)));
    }
  });
}

test('sourceRef citations use current source, reject stale or out-of-scope references, and offer fresh references', async t => {
  const workspace = await tempDir(t);
  await installWebShell({ workspace });
  await applyProjectFiles({ workspace, files: changes['TASK-001'] });
  const version = buildValidCodingChecklist(entry, changes['TASK-001'][0].content);
  const ctx = {
    workspace, allowedWritePaths: [entry], activeSlice: {},
    checklistKnowledge: { version: version.checklistVersion, items: version.checks },
    executeIncrementalLayerCheck: async () => ({ ok: true }),
  };
  const stage = { layerTasks: [{ ...plan.tasks[0], writePaths: [entry] }] };
  const dispatch = async (name, args) => (await dispatchCoderToolCall(ctx, { name, arguments: args }, {}, stage)).output;
  const finish = sourceRef => dispatch('finish', { checklistSelfCheck: {
    ...version, checks: [{ ...version.checks[0], evidence: { sourceRef } }, ...version.checks.slice(1)],
  } });
  const read = await dispatch('read_file', { path: entry, startLine: 1, endLine: 1 });
  const pass = await finish(read.sourceRef);
  assert.equal(pass.ok, true);
  assert.equal(pass.checklist.checks[0].evidence.quote, 'export const gate = "open";');
  const withRedundantFields = await dispatch('finish', { checklistSelfCheck: {
    ...version,
    checks: [{ ...version.checks[0], evidence: { sourceRef: read.sourceRef, path: entry, startLine: 1, endLine: 1, quote: 'partial' } }, ...version.checks.slice(1)],
  } });
  assert.equal(withRedundantFields.ok, true);
  assert.equal(withRedundantFields.checklist.checks[0].evidence.quote, 'export const gate = "open";');
  const wrongPath = await dispatch('finish', { checklistSelfCheck: {
    ...version,
    checks: [{ ...version.checks[0], evidence: { sourceRef: read.sourceRef, path: 'src/other.mjs' } }, ...version.checks.slice(1)],
  } });
  assert.equal(wrongPath.checklist.reason, 'ambiguous_source_ref');
  const edit = await dispatch('patch_file', { path: entry, target: '"open";', replacement: '"next";' });
  assert.ok(edit.sourceRef);
  const stale = await finish(read.sourceRef);
  assert.equal(stale.checklist.reason, 'stale_source_ref');
  assert.equal((await finish(stale.freshSourceRef.sourceRef)).ok, true);
  const outside = await dispatch('read_file', { path: openTest.path });
  const rejected = await finish(outside.sourceRef);
  assert.equal(rejected.checklist.reason, 'out_of_scope_source_ref');
  assert.equal(rejected.freshSourceRef.path, entry);
  const write = await dispatch('edit_file', { path: openTest.path, target: 'open', replacement: 'changed' });
  assert.match(write.error, /outside allowedWritePaths/u);
});

test('a passing check at the slice turn limit cannot replace an accepted finish', async t => {
  const { coding } = await runFixture(t, (task, { purpose }) => reply(purpose, [
    ...changes[task].map(file => ['write_file', file]), ['run_self_check', {}],
  ]), { maxTurns: 1 });
  assert.equal(coding.selfChecks.at(-1)?.ok, true);
  assert.equal(coding.status, 'failed');
  assert.equal(coding.taskLedger['TASK-001'].status, 'failed');
  assert.deepEqual(coding.layerCommits, []);
});

test('real Git scope rejects an out-of-band untracked path and keeps the verified prefix', async t => {
  const rejected = [];
  const { coding } = await runFixture(t, async (task, request, root) => {
    if (task !== 'TASK-002') return null;
    const [dir] = (await readdir(root)).filter(name => name.startsWith('agentic-candidate-'));
    const lastTool = request.messages.findLast(message => message.role === 'tool');
    if (lastTool) rejected.push(JSON.parse(lastTool.content).layerCheck?.error);
    await writeFile(path.join(root, dir, 'stray.mjs'), 'export const stray = true;');
    return writeAndFinish(request.purpose, changes[task]);
  });
  assert.equal(coding.status, 'failed');
  assert.equal(coding.layerCommits.length, 1);
  assert.equal(coding.taskLedger['TASK-002'].status, 'failed');
  assert.ok(coding.toolCalls.filter(call => call.tool === 'finish').some(call => !call.ok));
  assert.match(rejected[0], /outside allowedWritePaths: stray\.mjs/u);
});

test('recovery discards commit-ahead work, reuses shared-file history, and retries only unfinished slices', async t => {
  const checkpoints = [];
  const interrupted = await runFixture(t, (task, { purpose }) => task === 'TASK-003'
    ? reply(purpose, [['run_self_check', {}]])
    : null, { onSliceCheckpoint: state => checkpoints.push(state) });
  assert.equal(interrupted.coding.status, 'failed');
  assert.equal(interrupted.coding.taskLedger['TASK-003'].status, 'failed');
  assert.equal(interrupted.coding.taskLedger['TASK-004'].status, 'invalidated');
  const oldCheckpoint = checkpoints.at(-1);
  const git = args => execFileSync('git', args, { cwd: interrupted.coding.workspace, encoding: 'utf8' }).trim();
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-m', 'ahead of ledger']);
  assert.notEqual(git(['rev-parse', 'HEAD']), oldCheckpoint.lastCommittedSha);
  const resumed = await runFixture(t, null, { taskRecoveryState: oldCheckpoint });
  assert.equal(resumed.coding.status, 'completed', resumed.coding.error);
  assert.deepEqual(resumed.calls, ['TASK-003', 'TASK-004']);
  for (const task of fixture.slice(0, 2)) {
    assert.deepEqual(resumed.coding.taskLedger[task.id], oldCheckpoint.taskLedger[task.id]);
  }
});

test('public-only UI slice can repair a missing static route in src/app.mjs seam, stays guarded by cumulative tests, and recovers cleanly', async t => {
  const checkpoints = [];
  const { coding } = await runFixture(t, (task, request) => {
    if (task === 'TASK-003') {
      assert.match(request.messages[1].content, /Controlled seam scope: src\/app\.mjs/u);
      const seamApp = application({ '/open': 'open', '/review': 'review', '/styles.css': 'main { color: navy; }' });
      return writeAndFinish(request.purpose, [...publicFiles, seamApp]);
    }
    if (task === 'TASK-004') return reply(request.purpose, [['run_self_check', {}]]);
    return null;
  }, { onSliceCheckpoint: state => checkpoints.push(state) });
  assert.equal(coding.status, 'failed');
  assert.equal(coding.taskLedger['TASK-003'].status, 'passed');
  assert.deepEqual(coding.taskLedger['TASK-003'].seamWritePaths, [entry]);
  assert.equal(coding.taskLedger['TASK-004'].status, 'failed');
  const resumed = await runFixture(t, null, { taskRecoveryState: checkpoints.at(-1) });
  assert.equal(resumed.coding.status, 'completed', resumed.coding.error);
  assert.deepEqual(resumed.calls, ['TASK-004']);
});

test('attempt 2 rework on a vertical_slices plan runs a single targeted rework pass instead of re-running all 4 slices', async t => {
  const initialFiles = [
    application({ '/open': 'open', '/review': 'review', '/close': 'closed' }),
    ...publicFiles,
    openTest, reviewTest, closeTest,
  ];
  const purposes = [];
  const coding = await runAgenticCoder({
    requirements: 'Implement the workflow.', spec, taskPlan: plan, rootDir: await tempDir(t),
    attempt: 2, maxTurns: 2, useSandbox: false, startRuntime: localRuntime,
    initialFiles,
    feedback: { routedBy: 'review', affectedFiles: ['public/app.js'], blockingIssues: [{ key: 'ui_bug', title: 'Fix title' }] },
    llm: { async chat(request) {
      purposes.push(request.purpose);
      const updated = { path: 'public/app.js', content: 'document.title = "Workflow Fixed";' };
      return writeAndFinish(request.purpose, [updated]);
    } },
  });
  assert.equal(coding.status, 'completed', coding.error);
  assert.equal(purposes.length, 1);
  assert.doesNotMatch(purposes[0], /coding_slice_/u);
});

function sliceAnswer(request, path = '/open', text = 'open') {
  const { cases } = JSON.parse(request.messages.at(-1).content);
  return { finishReason: 'stop', content: JSON.stringify({
    cases: cases.map(({ id }) => ({ id, checks: [{ path, as: 'guest', status: 200, text }] })),
  }) };
}

async function runGatedSlices(t, { breakOld = false, stopOnFirstFailure = false, rejectTool = false } = {}) {
  const { cleanupDeliveryContext, createDeliveryContext } = await import('../lib/agentic/nodes/context.mjs');
  const { codingNode } = await import('../lib/agentic/nodes/coding.mjs');
  const { createAttemptVerification } = await import('../lib/agentic/nodes/acceptance.mjs');
  const activity = [];
  const checks = [];
  const ctx = await createDeliveryContext({
    rootDir: await tempDir(t), requirements: 'Implement the workflow.', executable: null, useSandbox: false,
    startRuntime: localRuntime, runBrowser: false, stopOnFirstFailure,
    onProgress: ev => {
      if (ev.phase === 'slice_acceptance') {
        checks.push(ev);
        activity.push('gate:' + ev.taskId);
      }
    },
    llmForRole: role => ({ async chat(request) {
      const task = request.purpose.match(/TASK-\d+/u)?.[0];
      activity.push(role + ':' + task);
      if (role === 'coding') {
        if (rejectTool && task === 'TASK-002') return reply(request.purpose, [['write_file', publicFiles[0]]]);
        const files = structuredClone(changes[task]);
        if (breakOld && task === 'TASK-002') {
          // The developer's tests still pass. The independent check from slice 1 must fail.
          files[0] = application({ '/open': 'open', '/review': 'review', '/public-state': 'broken' });
        }
        return writeAndFinish(request.purpose, files);
      }
      assert.match(request.purpose, /^slice_api_TASK-/u);
      const endpoint = { 'TASK-001': ['/public-state', 'unknown'], 'TASK-002': ['/review', 'review'], 'TASK-004': ['/close', 'closed'] };
      return sliceAnswer(request, ...endpoint[task]);
    } }),
  });
  t.after(() => cleanupDeliveryContext(ctx));
  Object.assign(ctx, {
    runDesignReview: false, taskPlan: plan, specResult: { spec }, attemptNumber: 1, attemptId: 'attempt-1',
    attemptVerification: createAttemptVerification(null),
    testCases: [{ id: 'TC-001', layer: 'api', reqIds: ['REQ-001'], title: 'Observe closed state' }],
  });
  await codingNode.run(ctx);
  return { ctx, activity, checks };
}

test('incremental gates generate only new cases, checkpoint them before the next slice and replay without a final model call', async t => {
  const { ctx, activity, checks } = await runGatedSlices(t);
  assert.equal(ctx.lastCoding.status, 'completed', ctx.lastCoding.error);
  assert.deepEqual(checks.map(e => [e.added.length, e.regressed.length, e.ok]), [
    [1, 0, true], [1, 1, true], [0, 2, true], [1, 2, true],
  ]);
  assert.deepEqual(activity, fixture.flatMap(({ id }) => [
    'coding:' + id, ...(id === 'TASK-003' ? [] : ['verification:' + id]), 'gate:' + id,
  ]));
  const { verifySliceHistory } = await import('../lib/agentic/acceptance/incremental.mjs');
  const ledger = fixture.map(task => ctx.lastCoding.taskLedger[task.id]);
  const stale = structuredClone(ctx.sliceTests);
  stale[0].api[0].checks[0].text = 'broken';
  assert.throws(() => verifySliceHistory(ctx, stale, ledger), /mismatch/u);
  assert.throws(() => verifySliceHistory(ctx, [], ledger), /Missing/u);
  const { apiTestNode } = await import('../lib/agentic/nodes/api-test.mjs');
  const before = [...activity];
  await apiTestNode.run(ctx);
  const { http } = ctx.attemptVerification.httpExecution;
  assert.equal(http.passed, 3, JSON.stringify(http.failures));
  assert.equal(http.scriptHash, ctx.attemptVerification.scripts.httpHash);
  assert.equal(http.candidateCommit, ctx.lastCoding.candidateCommit);
  assert.deepEqual(activity, before);
});

test('incremental gates block the offending slice even when its developer tests and its new independent case pass', async t => {
  const { ctx, activity, checks } = await runGatedSlices(t, { breakOld: true });
  assert.equal(ctx.lastCoding.status, 'failed');
  assert.match(ctx.lastCoding.error, /TASK-002.*TC-002.*Response text differs/u);
  assert.deepEqual(checks.map(e => e.ok), [true, false]);
  assert.equal(ctx.codingRecoveryState.sliceTests.length, 1);
  assert.deepEqual(ctx.codingRecoveryState.layerCommits.map(l => l.taskId), ['TASK-001']);
  assert.equal(activity.at(-1), 'gate:TASK-002');
  assert.equal(ctx.attempts.some(a => a.status === 'coding_partial_recovery'), false);
});

test('incremental strict run stops at a rejected tool without another turn, retry or downstream model', async t => {
  const { ctx, activity } = await runGatedSlices(t, { stopOnFirstFailure: true, rejectTool: true });
  assert.match(ctx.lastCoding.error, /write_file failed.*scope/iu);
  assert.equal(activity.filter(a => a === 'coding:TASK-002').length, 1);
  assert.equal(activity.at(-1), 'coding:TASK-002');
  assert.equal(ctx.attempts.filter(a => a.status === 'coding_partial_recovery').length, 0);
});

test('partial coding slice recovery preserves outer attemptNumber budget for acceptance', async t => {
  const { runAgenticDelivery } = await import('../lib/agentic/delivery.mjs');
  const { createDefaultWorkflowGraphDraft } = await import('../lib/core/contracts.mjs');
  const { normalizeSpec } = await import('../lib/agentic/planning.mjs');
  const rootDir = await tempDir(t);
  const specObj = normalizeSpec({
    title: 'Workflow',
    requirements: [{ id: 'REQ-001', title: 'Open', description: 'Serve /open and UI.' }],
  }, 'Serve /open and UI.');
  const workflowGraph = createDefaultWorkflowGraphDraft({ projectId: 'slice-budget', executionMode: 'greenfield' });
  for (const node of workflowGraph.nodes) {
    node.enabled = !['meeting', 'design_review', 'e2e_test', 'review'].includes(node.id);
  }
  const httpTest = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { requestJson } from "./harness.mjs";',
    'test("[REQ-001] open endpoint", async () => {',
    '  const res = await requestJson("/open");',
    '  assert.equal(res.status, 200);',
    '  assert.equal(res.text, "open");',
    '});',
  ].join('\n');
  let codingStarts = 0;
  const result = await runAgenticDelivery({
    requirements: 'Serve /open and UI.',
    rootDir,
    useSandbox: false,
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
    startRuntime: localRuntime,
    workflowGraph,
    limits: { maxCodeAttempts: 1, maxTurns: 3, maxTotalCalls: 60, timeoutMs: 30_000 },
    onProgress: event => {
      if (event.phase === 'coding' && event.maxAttempts) codingStarts += 1;
    },
    resumeFrom: {
      mode: 'resume_greenfield_gate',
      greenfieldSnapshot: {
        specResult: specObj,
        taskPlan: plan,
        designReview: { verdict: 'pass', testPlan: { testCases: [], testMatrix: [], exitCriteria: [] } },
      },
    },
    llmForRole: () => ({
      async chat(request) {
        const task = request.purpose?.match(/TASK-\d+/u)?.[0];
        if (request.purpose?.startsWith('slice_api_')) return sliceAnswer(request);
        if (task) {
          if (task === 'TASK-003' && codingStarts <= 2) {
            return reply(request.purpose, [['run_self_check', {}]]);
          }
          return writeAndFinish(request.purpose, changes[task]);
        }
        return { finishReason: 'stop', content: JSON.stringify({ coverageSummary: 'REQ-001', httpTestCode: httpTest, browserTestCode: '' }) };
      },
    }),
  });
  assert.equal(result.status, 'completed', result.error);
  const recoveries = result.attempts.filter(item => item.status === 'coding_partial_recovery');
  assert.equal(recoveries.length, 2);
  assert.deepEqual(recoveries.map(item => item.attemptId), ['attempt-1-recovery-1', 'attempt-1-recovery-2']);
  assert.equal(result.attempts.at(-1).attemptId, 'attempt-1');
  assert.equal(result.attempts.at(-1).status, 'passed');
});
