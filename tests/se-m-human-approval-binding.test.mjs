import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { ProjectStore } from '../lib/core/store.mjs';
import { createAgenticDeliveryService } from '../lib/agentic/delivery.mjs';
import { createWorkflowEngine } from '../lib/agentic/workflow-engine.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';
import { writeFallbackPage } from './helpers/coding-fixtures.mjs';

let viteServer = null;

async function loadStudioModule(relPath) {
  if (!viteServer) {
    viteServer = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false, watch: null },
      ssr: { external: ['lucide-react', '@xyflow/react', 'react', 'react-dom'] },
      appType: 'custom',
      logLevel: 'silent',
    });
  }
  return viteServer.ssrLoadModule(path.resolve(process.cwd(), relPath));
}

test.after(async () => {
  if (viteServer) await viteServer.close();
});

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
        role, purpose, model: 'mock-se-m', finishReason: 'stop',
        inputTokens: 12, outputTokens: 10, usageKnown: true, durationMs: 1, error: null,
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

async function waitForSettledRun(store, projectId, runId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { run } = store.getRun(projectId, runId);
    if (run.status !== 'running') return run;
    await delay(40);
  }
  const { run } = store.getRun(projectId, runId);
  assert.fail(`Timed out waiting for run to settle; status=${run.status}, phase=${run.automaticDelivery?.phase}`);
}

async function createControlHarness(t, calls) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'se-m-ctrl-'));
  const store = new ProjectStore(dataDir);
  await store.init();
  const project = await store.create({
    name: 'SE-M 审批版本绑定测试',
    source: { filename: 'req.md', content: '实现 GET / 返回 200 ok 的极简欢迎页。' },
  });
  const llm = createMockLlm(calls);
  const service = createAgenticDeliveryService({
    store,
    dataDir,
    llmForRole: llm,
    useSandbox: false,
    startRuntime: createLocalRuntime(),
    runBrowser: false,
    verifyArchive: false,
    coldStartCheck: false,
  });
  const workflowEngine = createWorkflowEngine({
    store,
    worktreesRoot: path.join(dataDir, 'worktrees'),
    resolveLlm: llm,
    agenticDelivery: service,
  });
  t.after(async () => {
    workflowEngine.shutdown();
    await service.shutdown();
    store.close?.();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return { dataDir, store, project, service, workflowEngine };
}

test('workflowEngine.humanDecision forwards challengeId to approveNodeGate, rejects stale challenge on same node, and accepts current challenge', async t => {
  const calls = [];
  const { store, project, service, workflowEngine } = await createControlHarness(t, calls);
  const graph = buildBusinessSignoffGraph(project.id);

  const started = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-m-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
  });
  const round1 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(round1.status, 'awaiting_human');
  assert.equal(round1.pendingHumanNodeId, 'business_signoff');
  const ch1 = round1.pendingGateChallenge?.challengeId;
  assert.ok(ch1, 'First pause must issue a challengeId');
  assert.equal(calls.length, 0);

  // Revise with valid ch1 -> same node business_signoff pauses again with a brand-new challengeId ch2
  await workflowEngine.humanDecision(
    project.id,
    started.id,
    { nodeId: 'business_signoff', action: 'revise', feedback: '请补充立项背景后再确认', challengeId: ch1 },
    { displayName: '产品负责人' },
  );
  const round2 = await waitForSettledRun(store, project.id, started.id);
  assert.equal(round2.status, 'awaiting_human');
  assert.equal(round2.pendingHumanNodeId, 'business_signoff');
  const ch2 = round2.pendingGateChallenge?.challengeId;
  assert.ok(ch2 && ch2 !== ch1, 'Second pause on same node must issue a distinct challengeId');
  assert.equal(round2.nodeTraces.business_signoff.inputContext?.note, '请补充立项背景后再确认');
  assert.equal(calls.length, 0);

  // Negative: approving with stale ch1 for the same node name must be rejected 409 by approveNodeGate
  await assert.rejects(
    workflowEngine.humanDecision(
      project.id,
      started.id,
      { nodeId: 'business_signoff', action: 'approve', feedback: '旧页面误点同意', challengeId: ch1 },
      { displayName: '产品负责人' },
    ),
    err => err.status === 409 && /审批令牌.*不匹配/u.test(err.message),
  );
  // Negative: rejecting with stale ch1 must also be rejected 409
  await assert.rejects(
    workflowEngine.humanDecision(
      project.id,
      started.id,
      { nodeId: 'business_signoff', action: 'reject', feedback: '旧页面误点驳回', challengeId: ch1 },
      { displayName: '产品负责人' },
    ),
    err => err.status === 409 && /审批令牌.*不匹配/u.test(err.message),
  );
  assert.equal(calls.length, 0, 'Stale challenge rejection must not start downstream stages');

  // Positive: approving with current ch2 succeeds and advances into meeting & downstream stages
  await workflowEngine.humanDecision(
    project.id,
    started.id,
    { nodeId: 'business_signoff', action: 'approve', feedback: '最新立项通过', challengeId: ch2 },
    { displayName: '产品负责人' },
  );
  const settled = await waitForSettledRun(store, project.id, started.id);
  assert.equal(settled.nodeTraces.business_signoff.status, 'passed');
  assert.ok(calls.some(c => c.purpose === 'meeting_moderator_converge'), 'Downstream meeting must run after current challenge approval');
});

test('workflowEngine.humanDecision preserves legacy client compatibility and historical no-challenge checkpoints', async t => {
  const calls = [];
  const { dataDir, store, project, service, workflowEngine } = await createControlHarness(t, calls);
  const graph = buildBusinessSignoffGraph(project.id);

  // Case 1: Legacy client omits challengeId on a run that has pendingGateChallenge -> still accepted
  const runLegacy = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-legacy-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
  });
  const pausedLegacy = await waitForSettledRun(store, project.id, runLegacy.id);
  assert.ok(pausedLegacy.pendingGateChallenge?.challengeId);
  await workflowEngine.humanDecision(
    project.id,
    runLegacy.id,
    { nodeId: 'business_signoff', action: 'approve', feedback: '旧客户端未带令牌' },
    { displayName: '旧客户端' },
  );
  const settledLegacy = await waitForSettledRun(store, project.id, runLegacy.id);
  assert.equal(settledLegacy.nodeTraces.business_signoff.status, 'passed');

  // Case 2: Historical checkpoint without gateChallengeId or run.pendingGateChallenge -> still accepted
  const runHist = await service.start(project.id, {
    workflowGraph: graph,
    workflowVersionId: 'ver-hist-1',
    workflowVersionTag: 'v1.0',
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard' },
  });
  await waitForSettledRun(store, project.id, runHist.id);
  const cpPath = path.join(dataDir, 'agentic-deliveries', runHist.id, 'greenfield-gate-checkpoint.json');
  const cp = JSON.parse(await readFile(cpPath, 'utf8'));
  delete cp.gateChallengeId;
  await writeFile(cpPath, JSON.stringify(cp, null, 2), 'utf8');
  const storedHist = store.getRun(project.id, runHist.id).run;
  delete storedHist.pendingGateChallenge;
  await store.save(store.get(project.id));

  await workflowEngine.humanDecision(
    project.id,
    runHist.id,
    { nodeId: 'business_signoff', action: 'approve', feedback: '历史无 challenge 记录' },
    { displayName: '历史兼容' },
  );
  const settledHist = await waitForSettledRun(store, project.id, runHist.id);
  assert.equal(settledHist.nodeTraces.business_signoff.status, 'passed');
});

test('workflowEngine.humanDecision enforces challengeId and expectedPrdHash on awaiting_prd_approval without breaking legacy calls', async t => {
  const calls = [];
  const { store, project, service, workflowEngine } = await createControlHarness(t, calls);

  const started = await service.start(project.id, {
    automaticDelivery: { modelUsageConfirmed: true, workflowTemplate: 'standard', requirePrdApproval: true },
  });
  const paused = await waitForSettledRun(store, project.id, started.id);
  assert.equal(paused.status, 'awaiting_prd_approval');
  const prdChallengeId = paused.prdApproval?.challengeId;
  const prdHash = paused.prdApproval?.prdHash;
  assert.ok(prdChallengeId, 'PRD approval pause must have challengeId');
  assert.ok(prdHash, 'PRD approval pause must have prdHash');

  // Wrong challengeId rejected 409 (even for reject action)
  await assert.rejects(
    workflowEngine.humanDecision(project.id, started.id, {
      nodeId: 'meeting',
      action: 'approve',
      feedback: '旧令牌同意',
      challengeId: 'stale-prd-challenge',
    }),
    err => err.status === 409 && /PRD.*不匹配/u.test(err.message),
  );
  await assert.rejects(
    workflowEngine.humanDecision(project.id, started.id, {
      nodeId: 'meeting',
      action: 'reject',
      challengeId: 'stale-prd-challenge',
    }),
    err => err.status === 409 && /PRD.*不匹配/u.test(err.message),
  );
  // Wrong expectedPrdHash rejected 409
  await assert.rejects(
    workflowEngine.humanDecision(project.id, started.id, {
      nodeId: 'meeting',
      action: 'approve',
      expectedPrdHash: 'wrong-hash-0000',
    }),
    err => err.status === 409 && /PRD 基线版本已变化/u.test(err.message),
  );

  // Matching challengeId and expectedPrdHash succeeds
  await workflowEngine.humanDecision(project.id, started.id, {
    nodeId: 'meeting',
    action: 'approve',
    feedback: '确认基线',
    challengeId: prdChallengeId,
    expectedPrdHash: prdHash,
  });
  const done = await waitForSettledRun(store, project.id, started.id);
  assert.equal(done.prdApproval?.status, 'approved');
});

test('frontend human-decision helpers bind active challengeId, omit when absent, and rotate draft keys only on new challenge', async () => {
  const { resolveActiveGateChallengeId, buildHumanDecisionPayload, resolvePrdDraftToken } = await loadStudioModule('frontend/studio/useStudioActions.ts');
  const { resolveHumanGateDraftKey } = await loadStudioModule('frontend/studio/ExecutionWorkspace.tsx');

  const runV1 = {
    id: 'run-1',
    pendingHumanNodeId: 'business_signoff',
    pendingGateChallenge: { challengeId: 'ch-round-1', nodeId: 'business_signoff', attemptNumber: 1 },
    nodeTraces: { business_signoff: { nodeId: 'business_signoff', title: '业务立项审批', attempt: 1, status: 'awaiting_approval' } },
    updatedAt: '2026-12-14T01:00:00.000Z',
  };
  const runV1Polled = {
    ...structuredClone(runV1),
    updatedAt: '2026-12-14T01:00:08.000Z',
  };
  const runV2SameNode = {
    ...structuredClone(runV1),
    pendingGateChallenge: { challengeId: 'ch-round-2', nodeId: 'business_signoff', attemptNumber: 1 },
    updatedAt: '2026-12-14T01:01:00.000Z',
  };

  assert.equal(resolveActiveGateChallengeId(runV1, 'business_signoff'), 'ch-round-1');
  assert.equal(resolveActiveGateChallengeId(runV1, 'spec'), undefined, 'Must not bind challenge belonging to a different node');
  assert.deepEqual(
    buildHumanDecisionPayload('business_signoff', 'approve', '同意', 'ch-round-1'),
    { nodeId: 'business_signoff', action: 'approve', feedback: '同意', challengeId: 'ch-round-1' },
  );
  assert.deepEqual(
    buildHumanDecisionPayload('business_signoff', 'approve', '历史批准', null),
    { nodeId: 'business_signoff', action: 'approve', feedback: '历史批准' },
  );

  // Polling same challenge keeps exact same draftKey (draft preserved); new challenge changes draftKey (draft discarded)
  const key1 = resolveHumanGateDraftKey(runV1, null, 'business_signoff');
  const key1AfterPoll = resolveHumanGateDraftKey(runV1Polled, null, 'business_signoff');
  const key2NewChallenge = resolveHumanGateDraftKey(runV2SameNode, null, 'business_signoff');
  assert.equal(key1, key1AfterPoll, 'Polling the same challenge must not change draftKey');
  assert.notEqual(key1, key2NewChallenge, 'New challenge on same node must change draftKey to discard stale draft');

  // Historical run without pendingGateChallenge: stable across polling, rotates on new attempt
  const histRun = { id: 'run-hist', nodeTraces: { spec: { attempt: 1 } } };
  const histRunPoll = { id: 'run-hist', nodeTraces: { spec: { attempt: 1 } }, updatedAt: 'later' };
  const histRunNext = { id: 'run-hist', nodeTraces: { spec: { attempt: 2 } } };
  assert.equal(resolveHumanGateDraftKey(histRun, null, 'spec'), resolveHumanGateDraftKey(histRunPoll, null, 'spec'));
  assert.notEqual(resolveHumanGateDraftKey(histRun, null, 'spec'), resolveHumanGateDraftKey(histRunNext, null, 'spec'));

  // PRD draft token: stable on polling same challenge, rotates on new challenge within same round
  const prdRun1 = { id: 'run-prd', prdApproval: { round: 1, challengeId: 'prd-ch-1', prdHash: 'hash-1' } };
  const prdRun1Poll = { id: 'run-prd', prdApproval: { round: 1, challengeId: 'prd-ch-1', prdHash: 'hash-1' } };
  const prdRun1NewChallenge = { id: 'run-prd', prdApproval: { round: 1, challengeId: 'prd-ch-2', prdHash: 'hash-2' } };
  assert.deepEqual(resolvePrdDraftToken(prdRun1, null), resolvePrdDraftToken(prdRun1Poll, null));
  assert.notEqual(resolvePrdDraftToken(prdRun1, null).token, resolvePrdDraftToken(prdRun1NewChallenge, null).token);
});

test('ExecutionView and HumanGateCard show actual business_signoff title and review content without raw ID or misleading copy', async () => {
  const { ExecutionView, buildHumanGateContext, resolveNodeDisplayName } = await loadStudioModule('frontend/studio/ExecutionWorkspace.tsx');
  const graph = buildBusinessSignoffGraph('proj-ui');
  const project = {
    id: 'proj-ui',
    name: '立项审批测试项目',
    createdAt: '2026-12-14T00:00:00.000Z',
    source: {
      filename: 'business-req.md',
      content: 'REQ-001 建设员工报销审批系统，支持费用录入与主管复核。',
    },
    runs: [],
  };
  const run = {
    id: 'run-ui-1',
    projectId: 'proj-ui',
    status: 'awaiting_human',
    workflowVersionTag: 'v1.0',
    workflowGraph: graph,
    pendingHumanNodeId: 'business_signoff',
    pendingGateChallenge: {
      challengeId: 'ch-signoff-99887766',
      nodeId: 'business_signoff',
      workflowVersionId: 'ver-1',
      workflowVersionTag: 'v1.0',
      attemptNumber: 1,
    },
    currentNodeId: 'business_signoff',
    createdAt: '2026-12-14T00:00:00.000Z',
    nodeTraces: {
      intake: {
        nodeId: 'intake',
        title: '原始需求',
        agentRole: 'gate',
        mode: 'platform_gate',
        attempt: 1,
        status: 'passed',
        summary: '已归档 1 份原始需求文档（共 28 字）。',
      },
      business_signoff: {
        nodeId: 'business_signoff',
        title: '业务立项审批',
        agentRole: '人工审批门禁',
        mode: 'human_gate',
        attempt: 1,
        status: 'awaiting_approval',
        summary: '到达人工审批门禁「业务立项审批」，等待人工确认后继续。',
        inputContext: {
          kind: 'human_gate',
          dependsOn: ['intake'],
          nextNodeId: 'meeting',
          note: '上一轮补充了报销预算上限要求',
        },
      },
      meeting: {
        nodeId: 'meeting',
        title: '需求会议',
        agentRole: 'product',
        mode: 'multi_agent_parallel',
        attempt: 0,
        status: 'pending',
      },
    },
    automaticDelivery: {
      engine: 'agentic',
      status: 'awaiting_human',
      workflowTemplate: 'standard',
      phase: 'awaiting_human',
    },
  };

  assert.equal(resolveNodeDisplayName('business_signoff', run, run.automaticDelivery), '业务立项审批');
  assert.equal(resolveNodeDisplayName('spec', run, run.automaticDelivery), '设计规格');

  const gateCtx = buildHumanGateContext({ nodeId: 'business_signoff', project, run, ad: run.automaticDelivery });
  assert.equal(gateCtx.nodeLabel, '业务立项审批');
  assert.equal(gateCtx.isCustomHumanGate, true);
  assert.equal(gateCtx.challengeId, 'ch-signoff-99887766');
  assert.equal(gateCtx.nextNodeLabel, '需求会议');
  assert.ok(gateCtx.reviewItems.some(item => /business-req\.md/u.test(item.label) && /员工报销审批系统/u.test(item.detail)));
  assert.ok(gateCtx.reviewItems.some(item => /上次修订意见/u.test(item.label) && /报销预算上限/u.test(item.detail)));

  const html = renderToStaticMarkup(
    React.createElement(ExecutionView, {
      view: 'execution',
      pinnedStage: '',
      onStageSelect: () => {},
      onRetryNode: async () => {},
      project,
      run,
      automatic: run.automaticDelivery,
      busy: false,
      onStartDelivery: () => {},
      onHumanDecision: async () => {},
      onRetryArchive: () => {},
      onTogglePreview: () => {},
      onIterate: () => {},
      onPrdDecision: async () => {},
      onToast: () => {},
    }),
  );

  assert.match(html, /请审核业务立项审批/u, 'Banner headline must display actual custom node title');
  assert.match(html, /人工审批：业务立项审批/u, 'Gate card title must display actual custom node title');
  assert.match(html, /data-challenge-id="ch-signoff-99887766"/u, 'Gate card must bind active challengeId');
  assert.match(html, /员工报销审批系统/u, 'Gate card must render real review content from upstream source requirements');
  assert.match(html, /上一轮补充了报销预算上限要求/u, 'Gate card must display prior revision note');
  assert.match(html, /批准并进入需求会议/u, 'Approve CTA must name actual downstream stage');
  assert.match(html, /提交修订意见/u, 'Custom human gate revise CTA must avoid misleading rerun copy');
  assert.doesNotMatch(html, /请审核business_signoff|确认business_signoff结果|提交意见重跑本节点/u);

  // Built-in stage gate keeps standard stage copy and displays stage summary
  const specRun = {
    ...structuredClone(run),
    pendingHumanNodeId: 'spec',
    pendingGateChallenge: { challengeId: 'ch-spec-1', nodeId: 'spec', attemptNumber: 1 },
    nodeTraces: {
      ...structuredClone(run.nodeTraces),
      spec: {
        nodeId: 'spec',
        title: '设计规格生成',
        agentRole: 'spec',
        mode: 'single_agent',
        attempt: 1,
        status: 'awaiting_approval',
        summary: '已生成 3 条 API 与数据模型规格。',
      },
    },
  };
  const specCtx = buildHumanGateContext({ nodeId: 'spec', project, run: specRun, ad: specRun.automaticDelivery });
  assert.equal(specCtx.isCustomHumanGate, false);
  assert.equal(specCtx.heading, '确认设计规格结果');
  assert.equal(specCtx.approveLabel, '批准继续下一节点');
  assert.equal(specCtx.reviseLabel, '提交意见重跑本节点');
  assert.ok(specCtx.reviewItems.some(item => /已生成 3 条 API/u.test(item.detail)));
});
