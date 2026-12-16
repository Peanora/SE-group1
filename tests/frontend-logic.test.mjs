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
