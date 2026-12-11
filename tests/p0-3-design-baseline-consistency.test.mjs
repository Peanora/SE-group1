import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { runAgenticDelivery } from '../lib/agentic/delivery.mjs';
import { clearSnapshotFromNode } from '../lib/agentic/delivery/iteration.mjs';
import { runDesignReviewGate, verifyDesignBaselineConsistency } from '../lib/agentic/design-review.mjs';
import { codingNode } from '../lib/agentic/nodes/coding.mjs';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import { executeBrownfieldStateMachine } from '../lib/agentic/workflow/brownfield-runner.mjs';
import { buildValidCodingChecklist, buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

const spec = {
  title: 'Status',
  summary: 'Serve a status endpoint',
  requirements: [{ id: 'REQ-001', title: 'Read status', description: 'GET /api/status returns HTTP 200' }],
  apiRoutes: ['GET /api/status'],
  uiFlows: ['Open the mobile status page'],
  persistenceRequired: false,
};
const findings = [{ id: 'DRF-01', title: 'Define the contract', detail: 'Specify the status endpoint', target: 'TASK-001' }];
const revise = { verdict: 'revise', blockingFindings: findings };
const specHash = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
const librarySpec = {
  ...spec,
  title: 'Calculator library',
  summary: 'Export a triple function',
  requirements: [{ id: 'REQ-001', title: 'Triple a number', description: 'triple(3) returns 9' }],
  apiRoutes: [],
  uiFlows: [],
};
const librarySpecHash = createHash('sha256').update(JSON.stringify(librarySpec)).digest('hex');

function plan(round = 1) {
  return {
    architecture: { overview: `Status architecture v${round}`, layers: [{ name: 'HTTP', files: ['src/app.mjs'] }] },
    tasks: [
      {
        id: 'TASK-001', title: `Serve status v${round}`, requirementIds: ['REQ-001'], dependsOn: [],
        writePaths: ['src/app.mjs'], acceptance: ['GET /api/status returns HTTP 200 with a ready response'],
      },
      {
        id: 'TASK-002', title: 'Verify status', requirementIds: ['REQ-001'], dependsOn: ['TASK-001'],
        writePaths: ['tests/app.test.mjs'], acceptance: ['Test GET /api/status and assert status 200 and ready=true'],
      },
    ],
  };
}

function reviewOutput(overrides, round) {
  const matrixId = round === 1 ? 'TM-PRIOR' : 'TM-CURRENT';
  return {
    verdict: 'pass',
    testPlan: { testMatrix: [
      { id: matrixId, reqId: 'REQ-001', scenario: `Verify ${matrixId}`, expectedResult: 'HTTP 200', viewport: 'api' },
    ] },
    ...overrides,
  };
}

const reply = data => ({ content: typeof data === 'string' ? data : JSON.stringify(data), toolCalls: [], finishReason: 'stop' });

function codingReply() {
  const source = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: {"content-type":"application/json"}, body: "{\\"ready\\":true}" }; }, close(){} }; }';
  return {
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [
      { name: 'write_file', id: 'write', arguments: { path: 'src/app.mjs', content: source } },
      { name: 'finish', id: 'finish', arguments: { summary: 'Complete', checklistSelfCheck: buildValidCodingChecklist('src/app.mjs', source, 1) } },
    ],
  };
}

const httpTestCode = [
  'import test from "node:test"; import assert from "node:assert/strict";',
  'import { requestJson } from "./harness.mjs";',
  'test("[REQ-001][TC-001] status is available", async () => {',
  '  const response = await requestJson("/api/status");',
  '  assert.equal(response.status, 200); assert.equal(response.json.ready, true);',
  '});',
].join('\n');

async function localRuntime() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ready":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      return { status: 'stopped', exitCode: 0, terminationConfirmed: true, sourceUnchanged: true, stopAcknowledged: true };
    },
  };
}

function workflow({ designBeforePlanning, disablePlanning }) {
  const draft = createDefaultWorkflowGraphDraft({ projectId: 'p0-3', executionMode: 'greenfield' });
  const nodes = new Map(draft.nodes.map(node => [node.id, node]));
  nodes.get('meeting').enabled = false;
  nodes.get('spec').dependsOn = ['intake'];
  if (designBeforePlanning) {
    nodes.get('design_review').dependsOn = ['spec'];
    nodes.get('planning').dependsOn = ['design_review'];
    nodes.get('coding').dependsOn = ['planning'];
  }
  if (disablePlanning) nodes.get('planning').enabled = false;
  return draft;
}

async function runFixture(t, { reviews, designSpec = spec, ...graphOptions }) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'taskflow-p0-3-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const order = [];
  const reviewPrompts = [];
  const acceptancePrompts = [];
  const snapshots = [];
  let pmCalls = 0;
  let codingCalls = 0;
  const llmForRole = role => ({
    async chat({ purpose, messages }) {
      const prompt = messages.at(-1).content;
      if (purpose === 'design_spec') {
        order.push('spec');
        return reply(designSpec);
      }
      if (purpose === 'pm_task_plan' || purpose === 'pm_task_plan_revise') {
        order.push('planning');
        return reply(plan(++pmCalls));
      }
      if (purpose === 'design_review_gate') {
        order.push('design_review');
        reviewPrompts.push(prompt);
        const override = reviews[reviewPrompts.length - 1];
        assert.ok(override, 'Unexpected extra design review');
        return reply(typeof override === 'string' ? override : reviewOutput(override, reviewPrompts.length));
      }
      if (purpose === 'design_review_test_plan_audit') return reply({ verdict: 'revise' });
      if (role === 'coding') {
        order.push('coding');
        codingCalls += 1;
        return codingReply();
      }
      if (role === 'verification') {
        acceptancePrompts.push(prompt);
        return reply({ coverageSummary: 'Status', httpTestCode });
      }
      return reply({ verdict: 'pass', summary: 'Passed', checklist: buildValidReviewChecklist(), issues: [] });
    },
  });
  const result = await runAgenticDelivery({
    projectId: 'p0-3', requirements: 'Serve a status endpoint at GET /api/status.',
    workflowTemplate: 'standard', workflowGraph: workflow(graphOptions), llmForRole, rootDir,
    useSandbox: false, startRuntime: localRuntime, runBrowser: false, verifyArchive: false, coldStartCheck: false,
    onStageSnapshot: (stage, snapshot) => snapshots.push({ stage, snapshot: structuredClone(snapshot.greenfieldSnapshot) }),
  });
  return { result, order, reviewPrompts, acceptancePrompts, snapshots, codingCalls };
}

function assertBlocked(fixture) {
  const { result, codingCalls, acceptancePrompts } = fixture;
  assert.equal(result.status, 'failed', result.error);
  assert.equal(result.phase, 'design_review');
  assert.equal(result.routing, 'design_review_blocked');
  assert.equal(result.nodeTraces.design_review.status, 'failed');
  assert.equal(result.nodeTraces.coding.status, 'pending');
  assert.equal(codingCalls, 0);
  assert.deepEqual(acceptancePrompts, []);
}

test('plan revision replaces the baseline and only the new matrix and version reach acceptance', async t => {
  const { result, order, reviewPrompts, acceptancePrompts, snapshots } = await runFixture(t, { reviews: [revise, {}] });
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(order.slice(0, 6), ['spec', 'planning', 'design_review', 'planning', 'design_review', 'coding']);
  assert.match(reviewPrompts[0], /Serve status v1/u);
  assert.match(reviewPrompts[1], /Serve status v2/u);
  const dr = result.designReview;
  assert.equal(dr.testPlanReview.verdict, 'revise', 'Advisory QA findings preserve a passing design gate');
  assert.equal(dr.revisedBeforeCoding, true);
  assert.equal(dr.revisionRound, 2);
  const [old] = dr.invalidatedBaselines;
  assert.equal(old.reason, 'plan_revised');
  assert.equal(old.status, 'invalidated');
  assert.equal(dr.baseline.parentBaselineId, old.baselineId);
  assert.equal(dr.baseline.status, 'active');
  assert.deepEqual(result.designBaseline, dr.baseline);
  assert.equal(result.specHash, dr.versionSummary.specHash);
  assert.equal(old.specHash, dr.versionSummary.specHash);
  for (const key of ['planRevision', 'planHash', 'testMatrixHash', 'testCasesHash', 'designReviewHash', 'baselineDigest']) {
    const digest = dr.versionSummary[key];
    assert.match(digest, /^[a-f0-9]{64}$/u, key);
    assert.equal(dr.baseline[key], digest);
    assert.notEqual(old[key], digest, key);
    assert.equal(result.nodeTraces.design_review.handoffToNext.artifactHashes[key], digest);
    assert.ok(acceptancePrompts.some(prompt => prompt.includes(digest)), key);
  }
  assert.deepEqual(result.testCases.map(item => item.matrixId), ['TM-CURRENT']);
  assert.deepEqual(dr.testPlan.testMatrix.map(item => item.id), ['TM-CURRENT']);
  assert.ok(acceptancePrompts.some(prompt => prompt.includes('TM-CURRENT')));
  assert.ok(acceptancePrompts.every(prompt => !prompt.includes('TM-PRIOR')));
  const report = result.artifacts.find(artifact => artifact.name === 'design-review-report.md').content;
  assert.ok(report.includes(dr.versionSummary.baselineDigest));
  assert.ok(report.includes(old.baselineId));
  const { snapshot } = snapshots.find(entry => entry.stage === 'design_review');
  assert.deepEqual(snapshot.designBaseline, dr.baseline);
  assert.deepEqual(snapshot.testCases, result.testCases);
  const retry = clearSnapshotFromNode(snapshot, 'planning');
  assert.equal(retry.designBaseline, null);
  assert.equal(retry.designReview, null);
  assert.equal(retry.testCases, null);
  assert.equal(retry.invalidatedDesignReviews.at(-1).baselineId, dr.baseline.baselineId);
});

for (const [label, secondReview] of [
  ['unresolved findings', { verdict: 'pass', blockingFindings: findings }],
  ['another revise verdict', revise],
  ['a failed checklist item', { checklist: [{ id: 'DR-05', status: 'fail', evidence: 'Writes exceed task scope' }] }],
]) {
  test(`re-review with ${label} blocks coding after one revision`, async t => {
    const fixture = await runFixture(t, { reviews: [revise, secondReview] });
    assertBlocked(fixture);
    assert.equal(fixture.reviewPrompts.length, 2);
    assert.equal(fixture.result.designReview.revisionRound, 2);
  });
}

for (const [label, verdict, options] of [
  ['malformed JSON', 'broken JSON {', {}],
  ['explicit fail', { verdict: 'fail' }, {}],
  ['revise with planning disabled', revise, { disablePlanning: true }],
]) {
  test(`initial review with ${label} blocks coding`, async t => {
    const fixture = await runFixture(t, { reviews: [verdict], ...options });
    assertBlocked(fixture);
    assert.equal(fixture.reviewPrompts.length, 1);
  });
}

for (const [label, mutate] of [
  ['revision drift', ctx => { ctx.taskPlan.planRevision = 'new revision'; }],
  ['same-revision plan mutation', ctx => { ctx.taskPlan.tasks[0].writePaths.push('src/new.mjs'); }],
  ['invalidated baseline', ctx => { ctx.designReview.baseline.status = 'invalidated'; }],
  ['modified test cases', ctx => { ctx.testCases = []; }],
  ['spec hash drift', ctx => { ctx.specResult.specHash = 'new spec'; }],
  ['missing review', ctx => { ctx.designReview = null; }],
]) {
  test(`coding preflight rejects ${label}`, async () => {
    const taskPlan = { ...plan(), planRevision: 'plan-1' };
    const designReview = await runDesignReviewGate({
      spec, specHash, taskPlan, llm: { chat: async () => reply(reviewOutput({}, 1)) },
    });
    const ctx = {
      tracer: createPipelineTracer(), runDesignReview: true, specResult: { spec, specHash }, taskPlan,
      designReview, testCases: designReview.testCases, allReceipts: [], attempts: [], startedAt: Date.now(),
      limits: { maxCodeAttempts: 1 }, attemptNumber: 1, previousFiles: [],
      guardedLlm: () => assert.fail('Coding model must not be requested'),
      onProgress: () => assert.fail('Coding must not start'),
    };
    mutate(ctx);
    await codingNode.run(ctx);
    assert.equal(ctx.terminalResult.routing, 'design_review_blocked');
    assert.equal(ctx.tracer.snapshot().coding.status, 'pending');
  });
}

test('custom DAG re-reviews the concrete plan before any coding', async t => {
  const fixture = await runFixture(t, { reviews: [{}, {}], designBeforePlanning: true });
  const { result, order, reviewPrompts } = fixture;
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(order.slice(0, 5), ['spec', 'design_review', 'planning', 'design_review', 'coding']);
  assert.doesNotMatch(reviewPrompts[0], /Serve status v1/u);
  assert.match(reviewPrompts[1], /Serve status v1/u);
  const [old] = result.designReview.invalidatedBaselines;
  assert.equal(old.planRevision, null);
  assert.equal(old.reason, 'plan_updated_after_design_review');
  assert.equal(old.baselineId, result.designReview.baseline.parentBaselineId);
  assert.equal(result.designReview.checklist.find(item => item.id === 'DR-01').status, 'pass');
});

test('custom DAG stops when review of the concrete plan fails', async t => {
  const fixture = await runFixture(t, { reviews: [{}, { verdict: 'fail' }], designBeforePlanning: true });
  assertBlocked(fixture);
  assert.deepEqual(fixture.order, ['spec', 'design_review', 'planning', 'design_review']);
  assert.equal(fixture.result.designReview.invalidatedBaselines[0].reason, 'plan_updated_after_design_review');
});

test('greenfield DR-04 still blocks coding when the spec omits UI flows', async t => {
  const fixture = await runFixture(t, { reviews: [{}], designSpec: { ...spec, uiFlows: [] } });
  assertBlocked(fixture);
  assert.equal(fixture.result.designReview.checklist.find(item => item.id === 'DR-04').status, 'fail');
});

test('incremental DR-04 still evaluates narrow-screen coverage when UI flows exist', async () => {
  for (const [uiFlows, expected] of [
    [['Open the desktop calculator'], 'warn'],
    [['Open the calculator at 390px'], 'pass'],
  ]) {
    const review = await runDesignReviewGate({
      spec: { ...librarySpec, uiFlows }, taskPlan: plan(), incremental: true,
    });
    assert.equal(review.checklist.find(item => item.id === 'DR-04').status, expected);
  }
});

test('brownfield library review defers DR-04 and satisfies the coding preflight with a bound baseline', async () => {
  const state = { spec: librarySpec, specHash: librarySpecHash, taskPlan: { ...plan(), planRevision: 'brownfield-plan' } };
  const tracer = createPipelineTracer();
  const graph = createDefaultWorkflowGraphDraft({ projectId: 'brownfield-p0-3', executionMode: 'brownfield' });
  await executeBrownfieldNode('design_review', graph.nodes.find(node => node.id === 'design_review'), {
    graph, state, tracer, ac: new AbortController(), receipts: [],
    resolveLlm: () => ({ chat: async () => reply(reviewOutput({}, 1)) }),
  });
  assert.equal(tracer.snapshot().design_review.status, 'passed');
  const dr04 = state.designReview.checklist.find(item => item.id === 'DR-04');
  assert.equal(dr04.status, 'deferred');
  assert.match(dr04.evidence, /增量.*未声明.*UI/u);
  const gate = verifyDesignBaselineConsistency({ ...state, testCases: state.designReview.testCases });
  assert.equal(gate.ok, true, gate.error);
  assert.equal(state.designReview.versionSummary.specHash, librarySpecHash);
  assert.equal(state.designReview.versionSummary.planRevision, state.taskPlan.planRevision);
  assert.equal(tracer.snapshot().design_review.handoffToNext.artifactHashes.baselineDigest, state.designReview.baseline.baselineDigest);
});

async function runBlockedLibraryReview(review) {
  const projectId = 'brownfield-p0-3';
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'brownfield', targetRepoPath: process.cwd() });
  const project = { source: { content: librarySpec.summary } };
  const run = {
    workflowGraph: graph,
    brownfieldState: { spec: librarySpec, specHash: librarySpecHash, taskPlan: { ...plan(), planRevision: 'brownfield-plan' } },
  };
  const roles = [];
  const engine = {
    store: { getRun: () => ({ project, run }) },
    activeControllers: new Map(),
    pauseRequested: new Set(),
    persistRun: async (_projectId, _runId, update) => update(run),
    emitSse() {},
    resolveLlm(role) {
      roles.push(role);
      return { chat: async () => reply(reviewOutput(review, 1)) };
    },
  };
  const result = await executeBrownfieldStateMachine(engine, { projectId, runId: 'brownfield-run', startFromNodeId: 'design_review' });
  return { result, roles };
}

for (const [label, review, reason] of [
  ['blocking findings', { blockingFindings: findings }, /DRF-01/u],
  ['a failed checklist item', { checklist: [{ id: 'DR-05', status: 'fail', evidence: 'Writes exceed task scope' }] }, /DR-05/u],
]) {
  test(`brownfield scheduler blocks coding on ${label} even when DR-04 is deferred`, async () => {
    const { result, roles } = await runBlockedLibraryReview(review);
    assert.equal(result.brownfieldState.designReview.checklist.find(item => item.id === 'DR-04').status, 'deferred');
    assert.equal(result.status, 'failed');
    assert.match(result.nodeTraces.design_review.summary, reason);
    assert.equal(result.nodeTraces.design_review.status, 'failed');
    assert.equal(result.nodeTraces.coding.status, 'pending');
    assert.deepEqual(roles, ['review']);
  });
}
