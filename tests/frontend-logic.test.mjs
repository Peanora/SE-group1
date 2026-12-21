import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'vite';

let viteServer = null;

async function loadFrontendModule(relPath) {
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

test('formatDuration avoids 7m 60s / 60.0s boundary bugs across all edge cases', async () => {
  const { formatDuration } = await loadFrontendModule('frontend/studio/api.ts');
  assert.equal(formatDuration(null), '—');
  assert.equal(formatDuration(undefined), '—');
  assert.equal(formatDuration(-5), '—');
  assert.equal(formatDuration(Number.NaN), '—');
  assert.equal(formatDuration(0), '0 ms');
  assert.equal(formatDuration(450), '450 ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(59_400), '59.4s');
  assert.equal(formatDuration(59_950), '1m');
  assert.equal(formatDuration(60_000), '1m');
  assert.equal(formatDuration(479_400), '7m 59s');
  assert.equal(formatDuration(479_800), '8m');
  assert.doesNotMatch(formatDuration(479_800), /60s/u);
  assert.equal(formatDuration(481_000), '8m 1s');
});

test('coverage helpers distinguish functional, NFR, untested, and unmapped_in_spec statuses', async () => {
  const { summarizeCoverage, resultLabel, verifiedCount, executionDetail } = await loadFrontendModule('frontend/studio/coverage.ts');
  const rtm = {
    rows: [
      { reqId: 'REQ-001', prdId: 'PRD-001', reqTitle: '创建任务', priority: 'P0', taskIds: ['T1'], sourceFiles: ['src/app.mjs'], testMatrixIds: ['TM-1'], executionSummary: '创建任务 · HTTP 2/2', status: 'verified' },
      { reqId: 'REQ-002', prdId: 'PRD-002', reqTitle: '搜索过滤', priority: 'P1', taskIds: ['T2'], sourceFiles: [], testMatrixIds: [], executionSummary: '未实测', status: 'untested' },
      { reqId: 'PRD-003', prdId: 'PRD-003', reqTitle: '导出数据', priority: 'P0', taskIds: [], sourceFiles: [], testMatrixIds: [], executionSummary: 'PRD 已确认但规格漏项', status: 'unmapped_in_spec' },
      { reqId: 'NFR-001', prdId: 'NFR-001', reqTitle: '重启持久化', priority: 'NFR', isNfr: true, taskIds: [], sourceFiles: [], testMatrixIds: [], executionSummary: '通过', status: 'verified' },
    ],
  };
  const cov = summarizeCoverage(rtm);
  assert.equal(cov.functional.length, 3);
  assert.equal(cov.nfr.length, 1);
  assert.equal(cov.gaps.length, 2);
  assert.equal(verifiedCount(cov.functional), 1);
  assert.equal(resultLabel(rtm.rows[0]), '已验证');
  assert.equal(resultLabel(rtm.rows[1]), '未实测');
  assert.equal(resultLabel(rtm.rows[2]), '未入规格');
  assert.equal(executionDetail(rtm.rows[0]), 'HTTP 2/2');
});

test('workspace navigation collapses into 4 primary workspaces and maps stages cleanly', async () => {
  const { WORKSPACES, workspaceForView, viewForStage } = await loadFrontendModule('frontend/studio/workspace-nav.ts');
  assert.equal(WORKSPACES.length, 4);
  assert.deepEqual(WORKSPACES.map(w => w.id), ['design', 'orchestration', 'verification', 'delivery']);
  assert.equal(workspaceForView('meeting'), 'design');
  assert.equal(workspaceForView('tasks'), 'orchestration');
  assert.equal(workspaceForView('workflow'), 'orchestration');
  assert.equal(workspaceForView('testing'), 'verification');
  assert.equal(workspaceForView('trace'), 'delivery');
  assert.equal(viewForStage('api_test'), 'testing');
  assert.equal(viewForStage('release'), 'delivery');
  assert.equal(viewForStage('prd'), 'prd');
});

test('SSE live patching updates node logs/status in-place and triggers full refresh only on milestone frames', async () => {
  const { applySseFrameToRun, applySseFrameToAutomatic, needsFullRefreshOnFrame } = await loadFrontendModule('frontend/studio/RunContext.tsx');
  const baseRun = {
    id: 'run-1',
    projectId: 'p-1',
    status: 'running',
    createdAt: '2026-01-01T00:00:00Z',
    nodeTraces: { coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'running', logs: [] } },
    automaticDelivery: { status: 'running', message: 'coding' },
  };
  const logFrame = { seq: 1, projectId: 'p-1', runId: 'run-1', nodeId: 'coding', eventType: 'node.log', timestamp: '2026-01-01T00:00:01Z', level: 'info', message: 'Writing src/app.mjs' };
  const afterLog = applySseFrameToRun(baseRun, logFrame);
  assert.equal(afterLog.nodeTraces.coding.logs.length, 1);
  assert.equal(afterLog.nodeTraces.coding.logs[0].message, 'Writing src/app.mjs');
  assert.equal(needsFullRefreshOnFrame(logFrame), false);

  const runningNodeFrame = { seq: 2, projectId: 'p-1', runId: 'run-1', nodeId: 'api_test', eventType: 'node.status', timestamp: '2026-01-01T00:00:02Z', status: 'running', message: 'Running HTTP suite' };
  const afterAuto = applySseFrameToAutomatic(baseRun.automaticDelivery, runningNodeFrame);
  assert.equal(afterAuto.nodeTraces.api_test.status, 'running');
  assert.equal(needsFullRefreshOnFrame(runningNodeFrame), false);

  const terminalFrame = { seq: 3, projectId: 'p-1', runId: 'run-1', nodeId: 'release', eventType: 'run.status', timestamp: '2026-01-01T00:00:05Z', status: 'completed', message: 'Done' };
  assert.equal(needsFullRefreshOnFrame(terminalFrame), true);
  const afterTerminal = applySseFrameToRun(afterLog, terminalFrame);
  assert.equal(afterTerminal.status, 'completed');
});

test('a status-only event cannot open an approval dialog with the previous round or node', async () => {
  const { applySseFrameToRun, applySseFrameToAutomatic, needsFullRefreshOnFrame, mergeDelivery } =
    await loadFrontendModule('frontend/studio/RunContext.tsx');
  const automaticDelivery = { status: 'running', prdApproval: { status: 'revising', round: 2, prdHash: 'old' } };
  const run = { id: 'r', projectId: 'p', status: 'running', currentNodeId: 'meeting', automaticDelivery };
  for (const status of ['awaiting_prd_approval', 'awaiting_human']) {
    const frame = { runId: 'r', projectId: 'p', eventType: 'run.status', nodeId: 'meeting', status };
    assert.equal(needsFullRefreshOnFrame(frame), true);
    assert.equal(applySseFrameToRun(run, frame).automaticDelivery.status, 'running');
    assert.equal(applySseFrameToRun(run, frame).status, 'running');
    assert.equal(applySseFrameToAutomatic(automaticDelivery, frame).status, 'running');
  }
  const full = { status: 'awaiting_prd_approval', prdApproval: { status: 'pending', round: 2, prdHash: 'new', challengeId: 'current' } };
  const fresh = mergeDelivery({ ...run, automaticDelivery: full }, automaticDelivery);
  assert.equal(fresh.status, 'awaiting_prd_approval');
  assert.equal(fresh.prdApproval.challengeId, 'current');
  assert.equal(fresh.prdApproval.prdHash, 'new');
});

test('deriveDiagnostics returns structured diagnostics and synthesizes fallback from failed traces', async () => {
  const { deriveDiagnostics } = await loadFrontendModule('frontend/studio/DiagnosticActionCard.tsx');
  const structured = deriveDiagnostics({
    id: 'run-1',
    projectId: 'p-1',
    status: 'failed',
    createdAt: '2026-01-01T00:00:00Z',
    deliverySummary: {
      diagnostics: [{
        id: 'DIAG-01', severity: 'blocking', stageId: 'api_test', attribution: 'api_verification',
        title: 'POST /api/tasks 返回 500', expected: 'HTTP 201', actual: 'HTTP 500',
        recommendedRetryNode: 'coding', blastRadius: ['api_test', 'e2e_test', 'review', 'release'],
      }],
    },
  }, null);
  assert.equal(structured.length, 1);
  assert.equal(structured[0].recommendedRetryNode, 'coding');

  const fallback = deriveDiagnostics({
    id: 'run-2',
    projectId: 'p-1',
    status: 'failed',
    createdAt: '2026-01-01T00:00:00Z',
    nodeTraces: {
      design_review: { nodeId: 'design_review', title: '设计评审', agentRole: 'qa', mode: 'gate', attempt: 1, status: 'failed', summary: 'DR-02 实体缺失' },
    },
  }, { status: 'failed', error: 'design_review failed' });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].stageId, 'design_review');
  assert.match(fallback[0].actual, /DR-02/u);
});

test('DAG initial focus selects failed/active node + neighbors and workflow live checks detect cycles', async () => {
  const { computeInitialFocusIds } = await loadFrontendModule('frontend/studio/dag/canvas-helpers.ts');
  const { runClientLiveChecks } = await loadFrontendModule('frontend/studio/workflow-editor-helpers.ts');
  const items = [
    { id: 'intake', dependsOn: [], status: 'passed', kind: 'stage' },
    { id: 'coding', dependsOn: ['intake'], status: 'passed', kind: 'stage' },
    { id: 'api_test', dependsOn: ['coding'], status: 'failed', kind: 'stage' },
    { id: 'release', dependsOn: ['api_test'], status: 'planned', kind: 'stage' },
  ];
  const focus = computeInitialFocusIds(items);
  assert.deepEqual(new Set(focus), new Set(['coding', 'api_test', 'release']));

  const issues = runClientLiveChecks({
    executionMode: 'greenfield',
    nodes: [
      { id: 'intake', title: '原始需求', enabled: true, dependsOn: ['coding'] },
      { id: 'coding', title: '开发', enabled: true, dependsOn: ['intake'] },
      { id: 'release', title: '交付', enabled: true, dependsOn: ['coding'] },
    ],
  });
  assert.ok(issues.some(i => i.level === 'error'), 'Cycle in workflow draft must be flagged as an error');
});

test('SSE live node.status updates phase, summary, stages, and progress in real time', async () => {
  const { applySseFrameToRun, applySseFrameToAutomatic } = await loadFrontendModule('frontend/studio/RunContext.tsx');
  const baseRun = {
    id: 'run-live',
    projectId: 'p-live',
    status: 'running',
    createdAt: '2026-01-01T00:00:00Z',
    currentNodeId: 'planning',
    stages: [
      { id: 'planning', title: '任务规划', status: 'passed' },
      { id: 'coding', title: '增量开发', status: 'pending' },
    ],
    nodeTraces: {},
    automaticDelivery: { status: 'running', phase: 'planning', nodeTraces: {} },
  };
  const startFrame = {
    seq: 10,
    projectId: 'p-live',
    runId: 'run-live',
    nodeId: 'coding',
    eventType: 'node.status',
    timestamp: '2026-01-01T00:00:05Z',
    status: 'running',
    title: '增量开发',
    summary: '正在编码 TASK-001',
  };
  const nextRun = applySseFrameToRun(baseRun, startFrame);
  assert.equal(nextRun.currentNodeId, 'coding');
  assert.equal(nextRun.stages.find(s => s.id === 'coding').status, 'running');
  assert.equal(nextRun.nodeTraces.coding.summary, '正在编码 TASK-001');
  assert.equal(nextRun.nodeTraces.coding.startedAt, '2026-01-01T00:00:05Z');
  assert.equal(nextRun.automaticDelivery.phase, 'coding');
  assert.equal(nextRun.automaticDelivery.progress.message, '正在编码 TASK-001');

  const logFrame = {
    seq: 11,
    projectId: 'p-live',
    runId: 'run-live',
    nodeId: 'coding',
    eventType: 'node.log',
    timestamp: '2026-01-01T00:00:08Z',
    level: 'info',
    message: '已写入 src/server.mjs',
  };
  const nextAuto = applySseFrameToAutomatic(nextRun.automaticDelivery, logFrame);
  assert.equal(nextAuto.progress.message, '已写入 src/server.mjs');
});

test('TaskGraph live source auto-follow tracks active runs, single-step chat turns, and empty idle state', async () => {
  const { pickLatestActiveTurn, resolvePreferredSource } = await loadFrontendModule('frontend/desktop/TaskGraph.tsx');
  assert.equal(pickLatestActiveTurn([]), null);
  assert.equal(resolvePreferredSource({ run: null, latestTurn: null }), null);

  const singleStepTurn = {
    id: 'turn-1',
    status: 'running',
    created: '2026-01-01T00:01:00Z',
    updated: '2026-01-01T00:01:05Z',
    steps: [{ id: 's1', title: '读取文件', status: 'running', detail: 'src/app.ts' }],
    routes: [],
    workersLog: [],
    files: [],
  };
  const picked = pickLatestActiveTurn([singleStepTurn]);
  assert.equal(picked?.id, 'turn-1');
  assert.equal(resolvePreferredSource({ run: null, latestTurn: picked }), 'chat');

  const completedRun = { id: 'r1', status: 'completed', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:30Z' };
  assert.equal(resolvePreferredSource({ run: completedRun, isRunActive: false, latestTurn: picked }), 'chat');
  assert.equal(resolvePreferredSource({ run: completedRun, isRunActive: true, latestTurn: picked }), 'studio');
});

test('ContextCacheBar telemetry reflects real workflow peak context and native turn usage instead of static 1% fallback', async () => {
  const { computeContextTelemetry } = await loadFrontendModule('frontend/desktop/ContextCacheBar.tsx');
  const snapshot = {
    modelId: 'gpt-5.4',
    providerName: 'Codex',
    contextWindow: 200_000,
    totalEstimatedTokens: 1600,
    sections: {
      system: { tokens: 200, chars: 300 },
      source: { tokens: 600, chars: 900, originalChars: 900, truncated: false },
      runSummary: { tokens: 500, chars: 800, requirements: 4, tasks: 6, tests: 12 },
      history: { tokens: 300, chars: 450, includedTurns: 2, totalTurns: 2 },
    },
    lastUsage: null,
    sessionTotals: { calls: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, cacheHitRate: null },
    previewItems: [],
  };
  const run = {
    id: 'run-big',
    projectId: 'p1',
    status: 'completed',
    createdAt: '2026-01-01T00:00:00Z',
    contextTelemetry: {
      callCount: 24,
      totalActualInputTokens: 680_000,
      totalCachedInputTokens: 394_400,
      cacheHitRatio: 0.58,
      peakCallTokens: 68_000,
    },
  };
  const automatic = {
    status: 'completed',
    usage: { calls: 24, inputTokens: 680_000, outputTokens: 28_000, cachedInputTokens: 394_400 },
  };
  const res = computeContextTelemetry({ snapshot, turns: [], run, automatic });
  assert.equal(res.activeContext, 68_000);
  assert.equal(res.ctxPct, 34);
  assert.equal(res.totalInput, 680_000);
  assert.equal(res.totalCalls, 24);
  assert.equal(res.cacheHitPct, 58);

  const nativeTurn = {
    id: 't-native',
    calls: [{ model: 'gemini-4', agent: '主控', status: 'completed', executor: 'native', inputTokens: 43_400, outputTokens: 8_200, cachedInputTokens: 21_700, unknown: false }],
  };
  const nativeRes = computeContextTelemetry({ snapshot, turns: [nativeTurn], run: null, automatic: null });
  assert.equal(nativeRes.activeContext, 43_400);
  assert.equal(nativeRes.ctxPct, 22);
  assert.equal(nativeRes.isNativeCumulativeFallback, true);
  assert.equal(nativeRes.cacheHitPct, 50);
});

test('Unity MCP preflight detects Unity prompts without requiring literal mcp keyword and matches configured Unity servers', async () => {
  const { isUnityTaskPrompt, findUnityMcpServer } = await loadFrontendModule('frontend/desktop/ChatMcpConnectCard.tsx');
  assert.equal(isUnityTaskPrompt('帮我跑一下这个 Unity 工程，检查有没有报错'), true);
  assert.equal(isUnityTaskPrompt('在 PlayMode 下测一下角色移动脚本'), true);
  assert.equal(isUnityTaskPrompt('帮我做一个 React 待办事项页面'), false);

  assert.equal(findUnityMcpServer([{ id: 'github-http', name: 'GitHub MCP', transport: 'http', enabled: true }]), null);
  const found = findUnityMcpServer([
    { id: 'github-http', name: 'GitHub MCP', transport: 'http', enabled: true },
    { id: 'unity-mcp', name: 'Unity 6 Live Editor MCP', presetId: 'unity-mcp', transport: 'stdio', enabled: true },
  ]);
  assert.equal(found?.id, 'unity-mcp');
});

test('context panel separates steps, ignores stale summaries and never turns legacy native totals into occupancy',async()=>{
  const {computeContextTelemetry}=await loadFrontendModule('frontend/desktop/ContextCacheBar.tsx');
  const usage={calls:23,nativeTurns:23,inputTokens:4321175,cachedInputTokens:4123149,outputTokens:32999,
    byStage:[{stage:'coding',calls:23,inputTokens:4321175,cachedInputTokens:4123149,peakContextTokens:92571,modelRequests:110,measuredTurns:23}]};
  const stale={id:'run',deliverySummary:{governance:{inputTokens:16074148,peakCallTokens:2851022}}};
  const snapshot={contextWindow:258400,totalEstimatedTokens:130,sessionTotals:{calls:0}};
  const contextTelemetry={requestPeaks:true,matchedReceipts:23,peakCallTokens:92571};
  const view=computeContextTelemetry({snapshot,turns:[],run:stale,automatic:{usage,contextTelemetry}});
  assert.equal(view.activeContext,92571);
  assert.equal(view.ctxPct,36);
  assert.equal(view.totalInput,4321175);
  assert.match(view.bars[0].detail,/110 次请求/);
  const old=computeContextTelemetry({snapshot,turns:[],run:stale,automatic:{usage:{nativeTurns:23,inputTokens:16074148,calls:23}}});
  assert.equal(old.activeContext,130);
  assert.notEqual(old.ctxPct,100);
});
