import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'vite';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';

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

function buildSixTaskRun({ failedTaskId = null } = {}) {
  const tasks = [
    { id: 'TASK-001', title: '核心数据模型', phase: '数据层', dependsOn: [], requirementIds: ['REQ-001'] },
    { id: 'TASK-002', title: '存储初始化', phase: '数据层', dependsOn: [], requirementIds: ['REQ-002'] },
    { id: 'TASK-003', title: 'REST 接口层', phase: '接口层', dependsOn: ['TASK-001', 'TASK-002'], requirementIds: ['REQ-003'] },
    { id: 'TASK-004', title: '权限校验服务', phase: '接口层', dependsOn: ['TASK-001'], requirementIds: ['REQ-004'] },
    { id: 'TASK-005', title: '前端看板页面', phase: '前端层', dependsOn: ['TASK-003'], requirementIds: ['REQ-005'] },
    { id: 'TASK-006', title: '联调与回归自测', phase: '集成层', dependsOn: ['TASK-004', 'TASK-005'], requirementIds: ['REQ-006'] },
  ];
  const taskStatuses = Object.fromEntries(tasks.map((t, idx) => [
    t.id,
    { status: t.id === failedTaskId ? 'failed' : 'passed', layer: Math.floor(idx / 2) },
  ]));
  const stages = ['intake', 'meeting', 'spec', 'planning', 'design_review', 'coding', 'api_test', 'e2e_test', 'review', 'release'];
  const nodeTraces = Object.fromEntries(stages.map(id => [
    id,
    {
      nodeId: id,
      title: id,
      agentRole: 'agent',
      mode: 'single_agent',
      attempt: 1,
      status: failedTaskId && ['coding', 'api_test', 'e2e_test', 'review', 'release'].includes(id)
        ? (id === 'coding' ? 'failed' : 'pending')
        : 'passed',
    },
  ]));
  return {
    id: 'run-six-tasks',
    projectId: 'proj-1',
    status: failedTaskId ? 'failed' : 'completed',
    workflowVersionTag: 'v1.2',
    executionMode: 'greenfield',
    createdAt: '2026-05-01T00:00:00Z',
    tasks,
    taskStatuses,
    nodeTraces,
  };
}

test('workbench navigation deduplicates workflow config subtab while preserving 4 workspaces and single sidebar entry', async () => {
  const { WORKSPACES, WORKSPACE_SUBTABS, subTabsForView, workspaceForView } = await loadStudioModule('frontend/studio/workspace-nav.ts');
  assert.deepEqual(WORKSPACES.map(w => w.id), ['design', 'orchestration', 'verification', 'delivery']);
  assert.equal(workspaceForView('workflow'), 'orchestration');
  const executionTabs = ['execution', 'tasks', 'matrix', 'automation'];
  assert.deepEqual(WORKSPACE_SUBTABS.orchestration.map(t => t.id), executionTabs);
  for (const view of executionTabs) {
    assert.equal(workspaceForView(view), 'orchestration');
    assert.deepEqual(subTabsForView(view).map(t => t.id), executionTabs);
  }
  assert.equal(workspaceForView('ops'), 'delivery');
  assert.deepEqual(subTabsForView('ops').map(t => t.id), ['delivery', 'trace', 'ops']);
  assert.deepEqual(subTabsForView('workflow'), []);

  const [dagSrc, sidebarSrc] = await Promise.all([
    readFile(path.resolve(process.cwd(), 'frontend/studio/TaskDagView.tsx'), 'utf8'),
    readFile(path.resolve(process.cwd(), 'frontend/studio/Sidebar.tsx'), 'utf8'),
  ]);
  assert.doesNotMatch(dagSrc, /dag-tab-editor|WorkflowEditorPanel/u, 'TaskDagView must not embed a duplicate WorkflowEditorPanel tab');
  assert.match(sidebarSrc, /data-workspace="workflow"/u, 'Sidebar must retain the canonical top-level workflow config entry');
});

test('DAG vertical layout is left-aligned and wraps cleanly on narrow viewports', async () => {
  const { buildFullLifecycleGraph, computeLifecycleLayout, deriveClientSchedule } = await loadStudioModule('frontend/studio/dag/layout.ts');
  const { computeResponsiveMaxCols } = await loadStudioModule('frontend/studio/dag/canvas-helpers.ts');
  const { BAND_PAD_X, NODE_WIDTH } = await loadStudioModule('frontend/studio/dag/types.ts');

  const run = buildSixTaskRun();
  const schedule = deriveClientSchedule(run.tasks);
  const graph = buildFullLifecycleGraph({
    run,
    automatic: null,
    tasks: run.tasks,
    schedule,
    taskStatuses: run.taskStatuses,
    layerCommits: [],
    expandTasks: true,
  });

  const desktopLayout = computeLifecycleLayout({
    items: graph.items,
    taskItems: graph.taskItems,
    mode: 'vertical',
    scheduleLayers: schedule.layers,
    codingExpanded: graph.codingExpanded,
    isParallelExecution: false,
    isBatchedRun: false,
    maxCols: computeResponsiveMaxCols(1208),
  });

  for (const band of desktopLayout.bandSpecs) {
    const firstX = Math.min(...band.itemIds.map(id => desktopLayout.positions.get(id).x));
    assert.equal(firstX, BAND_PAD_X, `Band ${band.id} must be left-aligned at BAND_PAD_X`);
  }

  assert.equal(computeResponsiveMaxCols(390), 2);
  assert.equal(computeResponsiveMaxCols(760), 3);
  assert.equal(computeResponsiveMaxCols(1200), 4);

  const narrowLayout = computeLifecycleLayout({
    items: graph.items,
    taskItems: graph.taskItems,
    mode: 'vertical',
    scheduleLayers: schedule.layers,
    codingExpanded: graph.codingExpanded,
    isParallelExecution: false,
    isBatchedRun: false,
    maxCols: computeResponsiveMaxCols(390),
  });
  const narrowMaxRight = Math.max(...[...narrowLayout.positions.values()].map(p => p.x + NODE_WIDTH));
  assert.ok(narrowMaxRight <= 640, `Narrow 2-col layout should stay compact (got ${narrowMaxRight}px)`);
});

test('six-task ten-stage DAG avoids 56% unreadable zoom by fitting width or focusing blocked node and neighbors', async () => {
  const { buildFullLifecycleGraph, computeLifecycleLayout, deriveClientSchedule } = await loadStudioModule('frontend/studio/dag/layout.ts');
  const { buildVisibleGraph, computeInitialViewport, computeResponsiveMaxCols } = await loadStudioModule('frontend/studio/dag/canvas-helpers.ts');
  const { NODE_HEIGHT, NODE_WIDTH } = await loadStudioModule('frontend/studio/dag/types.ts');

  // Case 1: Completed 6-task 10-stage run -> fit-width readable zoom (>= 80%), NOT 56%
  const completedRun = buildSixTaskRun();
  const completedSched = deriveClientSchedule(completedRun.tasks);
  const completedGraph = buildFullLifecycleGraph({
    run: completedRun,
    automatic: null,
    tasks: completedRun.tasks,
    schedule: completedSched,
    taskStatuses: completedRun.taskStatuses,
    layerCommits: [],
    expandTasks: true,
  });
  const completedLayout = computeLifecycleLayout({
    items: completedGraph.items,
    taskItems: completedGraph.taskItems,
    mode: 'vertical',
    scheduleLayers: completedSched.layers,
    codingExpanded: completedGraph.codingExpanded,
    isParallelExecution: false,
    isBatchedRun: false,
    maxCols: 4,
  });
  const completedVisible = buildVisibleGraph(
    completedLayout,
    {},
    new Map(completedGraph.items.map(i => [i.id, i])),
    {},
  );
  const desktopVp = computeInitialViewport({
    visibleItems: completedVisible.visibleItems,
    visiblePositions: completedVisible.visiblePositions,
    viewportWidth: 1208,
    viewportHeight: 680,
    resolvedMode: 'tb',
  });
  assert.ok(desktopVp, 'Desktop viewport must be computed');
  assert.equal(desktopVp.mode, 'fit-width');
  assert.ok(desktopVp.zoom >= 0.80, `Expected readable zoom >= 0.80 on 6-task 10-stage graph, got ${desktopVp.zoom}`);

  // Case 2: Blocked TASK-006 -> focuses TASK-006 + direct upstream (TASK-004, TASK-005) + direct downstream (api_test)
  const failedRun = buildSixTaskRun({ failedTaskId: 'TASK-006' });
  const failedGraph = buildFullLifecycleGraph({
    run: failedRun,
    automatic: null,
    tasks: failedRun.tasks,
    schedule: completedSched,
    taskStatuses: failedRun.taskStatuses,
    layerCommits: [],
    expandTasks: true,
  });
  const failedLayout = computeLifecycleLayout({
    items: failedGraph.items,
    taskItems: failedGraph.taskItems,
    mode: 'vertical',
    scheduleLayers: completedSched.layers,
    codingExpanded: failedGraph.codingExpanded,
    isParallelExecution: false,
    isBatchedRun: false,
    maxCols: 4,
  });
  const failedVisible = buildVisibleGraph(
    failedLayout,
    {},
    new Map(failedGraph.items.map(i => [i.id, i])),
    {},
  );
  const focusVp = computeInitialViewport({
    visibleItems: failedVisible.visibleItems,
    visiblePositions: failedVisible.visiblePositions,
    viewportWidth: 1208,
    viewportHeight: 680,
    resolvedMode: 'tb',
  });
  assert.equal(focusVp.mode, 'focus');
  assert.equal(focusVp.anchorId, 'TASK-006');
  assert.ok(focusVp.focusIds.includes('TASK-004') && focusVp.focusIds.includes('TASK-005'));
  assert.ok(focusVp.zoom >= 0.80, `Blocked focus zoom must stay readable, got ${focusVp.zoom}`);
  const anchorPos = failedVisible.visiblePositions.get('TASK-006');
  const screenLeft = anchorPos.x * focusVp.zoom + focusVp.x;
  const screenRight = (anchorPos.x + NODE_WIDTH) * focusVp.zoom + focusVp.x;
  const screenTop = anchorPos.y * focusVp.zoom + focusVp.y;
  const screenBottom = (anchorPos.y + NODE_HEIGHT) * focusVp.zoom + focusVp.y;
  assert.ok(screenLeft >= 0 && screenRight <= 1208, 'Focused anchor card must fit horizontally');
  assert.ok(screenTop >= 0 && screenBottom <= 680, 'Focused anchor card must fit vertically');

  // Case 3: Narrow 390x844 viewport with 2-col layout keeps prd visible horizontally
  const narrowLayout = computeLifecycleLayout({
    items: completedGraph.items,
    taskItems: completedGraph.taskItems,
    mode: 'vertical',
    scheduleLayers: completedSched.layers,
    codingExpanded: completedGraph.codingExpanded,
    isParallelExecution: false,
    isBatchedRun: false,
    maxCols: computeResponsiveMaxCols(390),
  });
  const narrowVisible = buildVisibleGraph(
    narrowLayout,
    {},
    new Map(completedGraph.items.map(i => [i.id, i])),
    {},
  );
  const narrowVp = computeInitialViewport({
    visibleItems: narrowVisible.visibleItems,
    visiblePositions: narrowVisible.visiblePositions,
    viewportWidth: 390,
    viewportHeight: 620,
    resolvedMode: 'tb',
  });
  const prdPos = narrowVisible.visiblePositions.get('prd');
  const prdScreenLeft = prdPos.x * narrowVp.zoom + narrowVp.x;
  const prdScreenRight = (prdPos.x + NODE_WIDTH) * narrowVp.zoom + narrowVp.x;
  assert.ok(prdScreenLeft >= 0 && prdScreenRight <= 390, `prd card must stay inside 390px viewport (${prdScreenLeft}..${prdScreenRight})`);

  // Negative case: empty graph returns null safely
  assert.equal(computeInitialViewport({
    visibleItems: [],
    visiblePositions: new Map(),
    viewportWidth: 1208,
    viewportHeight: 680,
    resolvedMode: 'tb',
  }), null);
});

test('workflow helpers distinguish execution versions vs draft and accurately classify executable scope', async () => {
  const {
    createCustomNodeTemplate,
    describeNodeExecutionSupport,
    describeRunWorkflowVersion,
    runClientLiveChecks,
    summarizeDraftExecutableScope,
  } = await loadStudioModule('frontend/studio/workflow-editor-helpers.ts');

  assert.equal(describeRunWorkflowVersion(null).kind, 'preview');
  assert.match(describeRunWorkflowVersion({ workflowVersionTag: 'v2.0', executionMode: 'brownfield' }).tag, /v2\.0/u);
  assert.match(describeRunWorkflowVersion({ workflowTemplate: 'fast', executionMode: 'greenfield' }).tag, /快速模板/u);

  // Greenfield draft: human_gate chained between coding -> api_test is executable; custom task/checkpoint or off-chain gate is unsupported
  const gfDraft = createDefaultWorkflowGraphDraft({ projectId: 'p-1', executionMode: 'greenfield' });
  const gfGate = createCustomNodeTemplate(gfDraft.nodes, 'human_gate', ['coding']);
  gfDraft.nodes = gfDraft.nodes.map(n => (n.id === 'api_test' ? { ...n, dependsOn: [gfGate.id] } : n));
  const gfUnsupportedTask = createCustomNodeTemplate([...gfDraft.nodes, gfGate], 'task', ['coding']);
  gfDraft.nodes.splice(gfDraft.nodes.length - 1, 0, gfGate, gfUnsupportedTask);
  assert.equal(describeNodeExecutionSupport(gfGate, 'greenfield', gfDraft.nodes).executable, 'full');
  assert.equal(describeNodeExecutionSupport(gfUnsupportedTask, 'greenfield', gfDraft.nodes).executable, 'unsupported');
  const gfScope = summarizeDraftExecutableScope(gfDraft);
  assert.deepEqual(gfScope.unsupportedNodeIds, [gfUnsupportedTask.id]);
  const gfIssues = runClientLiveChecks(gfDraft);
  assert.equal(gfIssues.filter(i => i.level === 'error').length, 0, 'Scope warning must not invent artificial client-only lock errors');
  assert.ok(gfIssues.some(i => i.level === 'warning' && i.nodeId === gfUnsupportedTask.id));

  // Brownfield draft: human_gate + post-coding checkpoint are executable; pre-coding checkpoint & custom task are unsupported
  const bfDraft = createDefaultWorkflowGraphDraft({ projectId: 'p-2', executionMode: 'brownfield', targetRepoPath: 'E:\\repo' });
  bfDraft.nodes = bfDraft.nodes.map(n => (n.id === 'e2e_test' ? { ...n, enabled: false } : n));
  const bfGate = createCustomNodeTemplate(bfDraft.nodes, 'human_gate', ['coding']);
  const bfPostCp = createCustomNodeTemplate([...bfDraft.nodes, bfGate], 'checkpoint', ['coding']);
  const bfPreCp = createCustomNodeTemplate([...bfDraft.nodes, bfGate, bfPostCp], 'checkpoint', ['intake']);
  const bfCustomTask = createCustomNodeTemplate([...bfDraft.nodes, bfGate, bfPostCp, bfPreCp], 'task', ['coding']);
  bfDraft.nodes.splice(bfDraft.nodes.length - 1, 0, bfGate, bfPostCp, bfPreCp, bfCustomTask);

  assert.equal(describeNodeExecutionSupport(bfGate, 'brownfield', bfDraft.nodes).executable, 'full');
  assert.equal(describeNodeExecutionSupport(bfPostCp, 'brownfield', bfDraft.nodes).executable, 'full');
  assert.equal(describeNodeExecutionSupport(bfPreCp, 'brownfield', bfDraft.nodes).executable, 'unsupported');
  assert.equal(describeNodeExecutionSupport(bfCustomTask, 'brownfield', bfDraft.nodes).executable, 'unsupported');

  const bfScope = summarizeDraftExecutableScope(bfDraft);
  assert.deepEqual(new Set(bfScope.unsupportedNodeIds), new Set([bfPreCp.id, bfCustomTask.id]));
});

test('workflow live checks catch missing brownfield repo, disabled greenfield required stages, and parallel write conflicts', async () => {
  const { runClientLiveChecks } = await loadStudioModule('frontend/studio/workflow-editor-helpers.ts');

  const missingRepo = createDefaultWorkflowGraphDraft({ projectId: 'p-bf', executionMode: 'brownfield', targetRepoPath: '' });
  assert.ok(runClientLiveChecks(missingRepo).some(i => i.level === 'error' && /targetRepoPath|仓库路径/u.test(i.message)));

  const disabledSpec = createDefaultWorkflowGraphDraft({ projectId: 'p-gf', executionMode: 'greenfield' });
  disabledSpec.nodes = disabledSpec.nodes.map(n => (n.id === 'spec' ? { ...n, enabled: false } : n));
  assert.ok(runClientLiveChecks(disabledSpec).some(i => i.level === 'error' && i.nodeId === 'spec'));

  const conflictDraft = createDefaultWorkflowGraphDraft({ projectId: 'p-cf', executionMode: 'brownfield', targetRepoPath: 'E:\\repo' });
  conflictDraft.nodes.push(
    { id: 'CUSTOM-01', kind: 'human_gate', title: '并行 A', enabled: true, assignedRole: 'coding', requireHumanApproval: false, dependsOn: ['coding'], writePaths: ['src/'] },
    { id: 'CUSTOM-02', kind: 'human_gate', title: '并行 B', enabled: true, assignedRole: 'coding', requireHumanApproval: false, dependsOn: ['coding'], writePaths: ['src/api'] },
  );
  assert.ok(runClientLiveChecks(conflictDraft).some(i => i.level === 'error' && /写入路径冲突/u.test(i.message)));
});

test('describeWorkflowApiError preserves real HTTP status, server reason, and 422 validation payload', async () => {
  const { describeWorkflowApiError } = await loadStudioModule('frontend/studio/workflow-editor-helpers.ts');

  const validationPayload = {
    valid: false,
    issues: [
      { id: 'wfv-1', level: 'error', layer: 'contract', nodeId: 'coding', message: '已有仓库增量模式必须指定本地 Git 仓库路径。', suggestion: '填写 targetRepoPath' },
    ],
  };
  const err422 = Object.assign(new Error('工作流静态校验未通过（1 项阻断错误），禁止锁定版本。'), {
    status: 422,
    payload: { error: '工作流静态校验未通过（1 项阻断错误），禁止锁定版本。', validation: validationPayload },
  });
  const parsed422 = describeWorkflowApiError('锁定工作流版本失败', err422);
  assert.equal(parsed422.status, 422);
  assert.deepEqual(parsed422.validation, validationPayload);
  assert.match(parsed422.message, /HTTP 422/u);
  assert.match(parsed422.message, /工作流静态校验未通过/u);
  assert.match(parsed422.message, /\[coding\].*本地 Git 仓库路径/u);

  const err403 = Object.assign(new Error('请从本机工作台查看或操作代码执行。'), { status: 403, payload: {} });
  const parsed403 = describeWorkflowApiError('保存工作流草稿失败', err403);
  assert.match(parsed403.message, /HTTP 403/u);
  assert.match(parsed403.message, /请从本机工作台/u);
  assert.equal(parsed403.validation, null);

  const netErr = Object.assign(new Error('无法连接本机工作台服务，请检查服务是否运行。'), { status: 0 });
  assert.match(describeWorkflowApiError('保存工作流草稿失败', netErr).message, /网络连接失败/u);
  assert.match(describeWorkflowApiError('保存工作流草稿失败', null).message, /未知错误/u);
});
