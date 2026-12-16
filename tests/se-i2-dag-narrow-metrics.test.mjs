import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let viteServer = null;

async function loadStudioModule(relPath) {
  if (!viteServer) {
    viteServer = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false, watch: null },
      ssr: { external: ['lucide-react', '@xyflow/react', 'react', 'react-dom', 'react-dom/server'] },
      appType: 'custom',
      logLevel: 'silent',
    });
  }
  return viteServer.ssrLoadModule(path.resolve(process.cwd(), relPath));
}

test.after(async () => {
  if (viteServer) await viteServer.close();
});

function buildSampleSchedule({ fallback = false, storyPoints = 13, emptyCritical = false } = {}) {
  const hoursSource = fallback ? 'fallback' : 'model';
  return {
    tasks: [
      {
        id: 'TASK-001',
        title: '核心数据模型',
        phase: '数据层',
        owner: '后端',
        dependsOn: [],
        estimate: { optimisticHours: 2, mostLikelyHours: 3, pessimisticHours: 5, storyPoints: storyPoints ? 5 : 0, hoursSource },
        expectedHours: 3.17,
        stdDevHours: 0.5,
        variance: 0.25,
        layer: 0,
        es: 0,
        ef: 3.17,
        ls: 0,
        lf: 3.17,
        totalFloat: 0,
        freeFloat: 0,
        isCritical: true,
      },
      {
        id: 'TASK-002',
        title: '前端页面看板',
        phase: '前端层',
        owner: '前端',
        dependsOn: ['TASK-001'],
        estimate: { optimisticHours: 3, mostLikelyHours: 4, pessimisticHours: 7, storyPoints: storyPoints ? 8 : 0, hoursSource },
        expectedHours: 4.33,
        stdDevHours: 0.67,
        variance: 0.44,
        layer: 1,
        es: 3.17,
        ef: 7.5,
        ls: 3.17,
        lf: 7.5,
        totalFloat: 0,
        freeFloat: 0,
        isCritical: true,
      },
    ],
    layers: [
      { layer: 0, taskIds: ['TASK-001'] },
      { layer: 1, taskIds: ['TASK-002'] },
    ],
    totalExpectedHours: 7.5,
    totalStoryPoints: storyPoints,
    criticalPaths: emptyCritical ? [] : [['TASK-001', 'TASK-002']],
    criticalTaskIds: emptyCritical ? [] : ['TASK-001', 'TASK-002'],
    criticalEdges: emptyCritical ? [] : ['TASK-001->TASK-002'],
    criticalPathStdDev: 0.83,
  };
}

function buildSixTaskRun() {
  const tasks = [
    { id: 'TASK-001', title: '核心数据模型', phase: '数据层', dependsOn: [], requirementIds: ['REQ-001'] },
    { id: 'TASK-002', title: '存储初始化', phase: '数据层', dependsOn: [], requirementIds: ['REQ-002'] },
    { id: 'TASK-003', title: 'REST 接口层', phase: '接口层', dependsOn: ['TASK-001', 'TASK-002'], requirementIds: ['REQ-003'] },
    { id: 'TASK-004', title: '权限校验服务', phase: '接口层', dependsOn: ['TASK-001'], requirementIds: ['REQ-004'] },
    { id: 'TASK-005', title: '前端看板页面', phase: '前端层', dependsOn: ['TASK-003'], requirementIds: ['REQ-005'] },
    { id: 'TASK-006', title: '联调与回归自测', phase: '集成层', dependsOn: ['TASK-004', 'TASK-005'], requirementIds: ['REQ-006'] },
  ];
  const taskStatuses = Object.fromEntries(tasks.map((t, idx) => [t.id, { status: 'passed', layer: Math.floor(idx / 2) }]));
  const stages = ['intake', 'meeting', 'spec', 'planning', 'design_review', 'coding', 'api_test', 'e2e_test', 'review', 'release'];
  const nodeTraces = Object.fromEntries(stages.map(id => [
    id,
    { nodeId: id, title: id, agentRole: 'agent', mode: 'single_agent', attempt: 1, status: 'passed' },
  ]));
  return {
    id: 'run-i2-narrow',
    projectId: 'proj-i2',
    status: 'completed',
    executionMode: 'greenfield',
    createdAt: '2026-05-01T00:00:00Z',
    tasks,
    taskStatuses,
    nodeTraces,
  };
}

function extractCssFontPx(css, selectorPattern) {
  const match = css.match(new RegExp(`${selectorPattern}\\s*\\{[^}]*?font-size:\\s*([0-9.]+)px`, 'su'));
  assert.ok(match, `Missing font-size rule matching ${selectorPattern}`);
  return Number(match[1]);
}

test('CpmSummaryBar shows only real progress on first screen and keeps schedule estimates collapsible and accessible', async () => {
  const { CpmSummaryBar } = await loadStudioModule('frontend/studio/dag/GanttView.tsx');
  const schedule = buildSampleSchedule({ fallback: false, storyPoints: 13 });

  // Positive: default collapsed first-screen shows real progress only + accessible toggle containing 关键路径
  const collapsedHtml = renderToStaticMarkup(React.createElement(CpmSummaryBar, {
    schedule,
    passedCount: 4,
    totalCount: 6,
    commitCount: 3,
    actualDurationMs: 74_000,
  }));
  assert.match(collapsedHtml, /data-testid="cpm-summary-bar"/u);
  assert.match(collapsedHtml, /实际进度/u);
  assert.match(collapsedHtml, /4 \/ 6 已通过/u);
  assert.match(collapsedHtml, /3 次提交/u);
  assert.match(collapsedHtml, /编码实测/u);
  assert.match(collapsedHtml, /data-testid="cpm-estimate-toggle"/u);
  assert.match(collapsedHtml, /aria-expanded="false"/u);
  assert.match(collapsedHtml, /aria-controls="dag-cpm-estimate-panel"/u);
  assert.match(collapsedHtml, /关键路径与估算/u);
  assert.doesNotMatch(collapsedHtml, /data-testid="cpm-estimate-details"/u);
  assert.doesNotMatch(collapsedHtml, /PERT E/u);
  assert.doesNotMatch(collapsedHtml, /13 SP/u);
  assert.doesNotMatch(collapsedHtml, /TASK-001 → TASK-002/u);

  // Positive: expanded state reveals CP, PERT E, stdDev, and story points in an accessible region
  const expandedHtml = renderToStaticMarkup(React.createElement(CpmSummaryBar, {
    schedule,
    passedCount: 4,
    totalCount: 6,
    commitCount: 3,
    actualDurationMs: 74_000,
    showEstimates: true,
    onToggleEstimates: () => {},
  }));
  assert.match(expandedHtml, /aria-expanded="true"/u);
  assert.match(expandedHtml, /id="dag-cpm-estimate-panel"/u);
  assert.match(expandedHtml, /role="region"/u);
  assert.match(expandedHtml, /排期估算/u);
  assert.match(expandedHtml, /期望工期 \(PERT E\)/u);
  assert.match(expandedHtml, /TASK-001 → TASK-002/u);
  assert.match(expandedHtml, /7\.5 h/u);
  assert.match(expandedHtml, /±0\.83h/u);
  assert.match(expandedHtml, /13 SP/u);

  // Negative/edge: fallback estimates, zero counts, null duration, zero story points, empty critical path
  const fallbackEmptyHtml = renderToStaticMarkup(React.createElement(CpmSummaryBar, {
    schedule: buildSampleSchedule({ fallback: true, storyPoints: 0, emptyCritical: true }),
    passedCount: 0,
    totalCount: 0,
    commitCount: 0,
    actualDurationMs: null,
    showEstimates: true,
    onToggleEstimates: () => {},
  }));
  assert.match(fallbackEmptyHtml, /待拆解任务/u);
  assert.match(fallbackEmptyHtml, /参考排期估算/u);
  assert.match(fallbackEmptyHtml, /参考工期 \(PERT E\)/u);
  assert.doesNotMatch(fallbackEmptyHtml, /编码实测/u);
  assert.doesNotMatch(fallbackEmptyHtml, /次提交/u);
  assert.doesNotMatch(fallbackEmptyHtml, /故事点/u);
  assert.match(fallbackEmptyHtml, /<strong>—<\/strong>/u);
});

test('DagTaskNode separates real execution progress from schedule estimates and preserves compact card essentials', async () => {
  const { ReactFlowProvider } = await import('@xyflow/react');
  const { DagTaskNode } = await loadStudioModule('frontend/studio/dag/DagNodeCards.tsx');
  const baseItem = {
    id: 'TASK-001',
    title: '核心数据模型',
    phase: '数据层',
    owner: '后端',
    dependsOn: [],
    requirementIds: ['REQ-001'],
    kind: 'task',
    status: 'planned',
    statusLabel: '待执行',
    isCritical: true,
    estimate: { optimisticHours: 2, mostLikelyHours: 3, pessimisticHours: 5, storyPoints: 5, hoursSource: 'model' },
    cpm: { expectedHours: 3.17, stdDevHours: 0.5, es: 0, ef: 3.17, ls: 0, lf: 3.17, totalFloat: 0, freeFloat: 0, isCritical: true, layer: 0 },
  };
  const renderNode = (data) => renderToStaticMarkup(
    React.createElement(ReactFlowProvider, null, React.createElement(DagTaskNode, {
      id: data.item.id,
      type: 'dagTask',
      data,
      selected: false,
      zIndex: 2,
      isConnectable: false,
      positionAbsoluteX: 0,
      positionAbsoluteY: 0,
      dragging: false,
      draggable: true,
      selectable: true,
      deletable: false,
    })),
  );
  const shared = {
    selected: false,
    dimmed: false,
    activeHandles: { top: false, bottom: true, left: false, right: false },
    onSelect: () => {},
  };

  // Positive: default execution perspective omits PERT/CP estimate noise while preserving data-critical attribute
  const execHtml = renderNode({ ...shared, item: baseItem, perspective: 'execution', compact: false });
  assert.match(execHtml, /data-critical="true"/u);
  assert.match(execHtml, /待执行/u);
  assert.doesNotMatch(execHtml, /预计 3\.17h|ES 0–3\.17h|TF 0/u);

  // Positive: schedule perspective shows PERT/CPM details explicitly
  const schedHtml = renderNode({ ...shared, item: baseItem, perspective: 'schedule', compact: false });
  assert.match(schedHtml, /5 SP/u);
  assert.match(schedHtml, /ES–EF 0–3\.17h/u);
  assert.match(schedHtml, /CP · TF 0/u);

  // Positive: compact mode keeps title, status, and collapsed expand CTA while hiding verbose body rows
  const compactHtml = renderNode({ ...shared, item: baseItem, perspective: 'execution', compact: true });
  assert.match(compactHtml, /is-compact/u);
  assert.match(compactHtml, /核心数据模型/u);
  assert.match(compactHtml, /待执行/u);
  assert.doesNotMatch(compactHtml, /dag-cpm-row/u);
});

test('narrow 390x844 DAG keeps compact card typography readable, version badge unclipped, and controls bounded', async () => {
  const { buildFullLifecycleGraph, computeLifecycleLayout, deriveClientSchedule } = await loadStudioModule('frontend/studio/dag/layout.ts');
  const { buildVisibleGraph, computeInitialViewport, computeResponsiveMaxCols } = await loadStudioModule('frontend/studio/dag/canvas-helpers.ts');
  const { NODE_WIDTH } = await loadStudioModule('frontend/studio/dag/types.ts');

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

  const cols = computeResponsiveMaxCols(390);
  assert.equal(cols, 2, 'Preserve se-i 2-column responsive layout contract on 390px');
  const layout = computeLifecycleLayout({
    items: graph.items,
    taskItems: graph.taskItems,
    mode: 'vertical',
    scheduleLayers: schedule.layers,
    codingExpanded: graph.codingExpanded,
    isParallelExecution: false,
    isBatchedRun: false,
    maxCols: cols,
  });
  const visible = buildVisibleGraph(layout, {}, new Map(graph.items.map(i => [i.id, i])), {});
  const vp = computeInitialViewport({
    visibleItems: visible.visibleItems,
    visiblePositions: visible.visiblePositions,
    viewportWidth: 390,
    viewportHeight: 620,
    resolvedMode: 'tb',
  });

  assert.ok(vp, '390px viewport must resolve');
  assert.ok(vp.zoom >= 0.60 && vp.zoom < 0.70, `390px fit-width should enter compact readable zoom (got ${vp.zoom})`);
  for (const [id, pos] of visible.visiblePositions.entries()) {
    const left = pos.x * vp.zoom + vp.x;
    const right = (pos.x + NODE_WIDTH) * vp.zoom + vp.x;
    assert.ok(left >= 0 && right <= 390, `Card ${id} overflows 390px viewport (${left.toFixed(1)}..${right.toFixed(1)})`);
  }

  const [css, canvasSrc, taskDagSrc, subViewsSrc] = await Promise.all([
    readFile(path.resolve(process.cwd(), 'frontend/studio/dag/dag-studio.css'), 'utf8'),
    readFile(path.resolve(process.cwd(), 'frontend/studio/dag/DagCanvas.tsx'), 'utf8'),
    readFile(path.resolve(process.cwd(), 'frontend/studio/TaskDagView.tsx'), 'utf8'),
    readFile(path.resolve(process.cwd(), 'frontend/studio/dag/DagSubViews.tsx'), 'utf8'),
  ]);

  const titlePx = extractCssFontPx(css, '\\.dag-view-root \\.dag-node\\.is-compact \\.dag-node-title');
  const pillPx = extractCssFontPx(css, '\\.dag-view-root \\.dag-node\\.is-compact \\.dag-pill');
  const idPx = extractCssFontPx(css, '\\.dag-view-root \\.dag-node\\.is-compact \\.dag-node-id');
  assert.ok(titlePx * vp.zoom >= 12, `Rendered compact title at ${vp.zoom}x must be >= 12px (got ${(titlePx * vp.zoom).toFixed(1)}px)`);
  assert.ok(pillPx * vp.zoom >= 10, `Rendered compact status pill at ${vp.zoom}x must be >= 10px (got ${(pillPx * vp.zoom).toFixed(1)}px)`);
  assert.ok(idPx * vp.zoom >= 9.5, `Rendered compact node id at ${vp.zoom}x must be >= 9.5px (got ${(idPx * vp.zoom).toFixed(1)}px)`);

  // Verify narrow media query prevents toolbar version badge clipping and popover overflow
  const narrowMediaIdx = css.indexOf('@media (max-width: 820px)');
  assert.ok(narrowMediaIdx >= 0, 'Missing narrow media query in dag-studio.css');
  const narrowBlock = css.slice(narrowMediaIdx);
  assert.match(narrowBlock, /\.dag-version-pill\s*\{[^}]*overflow:\s*visible/su);
  assert.doesNotMatch(narrowBlock, /\.dag-version-pill\s*\{[^}]*text-overflow:\s*ellipsis/su);
  assert.match(narrowBlock, /\.dag-options-popover\s*\{[^}]*left:\s*10px;[^}]*right:\s*10px;/su);
  assert.doesNotMatch(css, /\.dag-view-root \.dag-cpm-summary\s*\{[^}]*overflow-x:\s*auto/su);

  // Verify canvas preserves drag, overview, fit-width, focus, and enables narrow vertical scroll-pan
  assert.match(canvasSrc, /is-compact-zoom/u);
  assert.match(canvasSrc, /panOnScroll=\{maxCols <= 2\}/u);
  assert.match(canvasSrc, /nodesDraggable/u);
  assert.match(canvasSrc, /data-testid="dag-fit-width"/u);
  assert.match(canvasSrc, /data-testid="dag-fit-all"/u);
  assert.match(canvasSrc, /data-testid="dag-locate-active"/u);

  // Verify TaskDagView wires estimate toggle into both CpmSummaryBar and DagGraphControls
  assert.match(taskDagSrc, /showScheduleEstimates/u);
  assert.match(subViewsSrc, /data-testid="dag-opt-toggle-estimates"/u);
});
