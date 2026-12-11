import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runAgenticCoder } from '../lib/agentic/coder.mjs';
import { cleanupWorkspace, computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { sealAgenticDeliveryArchive, verifyAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { codingNode } from '../lib/agentic/nodes/coding.mjs';
import { cleanupDeliveryContext, createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { planningNode } from '../lib/agentic/nodes/planning.mjs';
import { releaseNode } from '../lib/agentic/nodes/release.mjs';
import { buildPlanReview, normalizeSpec, normalizeTaskDag, validateTaskDagStructure } from '../lib/agentic/planning.mjs';
import { computeEstimateDeviation } from '../lib/agentic/schedule.mjs';
import { runWorkflowSchedule } from '../lib/agentic/workflow/scheduler.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

const { spec } = normalizeSpec({ title: 'Delivery fixture', features: ['Homepage', 'List notes', 'Reject empty notes'] });
const requirements = 'Build a homepage and a notes API.';
const rawTasks = [
  { id: 'TASK-001', title: 'Homepage', dependsOn: ['TASK-002', 'TASK-999'], requirementIds: ['REQ-001'], writePaths: ['src/home.mjs'], acceptance: ['GET / returns the homepage with HTTP 200'] },
  { id: 'TASK-002', title: 'Notes API', dependsOn: ['TASK-001'], requirementIds: ['REQ-002'], writePaths: ['src/app.mjs', 'src/db.mjs', 'src/notes.mjs', 'src/errors.mjs'] },
];
const validTasks = [
  { ...rawTasks[0], dependsOn: [] },
  { ...rawTasks[1], requirementIds: ['REQ-002', 'REQ-003'], writePaths: ['src/app.mjs'], acceptance: ['List notes returns HTTP 200 and an empty note returns HTTP 400'] },
];

async function testRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'w0-honesty-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

async function deliveryContext(t, options = {}) {
  const ctx = await createDeliveryContext({
    rootDir: await testRoot(t), requirements, executable: null, useSandbox: false,
    runBrowser: false, coldStartCheck: false, ...options,
  });
  ctx.specResult = { spec, specHash: 'fixture-spec' };
  t.after(() => cleanupDeliveryContext(ctx));
  return ctx;
}

test('planning review preserves original cycles, missing requirements, and oversized tasks', () => {
  const tasks = normalizeTaskDag(rawTasks, spec);
  assert.deepEqual(tasks.map(task => task.requirementIds), [['REQ-001'], ['REQ-002']]);
  assert.equal(buildPlanReview(spec, tasks).hasCycles, false);
  assert.equal(buildPlanReview(spec, rawTasks).hasCycles, true);
  const structure = validateTaskDagStructure({ rawTasks, tasks, spec });
  const review = buildPlanReview(spec, tasks, structure);
  assert.equal(review.passed, false);
  assert.equal(review.hasCycles, true);
  assert.deepEqual(review.uncoveredRequirements, ['REQ-003']);
  assert.deepEqual(review.oversizedTaskIds, ['TASK-002']);
  assert.deepEqual(review.violations, ['cyclic_dependencies', 'uncovered_requirements', 'oversized_tasks']);
  assert.equal(review.coveredRequirementCount, 2);
  for (const detail of ['依赖存在环', 'REQ-003', 'TASK-002']) assert.ok(review.summary.includes(detail));
});

function planningLlm(calls, plans) {
  return () => ({
    async chat({ purpose, messages }) {
      const plan = plans[calls.length];
      calls.push({ purpose, messages });
      assert.ok(plan, `Unexpected model call ${purpose}`);
      return { content: JSON.stringify(plan), receipt: { model: 'planning-fixture', purpose } };
    },
  });
}

test('planning revises an invalid model plan once and halts the workflow if it remains invalid', async t => {
  const calls = [];
  const ctx = await deliveryContext(t, { llmForRole: planningLlm(calls, [{ tasks: rawTasks }, { tasks: rawTasks }]) });
  await runWorkflowSchedule({
    layers: [['planning'], ['coding']],
    handlersById: { planning: planningNode, coding: { run: () => assert.fail('Coding ran after planning failure') } },
    ctx,
  });

  assert.deepEqual(calls.map(call => call.purpose), ['pm_task_plan', 'pm_task_plan_revise']);
  const revision = calls[1].messages.map(message => message.content).join('\n');
  assert.match(revision, /\[cyclic_dependencies\].*TASK-001, TASK-002/u);
  assert.match(revision, /\[uncovered_requirements\].*REQ-003/u);
  assert.match(revision, /\[oversized_tasks\].*TASK-002/u);
  const result = ctx.terminalResult;
  assert.equal(result.status, 'failed');
  assert.equal(result.phase, 'planning');
  assert.equal(result.delivery, null);
  assert.equal(result.planReview.hasCycles, true);
  assert.deepEqual(result.planReview.uncoveredRequirements, ['REQ-003']);
  assert.equal(result.taskPlan.delphi.mode, 'unavailable');
  const trace = result.nodeTraces.planning;
  assert.equal(trace.status, 'failed');
  assert.match(trace.summary, /依赖存在环.*REQ-003/u);
  assert.doesNotMatch(trace.summary, /构成无环 DAG|覆盖全部/u);
  assert.equal(trace.handoffToNext, null);
});

test('planning accepts a corrected DAG and keeps embedded Delphi estimates within the plan call', async t => {
  const calls = [];
  const seats = [1, 8, 15].map((value, idx) => ({
    seat: `estimator-${idx + 1}`,
    estimates: [{ taskId: 'TASK-001', metrics: { modelCalls: { optimistic: value, mostLikely: value, pessimistic: value } } }],
  }));
  const plans = [{ tasks: rawTasks }, { tasks: validTasks, delphi: { seats } }];
  const ctx = await deliveryContext(t, { llmForRole: planningLlm(calls, plans) });
  await planningNode.run(ctx);

  assert.deepEqual(calls.map(call => call.purpose), ['pm_task_plan', 'pm_task_plan_revise']);
  assert.equal(ctx.planReview.passed, true);
  assert.equal(ctx.terminalResult, null);
  assert.equal(ctx.taskPlan.delphi.mode, 'single_call_decomposed');
  assert.equal(ctx.taskPlan.delphi.summary.llmCalls, 0);
  assert.deepEqual(ctx.taskPlan.delphi.summary.skippedSecondRoundTaskIds, ['TASK-001']);
});

test('fast planning labels the deterministic fallback in the task artifact and trace', async t => {
  const ctx = await deliveryContext(t, { workflowTemplate: 'fast' });
  await planningNode.run(ctx);
  assert.equal(ctx.planReview.passed, true);
  assert.equal(ctx.taskPlan.degradedFallback, true);
  assert.match(ctx.tasksMarkdown, /\[!WARNING\]\n> .*确定性降级兜底模板/u);
  assert.match(ctx.tracer.snapshot().planning.summary, /\(降级兜底模板\)/u);
});

const app = {
  path: 'src/app.mjs',
  content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n',
};
const httpTestCode = `
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson } from './harness.mjs';
test('[REQ-001] serves the homepage', async () => {
  const response = await requestJson('/');
  assert.equal(response.status, 200);
});
`;
const digest = content => createHash('sha256').update(content).digest('hex');

async function localRuntime({ workspace }) {
  const { createApp } = await import(pathToFileURL(path.join(workspace, app.path)).href);
  const candidate = createApp();
  const server = createServer(async (req, res) => {
    const reply = await candidate.handle({ path: req.url });
    res.writeHead(reply.status).end(reply.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true };
    },
  };
}

function acceptedArchiveInputs() {
  const files = [app];
  const candidateCommit = 'a'.repeat(40);
  const sourceHash = computeSourceHash(files);
  const http = { passed: 1, failed: 0, cases: [{ name: '[REQ-001] serves the homepage', status: 'passed' }] };
  const acceptance = {
    status: 'passed', routing: 'accepted', candidateCommit, sourceHash, evidenceIndex: '# Evidence\n',
    scripts: { httpTestCode, httpHash: digest(httpTestCode), browserTestCode: '', browserHash: digest('') },
    execution: { http, browserSuite: { passed: 0, failed: 0, cases: [] }, terminationConfirmed: true, sourceUnchanged: true },
    review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [], advisories: [] },
  };
  return { spec, requirements, files, candidateCommit, sourceHash, acceptance };
}

test('archive verification records a skipped cold start separately from passing its suites', async t => {
  const { zipBytes, sha256 } = await sealAgenticDeliveryArchive(acceptedArchiveInputs());
  const options = {
    zipBytes, expectedSha256: sha256, outputDir: await testRoot(t), executable: null,
    startRuntime: localRuntime, runBrowser: false,
  };
  const result = await verifyAgenticDeliveryArchive({ ...options, coldStartCheck: false });
  assert.equal(result.status, 'checks_passed_cold_start_skipped');
  assert.deepEqual(result.coldStart, { command: 'npm start', skipped: true, passed: null, status: 'skipped', terminationConfirmed: null });
  assert.equal(result.coldStartSkipped, true);
  assert.equal(result.coldStartVerified, false);
  assert.equal(result.terminationConfirmed, true);
  assert.equal(result.http.passed, 1);

  const requiredColdStart = await verifyAgenticDeliveryArchive({ ...options, coldStartCheck: true });
  assert.equal(requiredColdStart.status, 'checks_failed');
  assert.equal(requiredColdStart.coldStart.status, 'failed');
  assert.equal(requiredColdStart.coldStartVerified, false);
});

test('release keeps download conditional and records each unmet quality condition', async t => {
  const ctx = await deliveryContext(t, { startRuntime: localRuntime });
  const { files, candidateCommit, sourceHash, acceptance } = acceptedArchiveInputs();
  ctx.lastCoding = { files, candidateCommit, sourceHash };
  ctx.lastAcceptance = acceptance;
  ctx.taskPlan = { tasks: normalizeTaskDag(validTasks.map(task => ({ ...task, writePaths: [app.path] })), spec) };
  ctx.attempts = [{ http: acceptance.execution.http, review: acceptance.review }];
  await releaseNode.run(ctx);

  assert.equal(ctx.terminalResult.status, 'completed');
  const { releaseGate, releaseVerification, nodeTraces, integrationReport } = ctx.terminalResult;
  assert.deepEqual(releaseGate, ctx.releaseGate);
  assert.equal(releaseGate.status, 'conditional_passed');
  assert.deepEqual(releaseGate.untestedReqIds, ['REQ-002', 'REQ-003']);
  assert.equal(releaseGate.coldStartSkipped, true);
  assert.equal(releaseGate.integrationStatus, 'failed');
  assert.equal(releaseVerification.status, 'checks_passed_cold_start_skipped');
  assert.equal(integrationReport.layers[3].status, 'skipped');
  assert.equal(integrationReport.layers[3].passed, 0);
  const trace = nodeTraces.release;
  assert.match(trace.summary, /有条件交付/u);
  for (const warning of releaseGate.warnings) assert.ok(trace.summary.includes(warning));
  assert.deepEqual(releaseGate.warnings, [
    'RTM 未测试需求 REQ-002, REQ-003',
    '集成测试报告状态为 failed',
    '冷启动 npm start 已跳过',
    '端到端浏览器测试已跳过（未验证）',
  ]);
  assert.ok(trace.logs.some(log => log.level === 'warn' && log.category === 'release_gate'));
});

function codingReply(purpose, tools) {
  return {
    content: '', finishReason: 'tool_calls', receipt: { model: 'coder-fixture', purpose },
    toolCalls: tools.map(([name, args], i) => ({ id: `tool-${i}`, name, arguments: args, argumentsText: JSON.stringify(args), parseError: null })),
  };
}

const finishApp = ['finish', { summary: 'Homepage implemented', checklistSelfCheck: buildValidCodingChecklist(app.path, app.content, 1) }];

test('coding node uses the medium profile timeout and leaves shared per-task actuals unknown', async t => {
  const ctx = await deliveryContext(t, {
    projectProfile: 'medium-modular', workflowTemplate: 'fast', startRuntime: localRuntime,
    llmForRole: () => ({ chat: async ({ purpose }) => codingReply(purpose, [['write_file', app], finishApp]) }),
  });
  ctx.taskPlan = {
    tasks: [
      { id: 'TASK-001', title: 'Homepage', writePaths: [app.path], estimate: { metrics: { modelCalls: { expected: 1 } } } },
      { id: 'TASK-002', title: 'Review', writePaths: [] },
    ],
  };
  const scheduleTimeout = globalThis.setTimeout;
  const timers = t.mock.method(globalThis, 'setTimeout', (fn, timeoutMs, ...args) => scheduleTimeout(fn, timeoutMs, ...args));
  await codingNode.run(ctx);

  assert.equal(ctx.lastCoding.status, 'completed', ctx.lastCoding.error);
  assert.equal(ctx.limits.timeoutMs, 2_400_000);
  assert.ok(timers.mock.calls.some(call => call.arguments[1] === ctx.limits.timeoutMs));
  assert.equal(ctx.lastCoding.layerCommits[0].stageModelCalls, 1);
  for (const id of ['TASK-001', 'TASK-002']) {
    assert.equal(ctx.latestTaskStatuses[id].modelCalls, null);
    assert.equal(ctx.latestTaskStatuses[id].sharedStageModelCalls, 1);
    assert.equal(ctx.taskActuals[id].modelCalls, null);
  }
  assert.deepEqual(ctx.latestTaskStatuses['TASK-002'].writtenFiles, []);
  const deviation = computeEstimateDeviation({ tasks: ctx.taskPlan.tasks, actuals: ctx.taskActuals });
  assert.equal(deviation.tasks[0].metrics.modelCalls.actual, null);
  assert.equal(deviation.tasks[0].metrics.modelCalls.reason, 'actual_missing');
});

test('layer turns follow remaining task counts and reused files still run verification', async t => {
  const shared = { path: 'src/shared.mjs', content: 'export const ready = true;\n' };
  const unitTests = { path: 'tests/app.test.mjs', content: 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createApp } from "../src/app.mjs";\ntest("homepage", () => assert.equal(createApp().handle().status, 200));\n' };
  const taskPlan = { tasks: [app.path, shared.path, 'src/helper.mjs', shared.path, unitTests.path].map((file, i) => ({
    id: `TASK-00${i + 1}`, title: file, writePaths: [file],
  })) };
  const layerGroups = [taskPlan.tasks.slice(0, 3), taskPlan.tasks.slice(3, 4), taskPlan.tasks.slice(4)];
  const layeredPlan = { layers: layerGroups.map((tasks, layer) => ({ layer, taskIds: tasks.map(task => task.id) })) };
  const tracer = createPipelineTracer();
  const purposes = [];
  const firstLayerTurns = [
    [['write_file', app], ['write_file', shared]],
    [['write_file', { path: 'src/helper.mjs', content: 'export const n = 1;\n' }]],
    [['write_file', { path: 'src/helper.mjs', content: 'export const n = 2;\n' }]],
    [finishApp],
  ];
  const result = await runAgenticCoder({
    requirements, taskPlan, layeredPlan, rootDir: await testRoot(t), tracer, useSandbox: false,
    startRuntime: localRuntime, browserSmoke: false, maxTurns: 10,
    llm: { async chat({ purpose }) {
      const turn = purposes.length;
      purposes.push(purpose);
      return codingReply(purpose, firstLayerTurns[turn] ?? [['write_file', unitTests], finishApp]);
    } },
  });
  t.after(() => cleanupWorkspace(result.workspace));

  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(purposes, ['coding_layer_0_turn_1', 'coding_layer_0_turn_2', 'coding_layer_0_turn_3', 'coding_layer_0_turn_4', 'coding_layer_2_turn_5']);
  assert.deepEqual(result.layerCommits.map(commit => commit.stageModelCalls), [4, 0, 1]);
  assert.equal(result.taskStatuses['TASK-001'].modelCalls, null);
  assert.equal(result.taskStatuses['TASK-001'].sharedStageModelCalls, 4);
  assert.equal(result.taskStatuses['TASK-004'].preexistingFilesVerified, true);
  assert.equal(result.taskStatuses['TASK-005'].modelCalls, 1);
  const logs = tracer.snapshot().coding.logs;
  const reuseIndex = logs.findIndex(log => log.level === 'warn' && log.category === 'layer_preexisting_files');
  assert.ok(reuseIndex >= 0);
  assert.equal(logs[reuseIndex + 1].category, 'layer_check');
  assert.equal(result.selfChecks.at(-1).tests.passed, 1);
});
