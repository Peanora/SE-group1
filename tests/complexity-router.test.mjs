import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assessTaskComplexity, COMPLEXITY_THRESHOLD, COMPLEXITY_TRACKS,
} from '../lib/agentic/complexity-router.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { computeProfileBudget, PROJECT_PROFILES } from '../lib/runtime/project-profile.mjs';
import { createApp } from '../server.mjs';
import { loadBenchmarks, parseCliArgs, runEvaluationSuite } from '../scripts/eval-pipeline.mjs';
import { buildValidCodingChecklist } from './helpers/b-review-fixtures.mjs';

const REQUIREMENTS = 'Build a personal calculator for addition and subtraction.';
const MODULAR_REQUIREMENTS = 'Put the calculator in src/modules/ using medium-modular.';

async function makeRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'taskflow-complexity-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return root;
}

test('deterministic scores and auditable signals on all three repository benchmarks', async () => {
  assert.equal(COMPLEXITY_THRESHOLD, 45);
  assert.ok(Object.isFrozen(COMPLEXITY_TRACKS));
  const benchmarks = await loadBenchmarks();
  const assessments = benchmarks.map(({ requirements }) => assessTaskComplexity(requirements));
  assert.deepEqual(assessments.map(a => [a.assessedTier, a.score]), [['simple', 8], ['complex', 69], ['complex', 94]]);
  assert.deepEqual(assessments[0].forceComplexReasons, []);
  assert.ok(assessments[2].score >= 70);
  assert.deepEqual(assessTaskComplexity(benchmarks[2].requirements), assessments[2]);
  assert.equal(assessments[2].signals.reduce((sum, signal) => sum + signal.maxScore, 0), 100);
  for (const signal of assessments[2].signals) {
    assert.ok(signal.matched && signal.evidence.length && signal.score <= signal.maxScore);
  }
  for (const requirements of [REQUIREMENTS, 'A personal todo list. Add, check off and delete items.']) {
    assert.equal(assessTaskComplexity(requirements).assessedTier, 'simple');
  }
});

test('counting, feedback, architecture and combined-signal triggers are deterministic', () => {
  for (const [count, score] of [[0, 2], [4, 2], [5, 8], [8, 16], [12, 24]]) {
    const requirements = Array.from({ length: count }, (_, i) => `${i + 1}. An item`).join('\n');
    const assessment = assessTaskComplexity(requirements);
    assert.equal(assessment.signals[0].score, score);
    assert.equal(assessment.forceComplexReasons.length, Number(count === 12));
  }
  assert.equal(assessTaskComplexity('REQ-01 and req-01 are the same').signals[0].score, 2);
  const explicit = assessTaskComplexity(MODULAR_REQUIREMENTS);
  assert.equal(explicit.assessedTier, 'complex');
  assert.ok(explicit.score < COMPLEXITY_THRESHOLD && explicit.forceComplexReasons.length === 1);
  const combined = assessTaskComplexity('RBAC 登录 + 外键');
  assert.equal(combined.assessedTier, 'complex');
  assert.ok(combined.score < COMPLEXITY_THRESHOLD && combined.forceComplexReasons.length === 1);
  const brownfield = assessTaskComplexity('x'.repeat(1401), { executionMode: 'brownfield', workflowTemplate: 'fast' });
  assert.equal(brownfield.signals.at(-1).score, 12);
  assert.equal(brownfield.nodes.design_review, false);
  assert.equal(assessTaskComplexity(REQUIREMENTS, { iterationFeedback: 'Switch to medium-modular.' }).assessedTier, 'complex');
});

test('track decisions expose confirmation, profile precedence and downgrade warning', () => {
  const forcedSimple = assessTaskComplexity(MODULAR_REQUIREMENTS, { requestedTrack: 'simple', requestedProfile: 'medium-modular' });
  assert.equal(forcedSimple.mode, 'manual_override');
  assert.equal(forcedSimple.downgradedWarning, true);
  assert.equal(forcedSimple.profileId, 'small-zero-dep');
  assert.equal(forcedSimple.recommendedProfile, 'medium-modular');
  const forcedComplex = assessTaskComplexity(REQUIREMENTS, { requestedTrack: 'complex', requestedProfile: 'small-zero-dep' });
  assert.equal(forcedComplex.mode, 'manual_override');
  assert.equal(forcedComplex.downgradedWarning, false);
  assert.equal(forcedComplex.profileId, 'medium-modular');
  assert.equal(assessTaskComplexity(REQUIREMENTS, { requestedTrack: 'simple' }).mode, 'auto_confirmed');
  assert.equal(assessTaskComplexity(REQUIREMENTS, { requestedTrack: 'garbage' }).requestedTrack, null);
  assert.equal(assessTaskComplexity(REQUIREMENTS, { requestedTrack: 'auto', requestedProfile: 'medium-modular' }).mode, 'manual_override');
  assert.equal(assessTaskComplexity(REQUIREMENTS, { requestedProfile: 'small-zero-dep' }).mode, 'auto');
});

test('profile budgets keep the lean caps and scale complex runs', () => {
  const medium = PROJECT_PROFILES['medium-modular'].budget;
  assert.equal(medium.base.maxTotalCalls, 260);
  assert.equal(medium.hardCap.maxTotalCalls, 600);
  assert.deepEqual(computeProfileBudget('medium-modular', { taskCount: 5 }), {
    maxSpecCalls: 12, maxCodeAttempts: 5, maxCoderTurnsPerAttempt: 62,
    maxTestRoundsPerCandidate: 3, maxTotalCalls: 285, timeoutMs: 3_780_000,
  });
  const small = PROJECT_PROFILES['small-zero-dep'].budget;
  assert.equal(small.base.maxTotalCalls, 80);
  assert.equal(small.hardCap.maxTotalCalls, 80);
});

const CANDIDATE = [
  { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' },
  { path: 'src/add.mjs', content: 'export const add = (a, b) => a + b;\n' },
  { path: 'src/subtract.mjs', content: 'export const subtract = (a, b) => a - b;\n' },
  { path: 'src/display.mjs', content: 'export const display = value => String(value);\n' },
  { path: 'tests/app.test.mjs', content: 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { createApp } from "../src/app.mjs";\ntest("Homepage", () => assert.equal(createApp().handle().status, 200));\n' },
];
const taskId = index => `TASK-00${index + 1}`;
const TASKS = CANDIDATE.map(({ path }, index) => ({
  id: taskId(index), title: `Implement ${path}`, writePaths: [path], requirementIds: ['REQ-001'],
  dependsOn: index === 0 ? [] : [taskId(0)], acceptance: ['Calculator homepage returns HTTP 200.'],
}));

async function startFixtureRuntime() {
  const server = createServer((_request, response) => response.end('ok'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      return { exitCode: 0, sourceUnchanged: true, terminationConfirmed: true };
    },
  };
}

function codingReply(purpose, messages) {
  const prompt = messages[1].content;
  const scope = /## Enforced Write Scope\r?\n([^\r\n]+)/u.exec(prompt);
  const scoped = Boolean(scope);
  const fileIndex = scoped ? CANDIDATE.findIndex(file => JSON.parse(scope[1]).includes(file.path)) : -1;
  const files = purpose.startsWith('coding_layer_0') ? [CANDIDATE[0]]
    : scoped ? [CANDIDATE[fileIndex]] : CANDIDATE;
  const checklistSelfCheck = buildValidCodingChecklist(files[0].path, files[0].content);
  const evidence = files.filter(file => !file.path.startsWith('tests/'));
  for (const [index, check] of checklistSelfCheck.checks.entries()) {
    const file = evidence[index % evidence.length];
    if (file) {
      check.status = 'pass';
      check.evidence = { path: file.path, startLine: 1, endLine: 1, quote: file.content.trimEnd() };
    }
  }
  const tools = [
    ...files.map(file => ['write_file', file]),
    ['finish', { summary: 'Ready', checklistSelfCheck }],
  ];
  return {
    content: '', finishReason: 'tool_calls',
    toolCalls: tools.map(([name, args], index) => ({
      id: `${purpose}-${index}`, name, arguments: args, argumentsText: JSON.stringify(args), parseError: null,
    })),
  };
}

const MOCK_STAGE_OUTPUT = {
  meeting_moderator_converge: { projectTitle: 'Calculator', inScope: [{ id: 'PRD-001', title: 'Calculator homepage', description: 'Calculate a result', sourceIds: ['SRC-001'] }] },
  pm_task_plan: { tasks: TASKS },
  design_review_gate: { verdict: 'pass', summary: 'No blocking issues', blockingFindings: [] },
  design_review_test_plan_audit: { verdict: 'pass', findings: [] },
};

function fixtureLlm(calls) {
  return role => ({
    planningPolicy: 'legacy_layers',
    async chat({ purpose, messages }) {
      calls.push({ role, purpose });
      if (role === 'coding') return codingReply(purpose, messages);
      if (role === 'verification') throw new Error('Independent verification is outside this routing fixture.');
      const spec = { title: 'Calculator', features: ['Calculator homepage'], uiFlows: ['Calculate a result on desktop and mobile'] };
      return { content: JSON.stringify(MOCK_STAGE_OUTPUT[purpose] ?? spec), toolCalls: [], finishReason: 'stop' };
    },
  });
}

async function runMockDelivery(t, requirements) {
  const calls = [];
  const snapshots = new Map();
  const result = await runAgenticDelivery({
    requirements, rootDir: await makeRoot(t), llmForRole: fixtureLlm(calls),
    startRuntime: startFixtureRuntime, useSandbox: false, executable: null, runBrowser: false,
    onStageSnapshot: (stage, snapshot) => snapshots.set(stage, snapshot),
  });
  return { result, calls, snapshots };
}

test('simple delivery runs the three-seat meeting and the direct coder and reports the budget', async t => {
  const { result, calls, snapshots } = await runMockDelivery(t, REQUIREMENTS);
  assert.equal(result.nodeTraces.meeting.status, 'passed', result.error);
  assert.equal(calls.filter(({ purpose }) => purpose.startsWith('meeting_seat_')).length, 3);
  assert.equal(result.nodeTraces.design_review.status, 'passed', result.error);
  assert.equal(result.nodeTraces.coding.status, 'passed', result.error);
  assert.match(result.nodeTraces.coding.summary, /单 Dev 直连编码/u);
  assert.deepEqual(calls.filter(call => call.role === 'coding').map(call => call.purpose), ['coding_turn_1']);
  assert.equal(result.executionTrack, 'simple');
  assert.equal(result.codingMode, 'single_dev_direct');
  assert.equal(result.budgetLimits.maxTotalCalls, 80);
  assert.equal(snapshots.get('planning').budgetLimits.maxTotalCalls, 80);
  const artifact = result.artifacts.find(item => item.name === 'complexity-assessment.json');
  assert.equal(artifact.nodeId, 'intake');
  assert.deepEqual(JSON.parse(artifact.content), result.complexityAssessment);
  assert.equal(result.complexityAssessment.enableParallelSubWorkflows, false);
  const summary = result.artifacts.find(item => item.name === 'executive-summary.md').content;
  assert.match(summary, /执行轨道 简单任务 · 单 Dev 精简流（自动判别，复杂度 2\/100）.*编码模式 单 Dev 直连编码.*模型调用 \d+ \/ 80（上限）/u);
  assert.ok(summary.split('\n').length <= 120);
});

test('complex delivery scales the live budget and runs worktree Devs from the layered plan', async t => {
  const { result, calls, snapshots } = await runMockDelivery(t, MODULAR_REQUIREMENTS);
  assert.equal(result.nodeTraces.meeting.status, 'passed', result.error);
  assert.equal(result.nodeTraces.design_review.status, 'passed', result.error);
  assert.equal(result.nodeTraces.coding.status, 'passed', result.error);
  assert.equal(result.executionTrack, 'complex');
  assert.equal(result.codingMode, 'multi_dev_parallel');
  assert.equal(result.complexityAssessment.profileId, 'medium-modular');
  assert.equal(result.complexityAssessment.enableParallelSubWorkflows, true);
  assert.equal(result.complexityAssessment.budget.maxTotalCalls, 260);
  assert.equal(result.budgetLimits.maxTotalCalls, 285);
  assert.deepEqual(snapshots.get('planning').budgetLimits, result.budgetLimits);
  assert.ok(calls.some(({ purpose }) => purpose.startsWith('coding_layer_0')));
  assert.equal(result.layerCommits[1].parallelExecution.workerCount, 3);
  assert.match(result.nodeTraces.coding.summary, /多 Dev 并行子工作流/u);
});

function post(url, body) {
  return fetch(url, body === undefined ? { method: 'POST' } : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('HTTP exposes zero-call preflight, validates launch tracks and persists initial routing on PRD pause', async t => {
  const calls = [];
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-complexity-http-'));
  const app = await createApp({
    dataDir, agenticUseSandbox: false, agenticLlmForRole: fixtureLlm(calls),
  });
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}/api/projects`;
  const created = await post(base, { name: 'Calculator', filename: 'req.md', content: REQUIREMENTS });
  assert.equal(created.status, 201);
  const { project } = await created.json();
  const url = `${base}/${project.id}`;
  assert.equal((await post(`${base}/missing/assess-complexity`, {})).status, 404);
  for (const body of [{}, undefined]) {
    const response = await post(`${url}/assess-complexity`, body);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).assessment, assessTaskComplexity(REQUIREMENTS));
  }
  const automaticDelivery = { modelUsageConfirmed: true, requirePrdApproval: true };
  for (const complexityTrack of ['invalid', null, 1]) {
    assert.equal((await post(`${url}/runs`, { automaticDelivery: { ...automaticDelivery, complexityTrack } })).status, 400);
  }
  assert.equal(calls.length, 0);

  const response = await post(`${url}/runs`, { automaticDelivery: { ...automaticDelivery, complexityTrack: 'complex' } });
  assert.equal(response.status, 201);
  const { run } = await response.json();
  assert.equal(run.executionTrack, 'complex');
  assert.equal(run.budgetLimits.maxTotalCalls, 260);
  const stored = await waitForPrdPause(`${url}/runs/${run.id}`);
  assert.deepEqual(stored.complexityAssessment, run.complexityAssessment);
  assert.deepEqual(stored.automaticDelivery.budgetLimits, run.budgetLimits);
});

async function waitForPrdPause(url) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const { run } = await (await fetch(url)).json();
    if (run.automaticDelivery.status === 'awaiting_prd_approval') return run;
    assert.notEqual(run.automaticDelivery.status, 'failed', run.automaticDelivery.error);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Timed out waiting for PRD approval pause.');
}

test('evaluation CLI keeps benchmark scale by default and auto-assesses when asked', async t => {
  assert.equal(parseCliArgs(['--track', 'auto']).track, 'auto');
  assert.throws(() => parseCliArgs(['--track', 'invalid']), /--track/u);
  const outDir = await makeRoot(t);
  const options = { outDir, caseIds: ['02-stateful-workflow'], ablations: ['full'] };
  const { results: [legacy] } = await runEvaluationSuite(options);
  assert.deepEqual([legacy.complexityTier, legacy.complexityScore, legacy.codingMode, legacy.maxTotalCalls], ['simple', 69, 'single_dev_direct', 80]);
  const { jsonPath } = await runEvaluationSuite({ ...options, track: 'auto' });
  const { results: [auto] } = JSON.parse(await readFile(jsonPath, 'utf8'));
  assert.deepEqual([auto.complexityTier, auto.complexityScore, auto.codingMode, auto.maxTotalCalls], ['complex', 69, 'multi_dev_parallel', 260]);
});
