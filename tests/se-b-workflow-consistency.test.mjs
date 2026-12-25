import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import {
  hashWorkflowGraph,
  normalizeWorkflowGraphDraft,
  validateWorkflowGraph,
} from '../lib/agentic/workflow-validator.mjs';
import { createBoundGateApproval } from '../lib/agentic/delivery/approval-guard.mjs';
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

function createMockLlm(calls) {
  return role => ({
    async chat({ purpose }) {
      calls.push({ role, purpose });
      const receipt = {
        role, purpose, model: 'mock-se-b', finishReason: 'stop',
        inputTokens: 16, outputTokens: 12, usageKnown: true, durationMs: 1, error: null,
      };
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
      if (role === 'coding') {
        const appSource = 'export async function createApp(){ return { async handle(){ return { status: 200, headers: { "content-type": "text/html" }, body: "<main>ok</main>" }; }, close(){} }; }\n';
        if (purpose.startsWith('coding_layer_')) {
          return writeFallbackPage(receipt, appSource, '<main>ok</main>');
        }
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

function buildBusinessSignoffGraph(projectId = 'proj-signoff') {
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'greenfield' });
  graph.nodes.splice(1, 0, {
    id: 'business_signoff',
    kind: 'human_gate',
    title: '业务立项审批',
    enabled: true,
    assignedRole: 'product',
    requireHumanApproval: true,
    dependsOn: ['intake'],
    writePaths: [],
    maxRetries: 1,
  });
  graph.nodes.find(n => n.id === 'meeting').dependsOn = ['business_signoff'];
  return graph;
}

async function waitForSettledRun(store, projectId, runId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { run } = store.getRun(projectId, runId);
    if (run.status !== 'running') return run;
    await delay(40);
  }
  const { run } = store.getRun(projectId, runId);
  assert.fail(`Timed out waiting for run to settle; status=${run.status}, phase=${run.automaticDelivery?.phase}`);
}

async function createServiceHarness(t, calls) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'se-b-svc-'));
  const store = new ProjectStore(dataDir);
  await store.init();
  const project = await store.create({
    name: 'SE-B 审批流测试',
    source: { filename: 'req.md', content: '实现 GET / 返回 200 ok 的极简欢迎页。' },
  });
  const service = createAgenticDeliveryService({
    store,
    dataDir,
    llmForRole: createMockLlm(calls),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  t.after(async () => {
    await service.shutdown();
    store.close?.();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { dataDir, store, project, service };
}

test('validator and compiler preserve standard, fast, source-baseline, strict-gates, and valid custom human-gate graphs', () => {
  // 1. Standard 10-step
  const standard = createDefaultWorkflowGraphDraft({ projectId: 'p-std' });
  const stdRes = validateWorkflowGraph(standard);
  assert.equal(stdRes.valid, true);
  assert.deepEqual(stdRes.executionPlan.preCodingOrder, ['intake', 'meeting', 'spec', 'planning', 'design_review']);
  assert.deepEqual(stdRes.executionPlan.executionOrder, ['coding', 'acceptance', 'release']);
  assert.deepEqual(stdRes.executionPlan.acceptanceSegment.orderedNodeIds, ['api_test', 'e2e_test', 'review']);

  // 2. Fast preset (optional pre-coding disabled, chained or bypassed)
  const fast = structuredClone(standard);
  for (const id of ['meeting', 'planning', 'design_review']) {
    fast.nodes.find(n => n.id === id).enabled = false;
  }
  assert.equal(validateWorkflowGraph(fast).valid, true);

  const fastBypass = structuredClone(fast);
  fastBypass.nodes.find(n => n.id === 'spec').dependsOn = ['intake'];
  fastBypass.nodes.find(n => n.id === 'coding').dependsOn = ['spec'];
  assert.equal(validateWorkflowGraph(fastBypass).valid, true);

  // 3. Source-baseline preset survives normalizeWorkflowGraphDraft
  const sourceDraft = structuredClone(standard);
  sourceDraft.meetingMode = 'source';
  const normalizedSource = normalizeWorkflowGraphDraft(sourceDraft, 'p-src');
  assert.equal(normalizedSource.meetingMode, 'source');
  assert.equal(validateWorkflowGraph(normalizedSource).valid, true);

  // 4. Custom human_gate in all three supported slots
  const withGates = buildBusinessSignoffGraph('p-gates');
  withGates.nodes.push({
    id: 'code_signoff',
    kind: 'human_gate',
    title: '编码提测审批',
    enabled: true,
    assignedRole: 'review',
    requireHumanApproval: true,
    dependsOn: ['coding'],
    writePaths: [],
    maxRetries: 1,
  });
  withGates.nodes.find(n => n.id === 'api_test').dependsOn = ['code_signoff'];
  withGates.nodes.push({
    id: 'release_signoff',
    kind: 'human_gate',
    title: '发版放行审批',
    enabled: true,
    assignedRole: 'review',
    requireHumanApproval: true,
    dependsOn: ['review'],
    writePaths: [],
    maxRetries: 1,
  });
  withGates.nodes.find(n => n.id === 'release').dependsOn = ['release_signoff'];
  const gatesRes = validateWorkflowGraph(withGates);
  assert.equal(gatesRes.valid, true, JSON.stringify(gatesRes.issues));
  assert.deepEqual(gatesRes.executionPlan.preCodingOrder, ['intake', 'business_signoff', 'meeting', 'spec', 'planning', 'design_review']);
  assert.deepEqual(gatesRes.executionPlan.executionOrder, ['coding', 'code_signoff', 'acceptance', 'release_signoff', 'release']);
});

test('validator and pre-start gate reject invalid orders, unexecutable custom nodes, role substitution, and mid-acceptance gates', async t => {
  const calls = [];
  const { project, service } = await createServiceHarness(t, calls);

  // Case 1: spec before enabled meeting
  const specBeforeMeeting = createDefaultWorkflowGraphDraft({ projectId: project.id });
  specBeforeMeeting.nodes.find(n => n.id === 'spec').dependsOn = ['intake'];
  specBeforeMeeting.nodes.find(n => n.id === 'meeting').dependsOn = ['spec'];
  specBeforeMeeting.nodes.find(n => n.id === 'planning').dependsOn = ['meeting'];
  const r1 = validateWorkflowGraph(specBeforeMeeting);
  assert.equal(r1.valid, false);
  assert.ok(r1.issues.some(i => i.level === 'error' && i.nodeId === 'spec' && /meeting/u.test(i.message)));

  // Case 2: reversed acceptance review -> e2e_test -> api_test
  const reversedAcc = createDefaultWorkflowGraphDraft({ projectId: project.id });
  reversedAcc.nodes.find(n => n.id === 'review').dependsOn = ['coding'];
  reversedAcc.nodes.find(n => n.id === 'e2e_test').dependsOn = ['review'];
  reversedAcc.nodes.find(n => n.id === 'api_test').dependsOn = ['e2e_test'];
  reversedAcc.nodes.find(n => n.id === 'release').dependsOn = ['api_test'];
  const r2 = validateWorkflowGraph(reversedAcc);
  assert.equal(r2.valid, false);
  assert.ok(r2.issues.some(i => i.level === 'error' && ['e2e_test', 'review'].includes(i.nodeId)));

  // Case 3: parallel acceptance api_test || e2e_test || review
  const parallelAcc = createDefaultWorkflowGraphDraft({ projectId: project.id });
  parallelAcc.nodes.find(n => n.id === 'e2e_test').dependsOn = ['coding'];
  parallelAcc.nodes.find(n => n.id === 'review').dependsOn = ['coding'];
  parallelAcc.nodes.find(n => n.id === 'release').dependsOn = ['api_test', 'e2e_test', 'review'];
  assert.equal(validateWorkflowGraph(parallelAcc).valid, false);

  // Case 4: custom human_gate inserted inside shared acceptance segment (api_test -> mid_gate -> e2e_test)
  const midAccGate = createDefaultWorkflowGraphDraft({ projectId: project.id });
  midAccGate.nodes.push({
    id: 'mid_gate',
    kind: 'human_gate',
    title: '验收中段审批',
    enabled: true,
    assignedRole: 'review',
    requireHumanApproval: true,
    dependsOn: ['api_test'],
    writePaths: [],
    maxRetries: 1,
  });
  midAccGate.nodes.find(n => n.id === 'e2e_test').dependsOn = ['mid_gate'];
  const r4 = validateWorkflowGraph(midAccGate);
  assert.equal(r4.valid, false);
  assert.ok(r4.issues.some(i => i.level === 'error' && i.nodeId === 'mid_gate' && /共享验收编排段/u.test(i.message)));

  // Case 5: unexecutable custom task & custom checkpoint
  const customTask = createDefaultWorkflowGraphDraft({ projectId: project.id });
  customTask.nodes.push({
    id: 'security_scan',
    kind: 'task',
    title: '自定义安全扫描',
    enabled: true,
    assignedRole: 'testing',
    requireHumanApproval: false,
    dependsOn: ['spec'],
    writePaths: [],
    maxRetries: 1,
  });
  customTask.nodes.find(n => n.id === 'planning').dependsOn = ['security_scan'];
  const r5 = validateWorkflowGraph(customTask);
  assert.equal(r5.valid, false);
  assert.ok(r5.issues.some(i => i.level === 'error' && i.nodeId === 'security_scan' && /不支持执行自定义/u.test(i.message)));

  // Case 6: built-in role substitution (coding -> product)
  const roleSwap = createDefaultWorkflowGraphDraft({ projectId: project.id });
  roleSwap.nodes.find(n => n.id === 'coding').assignedRole = 'product';
  const r6 = validateWorkflowGraph(roleSwap);
  assert.equal(r6.valid, false);
  assert.ok(r6.issues.some(i => i.level === 'error' && i.nodeId === 'coding' && /不支持替换/u.test(i.message)));

  // Case 7: custom human_gate with requireHumanApproval=false
  const emptyGate = buildBusinessSignoffGraph(project.id);
  emptyGate.nodes.find(n => n.id === 'business_signoff').requireHumanApproval = false;
  assert.equal(validateWorkflowGraph(emptyGate).valid, false);

  // Verify service.start rejects invalid graphs with 422 before creating runs or calling any model
  for (const badGraph of [specBeforeMeeting, reversedAcc, midAccGate, customTask, roleSwap]) {
    await assert.rejects(
      service.start(project.id, {
        workflowGraph: badGraph,
        automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
      }),
      err => err.status === 422 && /工作流图静态校验未通过/u.test(err.message),
    );
  }
  assert.equal(calls.length, 0, 'No model calls may occur for rejected workflow graphs');
});

test('greenfield business_signoff human_gate pauses with trace, blocks duplicate/cross-version reuse, and resumes on original graph', async t => {
  const calls = [];
  const { store, project, service } = await createServiceHarness(t, calls);
  const graph = buildBusinessSignoffGraph(project.id);

  const started = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
  });
  const paused = await waitForSettledRun(store, project.id, started.id);

  assert.equal(paused.status, 'awaiting_human');
  assert.equal(paused.pendingHumanNodeId, 'business_signoff');
  assert.equal(paused.nodeTraces.intake.status, 'passed');
  assert.equal(paused.nodeTraces.business_signoff.status, 'awaiting_approval');
  assert.equal(paused.nodeTraces.business_signoff.mode, 'human_gate');
  assert.equal(paused.nodeTraces.business_signoff.title, '业务立项审批');
  assert.equal(paused.nodeTraces.meeting.status, 'pending');
  assert.equal(calls.length, 0, 'Must stop at business_signoff with 0 model calls before approval');

  // Cannot bypass human gate using resumeFromCheckpoint
  await assert.rejects(service.resumeFromCheckpoint(project.id, started.id), { status: 409 });
  assert.equal(calls.length, 0);

  // Cannot approve if workflow version changed (cross-version reuse)
  const storedRun = store.getRun(project.id, started.id).run;
  storedRun.workflowVersionId = 'ver-2';
  await assert.rejects(
    service.approveNodeGate(project.id, started.id, { nodeId: 'business_signoff', action: 'approve' }),
    err => err.status === 409 && /换版本复用/u.test(err.message),
  );
  assert.equal(calls.length, 0);
  storedRun.workflowVersionId = 'ver-1';

  // Concurrent duplicate approval: exactly one succeeds, the other fails 409
  const [firstAttempt, secondAttempt] = await Promise.allSettled([
    service.approveNodeGate(project.id, started.id, { nodeId: 'business_signoff', action: 'approve', feedback: '同意立项' }, { displayName: '业务负责人' }),
    service.approveNodeGate(project.id, started.id, { nodeId: 'business_signoff', action: 'approve', feedback: '重复提交' }, { displayName: '业务负责人' }),
  ]);
  const fulfilled = [firstAttempt, secondAttempt].filter(r => r.status === 'fulfilled');
  const rejected = [firstAttempt, secondAttempt].filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'Exactly one concurrent approval may succeed');
  assert.equal(rejected.length, 1, 'Concurrent duplicate approval must be rejected');
  assert.equal(rejected[0].reason.status, 409);

  const settled = await waitForSettledRun(store, project.id, started.id);
  // Note: runBrowser=false intentionally fails quality_gate after full pipeline execution; verify every stage executed cleanly
  assert.equal(settled.phase ?? settled.automaticDelivery?.phase, 'quality_gate');
  assert.equal(settled.nodeTraces.intake.status, 'passed');
  assert.equal(settled.nodeTraces.business_signoff.status, 'passed');
  assert.equal(settled.nodeTraces.meeting.status, 'passed');
  assert.equal(settled.nodeTraces.spec.status, 'passed');
  assert.equal(settled.nodeTraces.planning.status, 'passed');
  assert.equal(settled.nodeTraces.design_review.status, 'passed');
  assert.equal(settled.nodeTraces.coding.status, 'passed');
  assert.equal(settled.nodeTraces.api_test.status, 'passed');
  assert.equal(settled.nodeTraces.e2e_test.status, 'skipped');
  assert.equal(settled.nodeTraces.review.status, 'passed');
  assert.ok(calls.some(c => c.purpose === 'meeting_moderator_converge'), 'Meeting must run after business_signoff approval');

  // Replaying approval after consumption must fail 409
  await assert.rejects(
    service.approveNodeGate(project.id, started.id, { nodeId: 'business_signoff', action: 'approve' }),
    { status: 409 },
  );
});

test('rejecting business_signoff stops cleanly with 0 model calls and blocks later approval or resume', async t => {
  const calls = [];
  const { store, project, service } = await createServiceHarness(t, calls);
  const graph = buildBusinessSignoffGraph(project.id);

  const started = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-rej-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
  });
  const paused = await waitForSettledRun(store, project.id, started.id);
  assert.equal(paused.status, 'awaiting_human');
  assert.equal(calls.length, 0);

  const stopped = await service.approveNodeGate(
    project.id,
    started.id,
    { nodeId: 'business_signoff', action: 'reject', feedback: '暂不立项' },
    { displayName: '审批人' },
  );
  assert.equal(stopped.automaticDelivery.status, 'stopped');
  assert.equal(stopped.pendingHumanNodeId, null);
  assert.equal(stopped.nodeTraces.business_signoff.status, 'failed');
  assert.equal(calls.length, 0, 'Rejecting business_signoff must incur 0 model calls');

  await assert.rejects(
    service.approveNodeGate(project.id, started.id, { nodeId: 'business_signoff', action: 'approve' }),
    { status: 409 },
  );
  await assert.rejects(
    service.resumeFromCheckpoint(project.id, started.id),
    { status: 409 },
  );
  assert.equal(calls.length, 0);
});

test('direct runAgenticDelivery rejects cross-version resume and ignores approvals bound to another workflow version', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-b-xver-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const calls = [];
  const graphV1 = buildBusinessSignoffGraph('p-xver');
  const graphV2 = structuredClone(graphV1);
  graphV2.nodes.find(n => n.id === 'business_signoff').title = '业务立项审批 v2';
  const hashV1 = hashWorkflowGraph(graphV1);

  const pausedV1 = await runAgenticDelivery({
    projectId: 'p-xver',
    runId: 'run-v1',
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: graphV1,
    workflowVersionId: 'ver-1',
    llmForRole: createMockLlm(calls),
    rootDir,
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(pausedV1.status, 'awaiting_human');
  assert.equal(pausedV1.pendingHumanNodeId, 'business_signoff');
  assert.equal(calls.length, 0);

  // Attempt 1: reuse V1 snapshot on V2 graph -> rejected before any LLM call
  const badResume = await runAgenticDelivery({
    projectId: 'p-xver',
    runId: 'run-v2-resume',
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: graphV2,
    workflowVersionId: 'ver-2',
    approvedGates: ['business_signoff'],
    resumeFrom: {
      mode: 'resume_greenfield_gate',
      workflowGraphHash: hashV1,
      workflowVersionId: 'ver-1',
      greenfieldSnapshot: pausedV1.greenfieldSnapshot,
      priorNodeTraces: pausedV1.nodeTraces,
      priorArtifacts: pausedV1.artifacts,
    },
    llmForRole: createMockLlm(calls),
    rootDir,
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(badResume.status, 'failed');
  assert.match(badResume.error, /换版本复用/u);
  assert.equal(calls.length, 0);

  // Attempt 2: pass V1 bound gateApprovals into a fresh V2 run -> must NOT bypass gate!
  const v1Approval = createBoundGateApproval({
    nodeId: 'business_signoff',
    runId: 'run-v1',
    workflowGraphHash: hashV1,
    workflowVersionId: 'ver-1',
    actor: 'Owner',
    action: 'approve',
  });
  const freshV2 = await runAgenticDelivery({
    projectId: 'p-xver',
    runId: 'run-v2-fresh',
    requirements: 'Build minimal GET / ok page.',
    workflowGraph: graphV2,
    workflowVersionId: 'ver-2',
    approvedGates: ['business_signoff'],
    gateApprovals: [v1Approval],
    llmForRole: createMockLlm(calls),
    rootDir,
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(freshV2.status, 'awaiting_human');
  assert.equal(freshV2.pendingHumanNodeId, 'business_signoff');
  assert.equal(calls.length, 0, 'V1 approval must not bypass V2 human gate');
});

test('disabling or omitting planning never causes planRevision null-pointer crashes and preserves fast mode', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'se-b-fast-plan-'));
  t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // Case A: fast preset with meeting/planning/design_review disabled
  const fastGraph = createDefaultWorkflowGraphDraft({ projectId: 'p-fast' });
  for (const id of ['meeting', 'planning', 'design_review']) {
    fastGraph.nodes.find(n => n.id === id).enabled = false;
  }
  const fastCalls = [];
  const fastRes = await runAgenticDelivery({
    projectId: 'p-fast',
    requirements: 'Build minimal GET / ok page.',
    workflowTemplate: 'fast',
    workflowGraph: fastGraph,
    llmForRole: createMockLlm(fastCalls),
    rootDir: path.join(rootDir, 'case-a'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(fastRes.phase, 'quality_gate', fastRes.error);
  assert.ok(fastRes.taskPlan?.planRevision, 'Deterministic taskPlan must supply planRevision when planning is disabled');
  assert.equal(fastRes.nodeTraces.planning.status, 'skipped');
  assert.equal(fastRes.nodeTraces.coding.status, 'passed');
  assert.equal(fastCalls.filter(c => c.purpose === 'pm_task_plan').length, 0);

  // Case B: planning completely omitted from graph.nodes + design_review enabled
  const omittedPlanGraph = createDefaultWorkflowGraphDraft({ projectId: 'p-omit' });
  omittedPlanGraph.nodes = omittedPlanGraph.nodes.filter(n => n.id !== 'planning' && n.id !== 'meeting');
  omittedPlanGraph.nodes.find(n => n.id === 'spec').dependsOn = ['intake'];
  omittedPlanGraph.nodes.find(n => n.id === 'design_review').dependsOn = ['spec'];
  omittedPlanGraph.nodes.find(n => n.id === 'coding').dependsOn = ['design_review'];
  assert.equal(validateWorkflowGraph(omittedPlanGraph).valid, true);

  const omitCalls = [];
  const omitRes = await runAgenticDelivery({
    projectId: 'p-omit',
    requirements: 'Build minimal GET / ok page.',
    workflowTemplate: 'standard',
    workflowGraph: omittedPlanGraph,
    llmForRole: createMockLlm(omitCalls),
    rootDir: path.join(rootDir, 'case-b'),
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  assert.equal(omitRes.phase, 'quality_gate', omitRes.error);
  assert.ok(omitRes.taskPlan?.planRevision);
  assert.equal(omitRes.nodeTraces.design_review.status, 'passed');
  assert.equal(omitRes.nodeTraces.coding.status, 'passed');
  assert.equal(omitCalls.filter(c => c.purpose === 'pm_task_plan').length, 0);
});

test('shared acceptance segment honors per-node human gates and traces in api_test -> e2e_test -> review order', async t => {
  const calls = [];
  const { store, project, service } = await createServiceHarness(t, calls);
  const graph = createDefaultWorkflowGraphDraft({ projectId: project.id });
  graph.nodes.find(n => n.id === 'meeting').enabled = false;
  graph.nodes.find(n => n.id === 'design_review').enabled = false;
  graph.nodes.find(n => n.id === 'api_test').requireHumanApproval = true;
  graph.nodes.find(n => n.id === 'review').requireHumanApproval = true;

  const started = await service.start(project.id, {
    workflowGraph: graph,
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'fast' },
  });

  // 1. Stops at api_test before e2e_test and review run
  const atApi = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atApi.status, 'awaiting_human');
  assert.equal(atApi.pendingHumanNodeId, 'api_test');
  assert.equal(atApi.nodeTraces.api_test.status, 'awaiting_approval');
  assert.equal(atApi.nodeTraces.e2e_test.status, 'pending');
  assert.equal(atApi.nodeTraces.review.status, 'pending');
  assert.equal(calls.filter(c => c.role === 'review').length, 0, 'Review must not run before api_test gate approval');

  // 2. Approve api_test -> advances through e2e_test and review, stopping at review gate
  await service.approveNodeGate(project.id, started.id, { nodeId: 'api_test', action: 'approve', feedback: '接口通过' });
  const atReview = await waitForSettledRun(store, project.id, started.id);
  assert.equal(atReview.status, 'awaiting_human');
  assert.equal(atReview.pendingHumanNodeId, 'review');
  assert.equal(atReview.nodeTraces.api_test.status, 'passed');
  assert.equal(atReview.nodeTraces.e2e_test.status, 'skipped');
  assert.equal(atReview.nodeTraces.review.status, 'awaiting_approval');
  assert.equal(atReview.nodeTraces.release.status, 'pending');

  // 3. Approve review -> advances to release
  await service.approveNodeGate(project.id, started.id, { nodeId: 'review', action: 'approve', feedback: '审查放行' });
  const done = await waitForSettledRun(store, project.id, started.id);
  assert.equal(done.nodeTraces.review.status, 'passed');
  assert.equal(done.automaticDelivery.phase, 'quality_gate');
});
