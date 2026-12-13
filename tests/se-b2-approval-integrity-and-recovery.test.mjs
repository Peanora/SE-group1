import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { ProjectStore } from '../lib/core/store.mjs';
import {
  createAgenticDeliveryService,
  runAgenticDelivery,
} from '../lib/agentic/delivery.mjs';
import { hashWorkflowGraph } from '../lib/agentic/workflow-validator.mjs';
import {
  createBoundGateApproval,
  resolveEffectiveApprovedGates,
} from '../lib/agentic/delivery/approval-guard.mjs';
import { buildCheckpointResumeTask } from '../lib/agentic/delivery/checkpoint.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';
import { writeFallbackPage } from './helpers/coding-fixtures.mjs';

function createLocalRuntime() {
  return async function startRuntime({ workspace }) {
    const appPath = path.join(workspace, 'src', 'app.mjs');
    const mod = await import(`${pathToFileURL(appPath).href}?t=${Date.now()}-${Math.random()}`);
    const tmpDir = path.join(workspace, '.platform', 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const app = await mod.createApp({ databasePath: path.join(tmpDir, 'app.sqlite') });
    const server = http.createServer(async (req, res) => {
      const out = await app.handle({ method: req.method, path: req.url, headers: {}, body: '' });
      res.writeHead(out.status, out.headers || {});
      res.end(out.body);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      pid: process.pid,
      async stop() {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
        if (typeof app.close === 'function') await app.close();
        return { status: 'stopped', exitCode: 0, stopAcknowledged: true, sourceUnchanged: true, terminationConfirmed: true };
      },
    };
  };
}

function buildMeetingResponse(purpose, receipt) {
  if (purpose.startsWith('meeting_seat_')) {
    return {
      content: JSON.stringify({
        stanceSummary: '三席一致同意',
        proposals: [{ topic: '欢迎页', detail: 'GET / 返回 200 ok', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
        risksAndQuestions: [],
        nonGoals: [],
      }),
      toolCalls: [],
      finishReason: 'stop',
      receipt,
    };
  }
  if (purpose.startsWith('meeting_critique_')) {
    return { content: JSON.stringify({ critiques: [] }), toolCalls: [], finishReason: 'stop', receipt };
  }
  if (purpose === 'meeting_moderator_converge') {
    return {
      content: JSON.stringify({
        projectTitle: 'Minimal App',
        executiveSummary: 'Return ok on GET /',
        inScope: [{ id: 'PRD-001', title: 'Render page', priority: 'P0', requirement: 'GET / returns ok', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
      }),
      toolCalls: [],
      finishReason: 'stop',
      receipt,
    };
  }
  if (purpose.startsWith('meeting_vote_')) {
    return { content: JSON.stringify({ votes: [{ prdId: 'PRD-001', vote: 'agree', reason: 'ok' }] }), toolCalls: [], finishReason: 'stop', receipt };
  }
  return null;
}

function buildCodingResponse(purpose, receipt) {
  const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close(){} }; }\n';
  if (purpose.startsWith('coding_layer_')) return writeFallbackPage(receipt, appSource, '<main>ok</main>');
  return {
    content: '',
    toolCalls: [
      { id: 'c1', name: 'write_file', arguments: { path: 'src/app.mjs', content: appSource }, argumentsText: '{}', parseError: null },
      {
        id: 'c2',
        name: 'write_file',
        arguments: {
          path: 'tests/app.test.mjs',
          content: [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'import { createApp } from "../src/app.mjs";',
            'test("home ok", async () => {',
            '  const app = await createApp({ databasePath: ":memory:" });',
            '  try { const r = await app.handle({ method: "GET", path: "/", headers: {}, body: "" }); assert.equal(r.status, 200); } finally { await app.close(); }',
            '});',
          ].join('\n'),
        },
        argumentsText: '{}',
        parseError: null,
      },
      { id: 'c3', name: 'run_self_check', arguments: {}, argumentsText: '{}', parseError: null },
      { id: 'c4', name: 'finish', arguments: { summary: 'done' }, argumentsText: '{}', parseError: null },
    ],
    finishReason: 'tool_calls',
    receipt,
  };
}

function createMockLlm(calls, { onCall = null } = {}) {
  return role => ({
    async chat({ purpose }) {
      calls.push({ role, purpose });
      onCall?.({ role, purpose, count: calls.length });
      const receipt = {
        role, purpose, model: 'mock-se-b2', finishReason: 'stop',
        inputTokens: 16, outputTokens: 12, usageKnown: true, durationMs: 1, error: null,
      };
      const meeting = buildMeetingResponse(purpose, receipt);
      if (meeting) return meeting;
      if (purpose === 'design_spec') {
        return {
          content: JSON.stringify({
            title: 'Minimal App',
            summary: 'Return ok on GET /',
            persistenceRequired: false,
            requirements: [{ id: 'REQ-001', title: 'Render page', detail: 'GET / returns ok' }],
            apiRoutes: ['GET /'],
            dataModel: [],
            uiFlows: ['Open home page'],
            edgeCases: [],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'pm_task_plan') {
        return {
          content: JSON.stringify({
            architecture: { summary: 'Simple', layers: ['app'], modules: [{ name: 'app', responsibility: 'web', files: ['src/app.mjs'] }] },
            tasks: [{ id: 'TASK-001', title: 'Build app', dependsOn: [], requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'], acceptanceCriteria: ['GET / 200'] }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (purpose === 'design_review_gate') {
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'Design review passed.',
            checklist: [{ id: 'DR-01', category: 'completeness', item: 'Reqs covered', status: 'pass', evidence: 'ok' }],
            blockingFindings: [],
            testPlan: { summary: 'Basic', exitCriteria: ['HTTP 200'], testMatrix: [{ id: 'TC-001', requirementId: 'REQ-001', scenario: 'GET /', type: 'http', expected: '200' }] },
            risks: [{ id: 'RSK-001', category: 'technical', description: 'Low risk', probability: 1, impact: 1, mitigation: 'Test', contingency: 'Fix' }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      if (role === 'coding') return buildCodingResponse(purpose, receipt);
      if (role === 'verification') {
        return {
          content: JSON.stringify({
            coverageSummary: 'GET /',
            httpTestCode: 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("home [REQ-001]", async () => { const r = await requestJson("/"); assert.equal(r.status, 200); });',
            browserTestCode: 'import test from "node:test"; import assert from "node:assert/strict"; import { openPage } from "./harness.mjs"; test("render [REQ-001]", async () => { const d = await openPage({ viewport: "desktop" }); assert.ok(d); });',
          }),
          toolCalls: [],
          finishReason: 'stop',
          receipt,
        };
      }
      return {
        content: JSON.stringify({ verdict: 'pass', summary: 'LGTM', issues: [], checklist: buildValidReviewChecklist() }),
        toolCalls: [],
        finishReason: 'stop',
        receipt,
      };
    },
  });
}

function makeHumanGateNode(id, title, dependsOn) {
  return {
    id,
    kind: 'human_gate',
    title,
    enabled: true,
    assignedRole: 'product',
    requireHumanApproval: true,
    dependsOn,
    writePaths: [],
    maxRetries: 1,
  };
}

function buildSignoffGraph(projectId = 'proj-signoff') {
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'greenfield' });
  graph.nodes.splice(1, 0, makeHumanGateNode('signoff', '立项门禁', ['intake']));
  graph.nodes.find(n => n.id === 'meeting').dependsOn = ['signoff'];
  return graph;
}

function buildTwoChainedGatesGraph(projectId = 'proj-two-gates') {
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'greenfield' });
  graph.nodes.splice(1, 0,
    makeHumanGateNode('gate_one', '第一关审批', ['intake']),
    makeHumanGateNode('gate_two', '第二关审批', ['gate_one']),
  );
  graph.nodes.find(n => n.id === 'meeting').dependsOn = ['gate_two'];
  return graph;
}

function buildMultiStageGatesGraph(projectId = 'proj-multi', { withMeeting = true, withPrdGate = true } = {}) {
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'greenfield' });
  graph.nodes.splice(1, 0, makeHumanGateNode('biz_signoff', '业务立项审批', ['intake']));
  const meeting = graph.nodes.find(n => n.id === 'meeting');
  meeting.dependsOn = ['biz_signoff'];
  meeting.enabled = withMeeting;
  meeting.requireHumanApproval = withPrdGate;
  if (!withMeeting) {
    graph.nodes.find(n => n.id === 'spec').dependsOn = ['biz_signoff'];
  }
  const specIdx = graph.nodes.findIndex(n => n.id === 'spec');
  graph.nodes.splice(specIdx + 1, 0, makeHumanGateNode('arch_signoff', '架构规格审批', ['spec']));
  graph.nodes.find(n => n.id === 'planning').dependsOn = ['arch_signoff'];
  return graph;
}

async function waitForSettledRun(store, projectId, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { run } = store.getRun(projectId, runId);
    if (run.status !== 'running') return run;
    await delay(30);
  }
  const { run } = store.getRun(projectId, runId);
  assert.fail(`Timed out waiting for run to settle; status=${run.status}, phase=${run.automaticDelivery?.phase}`);
}

async function openServiceOnDir(dataDir, calls, { onCall = null } = {}) {
  const store = new ProjectStore(dataDir);
  await store.init();
  const service = createAgenticDeliveryService({
    store,
    dataDir,
    llmForRole: createMockLlm(calls, { onCall }),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  await service.init();
  return { store, service };
}

async function createServiceHarness(t, calls, { onCall = null } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'se-b2-svc-'));
  const activeHandles = [];
  const open = async (overrideOnCall = onCall) => {
    const handle = await openServiceOnDir(dataDir, calls, { onCall: overrideOnCall });
    activeHandles.push(handle);
    return handle;
  };
  const { store, service } = await open();
  const project = await store.create({
    name: 'SE-B2 审批凭证与恢复测试',
    source: { filename: 'req.md', content: '实现 GET / 返回 200 ok 的极简欢迎页。' },
  });
  t.after(async () => {
    for (const handle of activeHandles.reverse()) {
      await handle.service.shutdown();
      handle.store.close?.();
    }
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { dataDir, store, project, service, reopen: open };
}

test('direct runAgenticDelivery blocks empty ledger, reject action, unbound approvals, and approve-then-reject sequences at signoff with 0 downstream calls', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-b2-direct-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const graph = buildSignoffGraph('p-b2-direct');
  const graphHash = hashWorkflowGraph(graph);
  const runId = 'run-b2-direct';
  const workflowVersionId = 'ver-b2-1';
  const validBoundApprove = createBoundGateApproval({
    nodeId: 'signoff',
    runId,
    challengeId: 'ch-signoff-valid',
    workflowGraphHash: graphHash,
    workflowVersionId,
    actor: 'Owner',
    action: 'approve',
    at: '2026-12-14T01:00:00.000Z',
  });
  const boundRejectLater = createBoundGateApproval({
    nodeId: 'signoff',
    runId,
    challengeId: 'ch-signoff-reject',
    workflowGraphHash: graphHash,
    workflowVersionId,
    actor: 'Owner',
    action: 'reject',
    at: '2026-12-14T01:05:00.000Z',
  });

  const negativeCases = [
    { name: 'string approvedGates with empty gateApprovals', approvedGates: ['signoff'], gateApprovals: [] },
    { name: 'string approvedGates with omitted gateApprovals', approvedGates: ['signoff'] },
    { name: 'inline reject without binding', approvedGates: [{ nodeId: 'signoff', action: 'reject' }], gateApprovals: [] },
    { name: 'inline reject with full binding', approvedGates: [boundRejectLater], gateApprovals: [] },
    { name: 'inline approve without binding', approvedGates: [{ nodeId: 'signoff', action: 'approve' }], gateApprovals: [] },
    { name: 'inline approve missing workflowVersionId', approvedGates: [{ nodeId: 'signoff', action: 'approve', runId, workflowGraphHash: graphHash }], gateApprovals: [] },
    { name: 'inline approve missing runId', approvedGates: [{ nodeId: 'signoff', action: 'approve', workflowGraphHash: graphHash, workflowVersionId }], gateApprovals: [] },
    { name: 'inline approve missing workflowGraphHash', approvedGates: [{ nodeId: 'signoff', action: 'approve', runId, workflowVersionId }], gateApprovals: [] },
    { name: 'inline approve then reject', approvedGates: [validBoundApprove, { nodeId: 'signoff', action: 'reject' }], gateApprovals: [] },
    { name: 'gateApprovals approve then reject', approvedGates: ['signoff'], gateApprovals: [validBoundApprove, boundRejectLater] },
    { name: 'gateApprovals newer reject placed before older approve', approvedGates: ['signoff'], gateApprovals: [boundRejectLater, validBoundApprove] },
    { name: 'mixed inline approve with gateApprovals reject', approvedGates: [validBoundApprove], gateApprovals: [boundRejectLater] },
    { name: 'gateApprovals approve then revise', approvedGates: ['signoff'], gateApprovals: [validBoundApprove, { ...validBoundApprove, action: 'revise', at: '2026-12-14T01:05:00.000Z' }] },
  ];

  for (let i = 0; i < negativeCases.length; i += 1) {
    const scenario = negativeCases[i];
    const calls = [];
    const res = await runAgenticDelivery({
      projectId: 'p-b2-direct',
      runId,
      requirements: 'Build minimal GET / ok page.',
      workflowGraph: graph,
      workflowVersionId,
      approvedGates: scenario.approvedGates,
      ...(scenario.gateApprovals !== undefined ? { gateApprovals: scenario.gateApprovals } : {}),
      llmForRole: createMockLlm(calls),
      rootDir: path.join(rootDir, `neg-${i}`),
      useSandbox: false,
      startRuntime: createLocalRuntime(),
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
    });
    assert.equal(res.status, 'awaiting_human', `${scenario.name}: expected awaiting_human, got ${res.status}`);
    assert.equal(res.pendingHumanNodeId, 'signoff', `${scenario.name}: expected pause at signoff`);
    assert.equal(calls.length, 0, `${scenario.name}: downstream must receive 0 model calls`);
  }

  // Meeting PRD gate must also stay enforced when meeting approval is rejected or unbound
  const meetingGateGraph = createDefaultWorkflowGraphDraft({ projectId: 'p-b2-meeting' });
  meetingGateGraph.nodes.find(n => n.id === 'meeting').requireHumanApproval = true;
  const meetingCalls = [];
  const meetingPaused = await runAgenticDelivery({
    projectId: 'p-b2-meeting',
    runId: 'run-meeting-neg',
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: meetingGateGraph,
    workflowVersionId: 'ver-m-1',
    approvedGates: [{ nodeId: 'meeting', action: 'reject' }],
    gateApprovals: [],
    llmForRole: createMockLlm(meetingCalls),
    rootDir: path.join(rootDir, 'meeting-neg'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(meetingPaused.status, 'awaiting_prd_approval');
  assert.equal(meetingCalls.some(c => c.purpose === 'design_spec'), false, 'spec must not run when meeting approval is rejected');

  // Positive case: latest valid approval bound to graph, version, and run passes signoff and reaches meeting
  const posCalls = [];
  const positive = await runAgenticDelivery({
    projectId: 'p-b2-direct',
    runId,
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: graph,
    workflowVersionId,
    requirePrdApproval: true,
    approvedGates: ['signoff'],
    gateApprovals: [
      { ...validBoundApprove, action: 'revise', at: '2026-12-14T00:55:00.000Z' },
      validBoundApprove,
    ],
    llmForRole: createMockLlm(posCalls),
    rootDir: path.join(rootDir, 'pos'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(positive.status, 'awaiting_prd_approval');
  assert.equal(positive.nodeTraces.signoff.status, 'passed');
  assert.ok(posCalls.some(c => c.purpose === 'meeting_moderator_converge'));
});

test('direct runAgenticDelivery blocks duplicate challenge consumption across two custom gates while allowing distinct bound challenges', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-b2-dup-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const graph = buildTwoChainedGatesGraph('p-b2-dup');
  const graphHash = hashWorkflowGraph(graph);
  const runId = 'run-b2-dup';
  const workflowVersionId = 'ver-dup-1';

  const gateOneApproval = createBoundGateApproval({
    nodeId: 'gate_one',
    runId,
    challengeId: 'ch-shared-1',
    workflowGraphHash: graphHash,
    workflowVersionId,
    action: 'approve',
  });
  const reusedForGateTwo = createBoundGateApproval({
    nodeId: 'gate_two',
    runId,
    challengeId: 'ch-shared-1',
    workflowGraphHash: graphHash,
    workflowVersionId,
    action: 'approve',
  });

  const dupCalls = [];
  const blockedAtSecond = await runAgenticDelivery({
    projectId: 'p-b2-dup',
    runId,
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: graph,
    workflowVersionId,
    approvedGates: ['gate_one', 'gate_two'],
    gateApprovals: [gateOneApproval, reusedForGateTwo],
    llmForRole: createMockLlm(dupCalls),
    rootDir: path.join(rootDir, 'dup'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(blockedAtSecond.status, 'awaiting_human');
  assert.equal(blockedAtSecond.pendingHumanNodeId, 'gate_two');
  assert.equal(blockedAtSecond.nodeTraces.gate_one.status, 'passed');
  assert.equal(blockedAtSecond.nodeTraces.gate_two.status, 'awaiting_approval');
  assert.equal(dupCalls.length, 0, 'Reused challengeId must not bypass gate_two or invoke downstream');

  const distinctGateTwo = createBoundGateApproval({
    nodeId: 'gate_two',
    runId,
    challengeId: 'ch-distinct-2',
    workflowGraphHash: graphHash,
    workflowVersionId,
    action: 'approve',
  });
  const okCalls = [];
  const passedBoth = await runAgenticDelivery({
    projectId: 'p-b2-dup',
    runId,
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: graph,
    workflowVersionId,
    requirePrdApproval: true,
    approvedGates: ['gate_one', 'gate_two'],
    gateApprovals: [gateOneApproval, distinctGateTwo],
    llmForRole: createMockLlm(okCalls),
    rootDir: path.join(rootDir, 'distinct'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(passedBoth.status, 'awaiting_prd_approval');
  assert.equal(passedBoth.nodeTraces.gate_one.status, 'passed');
  assert.equal(passedBoth.nodeTraces.gate_two.status, 'passed');
  assert.ok(okCalls.some(c => c.purpose === 'meeting_moderator_converge'));
});

test('legacy built-in checkpoints without gateApprovals remain resumable while custom gates always require bound approvals', () => {
  const defaultGraph = createDefaultWorkflowGraphDraft({ projectId: 'p-legacy' });
  const legacyCp = {
    requirements: 'Legacy baseline',
    workflowTemplate: 'standard',
    workflowGraph: defaultGraph,
    approvedGates: ['intake', 'meeting', 'spec'],
    greenfieldSnapshot: { intakeHash: 'h1' },
  };
  const resumeTask = buildCheckpointResumeTask('p-legacy', 'run-legacy', legacyCp, {
    requirements: legacyCp.requirements,
    approvedGates: legacyCp.approvedGates,
    greenfieldSnapshot: legacyCp.greenfieldSnapshot,
  });
  assert.equal(resumeTask.gateApprovals, null);
  assert.equal(resumeTask.resumeFrom.runId, 'run-legacy');

  const resolvedLegacy = resolveEffectiveApprovedGates({
    approvedGates: resumeTask.approvedGates,
    gateApprovals: resumeTask.gateApprovals,
    workflowGraph: defaultGraph,
    workflowVersionId: null,
    runId: 'run-legacy',
  });
  assert.deepEqual(resolvedLegacy.validGates, ['intake', 'meeting', 'spec']);
  assert.deepEqual(resolvedLegacy.rejectedGates, []);

  // Even without gateApprovals or workflowVersionId, a custom human_gate cannot pass on a bare string
  const customGraph = buildSignoffGraph('p-legacy-custom');
  const resolvedCustom = resolveEffectiveApprovedGates({
    approvedGates: ['intake', 'signoff'],
    gateApprovals: null,
    workflowGraph: customGraph,
    workflowVersionId: null,
    runId: 'run-legacy',
  });
  assert.deepEqual(resolvedCustom.validGates, ['intake']);
  assert.deepEqual(resolvedCustom.rejectedGates, ['signoff']);
});

test('service E2E preserves approved custom gates across PRD revise and approve, blocks cross-gate challenge replay, and completes multi-gate workflow', async t => {
  const calls = [];
  const { store, project, service } = await createServiceHarness(t, calls);
  const graph = buildMultiStageGatesGraph(project.id, { withMeeting: true, withPrdGate: true });

  const started = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-e2e-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard', requirePrdApproval: true },
  });

  // 1. Pauses at first custom gate biz_signoff
  const atBiz = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atBiz.status, 'awaiting_human');
  assert.equal(atBiz.pendingHumanNodeId, 'biz_signoff');
  const bizChallengeId = atBiz.pendingGateChallenge?.challengeId;
  assert.ok(bizChallengeId);
  assert.equal(calls.length, 0);

  // Wrong challengeId must be rejected
  await assert.rejects(
    service.approveNodeGate(project.id, started.id, { nodeId: 'biz_signoff', action: 'approve', challengeId: 'wrong-ch' }),
    { status: 409 },
  );
  assert.equal(calls.length, 0);

  // 2. Approve biz_signoff -> advances to PRD approval gate
  await service.approveNodeGate(
    project.id,
    started.id,
    { nodeId: 'biz_signoff', action: 'approve', challengeId: bizChallengeId, feedback: '立项通过' },
    { displayName: '业务负责人' },
  );
  const atPrdRound1 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atPrdRound1.status, 'awaiting_prd_approval');
  assert.equal(atPrdRound1.nodeTraces.biz_signoff.status, 'passed');
  const prdChallenge1 = atPrdRound1.prdApproval?.challengeId;
  assert.ok(prdChallenge1);

  // 3. Revise PRD -> biz_signoff must stay approved (no re-pause!) and meeting runs round 2
  await service.approvePrd(
    project.id,
    started.id,
    { action: 'revise', feedback: '补充性能指标说明', challengeId: prdChallenge1 },
    { displayName: 'Product Owner' },
  );
  const atPrdRound2 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atPrdRound2.status, 'awaiting_prd_approval');
  assert.equal(atPrdRound2.prdApproval.round, 2);
  assert.equal(atPrdRound2.nodeTraces.biz_signoff.status, 'passed');
  const prdChallenge2 = atPrdRound2.prdApproval?.challengeId;
  assert.ok(prdChallenge2 && prdChallenge2 !== prdChallenge1);

  // Replaying round-1 PRD challengeId must fail 409
  await assert.rejects(
    service.approvePrd(project.id, started.id, { action: 'approve', challengeId: prdChallenge1 }),
    { status: 409 },
  );

  // 4. Approve PRD round 2 -> biz_signoff stays approved, spec runs, pauses at second custom gate arch_signoff
  await service.approvePrd(
    project.id,
    started.id,
    { action: 'approve', note: 'PRD 确认通过', challengeId: prdChallenge2 },
    { displayName: 'Product Owner' },
  );
  const atArch = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atArch.status, 'awaiting_human');
  assert.equal(atArch.pendingHumanNodeId, 'arch_signoff');
  assert.equal(atArch.nodeTraces.biz_signoff.status, 'passed');
  assert.equal(atArch.nodeTraces.meeting.status, 'passed');
  assert.equal(atArch.nodeTraces.spec.status, 'passed');
  assert.equal(atArch.nodeTraces.arch_signoff.status, 'awaiting_approval');
  assert.equal(atArch.nodeTraces.planning.status, 'pending');
  const archChallengeId = atArch.pendingGateChallenge?.challengeId;
  assert.ok(archChallengeId && archChallengeId !== bizChallengeId && archChallengeId !== prdChallenge2);

  // 5. Replaying prior gate / PRD tokens cannot bypass arch_signoff
  const callsBeforeReplay = calls.length;
  for (const replay of [
    { nodeId: 'biz_signoff', action: 'approve', challengeId: bizChallengeId },
    { nodeId: 'arch_signoff', action: 'approve', challengeId: bizChallengeId },
    { action: 'approve', challengeId: bizChallengeId },
    { nodeId: 'arch_signoff', action: 'approve', challengeId: prdChallenge2 },
  ]) {
    await assert.rejects(service.approveNodeGate(project.id, started.id, replay), { status: 409 });
  }
  await assert.rejects(service.resumeFromCheckpoint(project.id, started.id), { status: 409 });
  assert.equal(calls.length, callsBeforeReplay, 'Replayed tokens must not trigger downstream calls');

  // 6. Approve arch_signoff with its own challenge -> completes pipeline
  await service.approveNodeGate(
    project.id,
    started.id,
    { nodeId: 'arch_signoff', action: 'approve', challengeId: archChallengeId, feedback: '架构通过' },
    { displayName: '架构师' },
  );
  const finished = await waitForSettledRun(store, project.id, started.id);
  assert.equal(finished.automaticDelivery.phase, 'quality_gate');
  for (const id of ['intake', 'biz_signoff', 'meeting', 'spec', 'arch_signoff', 'planning', 'design_review', 'coding', 'api_test', 'review']) {
    assert.equal(finished.nodeTraces[id].status, 'passed', `Expected ${id} to be passed`);
  }
});

test('service restart recovery preserves awaiting gate state, post-gate approval, and post-PRD approval with upstream custom gate', async t => {
  const calls = [];
  let failOnSpecOnce = false;
  const { project, store, service, reopen } = await createServiceHarness(t, calls, {
    onCall({ purpose }) {
      if (purpose === 'design_spec' && failOnSpecOnce) {
        failOnSpecOnce = false;
        throw new Error('simulated crash during spec');
      }
    },
  });
  const graph = buildMultiStageGatesGraph(project.id, { withMeeting: true, withPrdGate: true });

  const started = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-restart-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard', requirePrdApproval: true },
  });
  const atBiz = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atBiz.status, 'awaiting_human');
  const bizChallengeId = atBiz.pendingGateChallenge.challengeId;

  // Restart #1: while awaiting biz_signoff
  await service.shutdown();
  store.close?.();
  const restarted1 = await reopen(({ purpose }) => {
    if (purpose === 'design_spec' && failOnSpecOnce) {
      failOnSpecOnce = false;
      throw new Error('simulated crash during spec');
    }
  });
  const runAfterRestart1 = restarted1.store.getRun(project.id, started.id).run;
  assert.equal(runAfterRestart1.status, 'awaiting_human');
  assert.equal(runAfterRestart1.pendingHumanNodeId, 'biz_signoff');
  await assert.rejects(restarted1.service.resumeFromCheckpoint(project.id, started.id), { status: 409 });

  // Approve biz_signoff after restart -> advances to PRD approval
  await restarted1.service.approveNodeGate(project.id, started.id, {
    nodeId: 'biz_signoff',
    action: 'approve',
    challengeId: bizChallengeId,
  });
  const atPrd = await waitForSettledRun(restarted1.store, project.id, started.id);
  assert.equal(atPrd.status, 'awaiting_prd_approval');
  assert.equal(atPrd.nodeTraces.biz_signoff.status, 'passed');

  // Approve PRD, but crash during spec so run is interrupted right after PRD approval
  failOnSpecOnce = true;
  await restarted1.service.approvePrd(project.id, started.id, {
    action: 'approve',
    challengeId: atPrd.prdApproval.challengeId,
  });
  const failedAtSpec = await waitForSettledRun(restarted1.store, project.id, started.id);
  assert.equal(failedAtSpec.status, 'failed');
  assert.equal(failedAtSpec.nodeTraces.spec.status, 'failed');

  // Simulate process restart while run was marked running (service.init() marks it interrupted)
  const storedBeforeRestart2 = restarted1.store.getRun(project.id, started.id);
  storedBeforeRestart2.run.status = 'running';
  storedBeforeRestart2.run.automaticDelivery.status = 'running';
  await restarted1.store.save(storedBeforeRestart2.project);
  await restarted1.service.shutdown();
  restarted1.store.close?.();

  const restarted2 = await reopen(null);
  const interruptedRun = restarted2.store.getRun(project.id, started.id).run;
  assert.equal(interruptedRun.status, 'failed');
  assert.equal(interruptedRun.automaticDelivery.status, 'interrupted');

  const callsBeforeResume = calls.length;
  await restarted2.service.resumeFromCheckpoint(project.id, started.id);
  const atArch = await waitForSettledRun(restarted2.store, project.id, started.id);

  assert.equal(atArch.status, 'awaiting_human');
  assert.equal(atArch.pendingHumanNodeId, 'arch_signoff');
  assert.equal(atArch.nodeTraces.biz_signoff.status, 'passed');
  assert.equal(atArch.nodeTraces.meeting.status, 'passed');
  assert.equal(atArch.nodeTraces.spec.status, 'passed');
  assert.equal(calls.slice(callsBeforeResume).some(c => c.purpose.startsWith('meeting_')), false, 'Meeting must not re-run after PRD approval restart');
  assert.ok(calls.slice(callsBeforeResume).some(c => c.purpose === 'design_spec'), 'Spec must resume after restart');
});

test('service rollback retains upstream custom gate, invalidates downstream gate approvals, supports pre-release revise, and persists reject cleanly', async t => {
  const calls = [];
  let failPlanningOnce = true;
  const { dataDir, store, project, service } = await createServiceHarness(t, calls, {
    onCall({ purpose }) {
      if (purpose === 'pm_task_plan' && failPlanningOnce) {
        failPlanningOnce = false;
        throw new Error('simulated planning failure');
      }
    },
  });
  const graph = buildMultiStageGatesGraph(project.id, { withMeeting: false, withPrdGate: false });
  graph.nodes.push(makeHumanGateNode('release_signoff', '发版前审批', ['review']));
  graph.nodes.find(n => n.id === 'release').dependsOn = ['release_signoff'];

  const started = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-rb-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
  });

  // Approve biz_signoff -> runs spec -> pauses at arch_signoff
  const atBiz = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atBiz.pendingHumanNodeId, 'biz_signoff');
  await service.approveNodeGate(project.id, started.id, {
    nodeId: 'biz_signoff',
    action: 'approve',
    challengeId: atBiz.pendingGateChallenge.challengeId,
  });
  const atArch1 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atArch1.pendingHumanNodeId, 'arch_signoff');
  const firstArchChallenge = atArch1.pendingGateChallenge.challengeId;

  // Approve arch_signoff -> planning fails once
  await service.approveNodeGate(project.id, started.id, {
    nodeId: 'arch_signoff',
    action: 'approve',
    challengeId: firstArchChallenge,
  });
  const failedAtPlanning = await waitForSettledRun(store, project.id, started.id);
  assert.equal(failedAtPlanning.status, 'failed');
  assert.equal(failedAtPlanning.automaticDelivery.phase, 'planning');

  // Rollback to spec: upstream biz_signoff stays approved, downstream arch_signoff MUST pause again with new challenge
  await service.retryStageNode(project.id, started.id, { nodeId: 'spec', feedback: '细化设计规格' });
  const atArch2 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atArch2.status, 'awaiting_human');
  assert.equal(atArch2.pendingHumanNodeId, 'arch_signoff');
  assert.equal(atArch2.nodeTraces.biz_signoff.status, 'passed');
  const secondArchChallenge = atArch2.pendingGateChallenge.challengeId;
  assert.ok(secondArchChallenge && secondArchChallenge !== firstArchChallenge);

  // Old arch_signoff challengeId must be rejected 409
  await assert.rejects(
    service.approveNodeGate(project.id, started.id, { nodeId: 'arch_signoff', action: 'approve', challengeId: firstArchChallenge }),
    { status: 409 },
  );

  // Approve arch_signoff with new challenge -> advances to release_signoff
  await service.approveNodeGate(project.id, started.id, {
    nodeId: 'arch_signoff',
    action: 'approve',
    challengeId: secondArchChallenge,
  });
  const atReleaseGate1 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atReleaseGate1.status, 'awaiting_human');
  assert.equal(atReleaseGate1.pendingHumanNodeId, 'release_signoff');

  // Revising pre-release custom gate must preserve frozen review without re-running coding/api_test/review
  const callsBeforeReleaseRevise = calls.length;
  await service.approveNodeGate(project.id, started.id, {
    nodeId: 'release_signoff',
    action: 'revise',
    feedback: '复核发布说明',
    challengeId: atReleaseGate1.pendingGateChallenge.challengeId,
  });
  const atReleaseGate2 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atReleaseGate2.status, 'awaiting_human');
  assert.equal(atReleaseGate2.pendingHumanNodeId, 'release_signoff');
  assert.equal(calls.length, callsBeforeReleaseRevise, 'Pre-release gate revise must keep accepted review stage');

  // Rejecting release_signoff persists bound reject entry and blocks any subsequent approval or resume
  const stopped = await service.approveNodeGate(project.id, started.id, {
    nodeId: 'release_signoff',
    action: 'reject',
    feedback: '暂缓发布',
    challengeId: atReleaseGate2.pendingGateChallenge.challengeId,
  });
  assert.equal(stopped.automaticDelivery.status, 'stopped');
  const lastApprovalRecord = stopped.gateApprovals.findLast(item => item.nodeId === 'release_signoff');
  assert.equal(lastApprovalRecord?.action, 'reject');
  assert.equal(lastApprovalRecord?.runId, started.id);
  const cpRaw = JSON.parse(await readFile(path.join(dataDir, 'agentic-deliveries', started.id, 'greenfield-gate-checkpoint.json'), 'utf8'));
  assert.equal(cpRaw.consumedAction, 'reject');
  assert.equal(cpRaw.approvedGates.includes('release_signoff'), false);
  await assert.rejects(service.approveNodeGate(project.id, started.id, { nodeId: 'release_signoff', action: 'approve' }), { status: 409 });
  await assert.rejects(service.resumeFromCheckpoint(project.id, started.id), { status: 409 });
});
