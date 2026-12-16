import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';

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

function createChainedGreenfieldGateDraft() {
  const draft = createDefaultWorkflowGraphDraft({ projectId: 'proj-q1', executionMode: 'greenfield' });
  const gateNode = {
    id: 'CUSTOM-01',
    kind: 'human_gate',
    title: '编码后人工审批',
    enabled: true,
    assignedRole: 'review',
    requireHumanApproval: true,
    dependsOn: ['coding'],
    writePaths: [],
    maxRetries: 1,
  };
  draft.nodes = draft.nodes.map(n => (n.id === 'api_test' ? { ...n, dependsOn: [gateNode.id] } : n));
  const releaseIdx = draft.nodes.findIndex(n => n.id === 'release');
  draft.nodes.splice(releaseIdx, 0, gateNode);
  return { draft, gateNode };
}

test('buildWorkflowFlowNodes and buildWorkflowFlowEdges project zones, custom gates, and ignore dangling deps', async () => {
  const { buildWorkflowFlowNodes, buildWorkflowFlowEdges } = await loadStudioModule(
    'frontend/studio/workflow-editor/WorkflowEditorCanvas.tsx',
  );
  const { draft, gateNode } = createChainedGreenfieldGateDraft();
  const noop = () => {};

  const flowNodes = buildWorkflowFlowNodes({
    draft,
    positions: {},
    selectedNodeId: gateNode.id,
    affectedSet: new Set(['api_test']),
    errorNodeSet: new Set(['review']),
  });
  const zoneIds = flowNodes.filter(n => n.type === 'wfZone').map(n => n.id);
  assert.deepEqual(zoneIds, ['wf-zone-pre', 'wf-zone-dev', 'wf-zone-verify']);

  const gateFlowNode = flowNodes.find(n => n.id === gateNode.id);
  assert.ok(gateFlowNode && gateFlowNode.type === 'wfNode');
  assert.equal(gateFlowNode.data.isSelected, true);
  assert.equal(gateFlowNode.data.execSupport.executable, 'full');

  const reviewFlowNode = flowNodes.find(n => n.id === 'review');
  assert.equal(reviewFlowNode.data.hasError, true);

  const flowEdges = buildWorkflowFlowEdges({
    draft,
    affectedSet: new Set(['api_test']),
    selectedEdgeId: 'coding->CUSTOM-01',
    onInsertBetween: noop,
    onDeleteEdge: noop,
  });
  const selectedEdge = flowEdges.find(e => e.id === 'coding->CUSTOM-01');
  const impactedEdge = flowEdges.find(e => e.id === 'CUSTOM-01->api_test');
  assert.equal(selectedEdge?.data?.isSelected, true);
  assert.equal(impactedEdge?.data?.isImpacted, true);

  // Negative case: brownfield zone hint, dangling dependency skipped, empty verify zone omitted
  const minimalBrownfield = {
    ...createDefaultWorkflowGraphDraft({ projectId: 'proj-q2', executionMode: 'brownfield', targetRepoPath: 'E:\\repo' }),
    nodes: [
      { id: 'intake', kind: 'stage', title: '需求录入', enabled: true, assignedRole: 'product', requireHumanApproval: false, dependsOn: ['ghost-node'] },
      { id: 'coding', kind: 'stage', title: '编码', enabled: true, assignedRole: 'coding', requireHumanApproval: false, dependsOn: ['intake'] },
    ],
  };
  const bfNodes = buildWorkflowFlowNodes({
    draft: minimalBrownfield,
    positions: {},
    selectedNodeId: 'coding',
    affectedSet: new Set(),
    errorNodeSet: new Set(),
  });
  const bfZones = bfNodes.filter(n => n.type === 'wfZone');
  assert.deepEqual(bfZones.map(z => z.id), ['wf-zone-pre', 'wf-zone-dev']);
  assert.equal(bfZones[0].data.hint, '存量自由拓扑区');

  const bfEdges = buildWorkflowFlowEdges({
    draft: minimalBrownfield,
    affectedSet: new Set(),
    selectedEdgeId: null,
    onInsertBetween: noop,
    onDeleteEdge: noop,
  });
  assert.deepEqual(bfEdges.map(e => e.id), ['intake->coding']);
});

test('summarizeValidationState distinguishes valid, pending revalidation, and blocking errors', async () => {
  const { summarizeValidationState } = await loadStudioModule(
    'frontend/studio/workflow-editor/WorkflowEditorHeader.tsx',
  );
  const validReport = { valid: true, issues: [], layers: [] };
  const warningOnly = [{ id: 'w1', level: 'warning', nodeId: 'CUSTOM-02', message: '范围提示' }];
  const liveErr = [{ id: 'e1', level: 'error', nodeId: 'coding', message: '缺仓库' }];
  const serverInvalid = {
    valid: false,
    issues: [{ id: 's1', level: 'error', layer: 'contract', nodeId: 'coding', message: '阻断', suggestion: '修复' }],
    layers: [],
  };

  const passSummary = summarizeValidationState(validReport, warningOnly, false);
  assert.equal(passSummary.validationTone, 'is-valid');
  assert.equal(passSummary.isServerValidatedPass, true);
  assert.equal(passSummary.blockingErrorCount, 0);

  const pendingSummary = summarizeValidationState(validReport, warningOnly, true);
  assert.equal(pendingSummary.validationTone, 'is-pending');
  assert.equal(pendingSummary.isPendingRevalidation, true);
  assert.equal(pendingSummary.isServerValidatedPass, false);

  const dirtyErrSummary = summarizeValidationState(validReport, liveErr, true);
  assert.equal(dirtyErrSummary.validationTone, 'is-invalid');
  assert.equal(dirtyErrSummary.blockingErrorCount, 1);

  const serverErrSummary = summarizeValidationState(serverInvalid, [], false);
  assert.equal(serverErrSummary.validationTone, 'is-invalid');
  assert.equal(serverErrSummary.blockingErrorCount, 1);
});

test('WorkflowEditorToolbar and WorkflowStatusBanners preserve selectors, modes, and error states', async () => {
  const {
    summarizeValidationState,
    WorkflowEditorToolbar,
    WorkflowStatusBanners,
  } = await loadStudioModule('frontend/studio/workflow-editor/WorkflowEditorHeader.tsx');
  const noop = () => {};
  const bfDraft = createDefaultWorkflowGraphDraft({
    projectId: 'proj-q3',
    executionMode: 'brownfield',
    targetRepoPath: 'E:\\sample-repo',
  });

  const toolbarHtml = renderToStaticMarkup(React.createElement(WorkflowEditorToolbar, {
    draft: bfDraft,
    editorMode: 'canvas',
    dirty: true,
    busy: false,
    canUndo: true,
    canRedo: false,
    lockDisabled: true,
    onExecutionModeChange: noop,
    onApplyPreset: noop,
    onPatchDraft: noop,
    onEditorModeChange: noop,
    onUndo: noop,
    onRedo: noop,
    onSaveAndValidate: noop,
    onLockVersion: noop,
  }));
  assert.match(toolbarHtml, /data-testid="wf-execution-mode"/u);
  assert.match(toolbarHtml, /data-testid="wf-cross-critique-toggle"/u);
  assert.match(toolbarHtml, /data-testid="wf-editor-view-canvas"/u);
  assert.match(toolbarHtml, /data-testid="wf-editor-view-table"/u);
  assert.match(toolbarHtml, /data-testid="wf-validate-btn"[^>]*>.*保存校验\*/u);
  assert.match(toolbarHtml, /data-testid="wf-lock-btn"[^>]*disabled/u);

  const validReport = { valid: true, issues: [], layers: [] };
  const bannerHtml = renderToStaticMarkup(React.createElement(WorkflowStatusBanners, {
    draft: bfDraft,
    dirty: false,
    busy: false,
    error: '仓库路径不可读',
    currentRun: { id: 'run-1', workflowVersionTag: 'v1.0', executionMode: 'brownfield' },
    repoInfo: {
      repoPath: 'E:\\sample-repo',
      techStack: 'node',
      defaultBranch: 'main',
      sourceCommit: '1234567890abcdef',
      existingPaths: ['package.json'],
      testCommands: [{ command: 'npm test' }],
    },
    validation: validReport,
    liveIssues: [],
    validationSummary: summarizeValidationState(validReport, [], false),
    affectedIds: ['api_test'],
    onDismissError: noop,
    onPatchDraft: noop,
    onInspectRepo: noop,
    onFocusNode: noop,
  }));
  assert.match(bannerHtml, /data-testid="wf-draft-scope-banner"/u);
  assert.match(bannerHtml, /data-testid="wf-current-run-version"/u);
  assert.match(bannerHtml, /data-testid="wf-executable-scope"/u);
  assert.match(bannerHtml, /data-testid="wf-editor-error"/u);
  assert.match(bannerHtml, /data-testid="wf-brownfield-box"/u);
  assert.match(bannerHtml, /data-testid="wf-repo-path-input"/u);
  assert.match(bannerHtml, /data-testid="wf-inspect-repo-btn"/u);
  assert.match(bannerHtml, /wf-validation-strip is-valid/u);

  // Negative case: greenfield hides brownfield repo strip and error bar when error is empty
  const gfDraft = createDefaultWorkflowGraphDraft({ projectId: 'proj-q4', executionMode: 'greenfield' });
  const gfBannerHtml = renderToStaticMarkup(React.createElement(WorkflowStatusBanners, {
    draft: gfDraft,
    dirty: false,
    busy: false,
    error: '',
    currentRun: null,
    repoInfo: null,
    validation: null,
    liveIssues: [],
    validationSummary: summarizeValidationState(null, [], false),
    affectedIds: [],
    onDismissError: noop,
    onPatchDraft: noop,
    onInspectRepo: noop,
    onFocusNode: noop,
  }));
  assert.doesNotMatch(gfBannerHtml, /wf-brownfield-box/u);
  assert.doesNotMatch(gfBannerHtml, /wf-editor-error/u);
  assert.doesNotMatch(gfBannerHtml, /wf-validation-box/u);
});

test('WorkflowEditorLeftRail preserves custom approval gate entry, version cards, and empty state', async () => {
  const { WorkflowEditorLeftRail } = await loadStudioModule(
    'frontend/studio/workflow-editor/WorkflowEditorLeftRail.tsx',
  );
  const noop = () => {};
  const gfDraft = createDefaultWorkflowGraphDraft({ projectId: 'proj-q5', executionMode: 'greenfield' });
  const version = {
    id: 'ver-1',
    versionTag: 'v1.0',
    label: '定制门禁流程',
    graphSha256: 'abcdef1234567890',
    graph: gfDraft,
  };

  const withVersionsHtml = renderToStaticMarkup(React.createElement(WorkflowEditorLeftRail, {
    executionMode: 'greenfield',
    versions: [version],
    currentRun: { id: 'run-2', workflowVersionId: 'ver-1', workflowVersionTag: 'v1.0' },
    lockLabel: '',
    busy: false,
    onLockLabelChange: noop,
    onAddNode: noop,
    onLoadVersionToDraft: noop,
    onLaunchVersion: async () => {},
  }));
  assert.match(withVersionsHtml, /人工审批门禁/u);
  assert.match(withVersionsHtml, /编码前\/验收前后暂停审批/u);
  assert.match(withVersionsHtml, /data-testid="wf-versions-list"/u);
  assert.match(withVersionsHtml, /data-testid="wf-launch-v1\.0"/u);
  assert.match(withVersionsHtml, /当前运行/u);

  // Negative case: empty versions + brownfield mode + no launch callback
  const emptyHtml = renderToStaticMarkup(React.createElement(WorkflowEditorLeftRail, {
    executionMode: 'brownfield',
    versions: [],
    currentRun: null,
    lockLabel: '备注',
    busy: true,
    onLockLabelChange: noop,
    onAddNode: noop,
    onLoadVersionToDraft: noop,
  }));
  assert.match(emptyHtml, /存量模式暂停等待审批/u);
  assert.match(emptyHtml, /生成不可变快照/u);
  assert.doesNotMatch(emptyHtml, /wf-launch-/u);
});

test('WorkflowNodesTable and WorkflowNodeInspector enforce required locks and custom gate validation hints', async () => {
  const { WorkflowNodesTable } = await loadStudioModule(
    'frontend/studio/workflow-editor/WorkflowNodesTable.tsx',
  );
  const { WorkflowNodeInspector } = await loadStudioModule(
    'frontend/studio/workflow-editor/WorkflowNodeInspector.tsx',
  );
  const noop = () => {};
  const { draft, gateNode } = createChainedGreenfieldGateDraft();

  const tableHtml = renderToStaticMarkup(React.createElement(WorkflowNodesTable, {
    nodes: draft.nodes,
    executionMode: 'greenfield',
    selectedNodeId: gateNode.id,
    affectedSet: new Set(['api_test']),
    onSelectNode: noop,
    onUpdateNode: noop,
    onRemoveNode: noop,
  }));
  assert.match(tableHtml, /class="wf-nodes-table"/u);
  assert.match(tableHtml, /aria-label="启用 coding"[^>]*disabled/u);
  assert.match(tableHtml, /aria-label="人工门禁 CUSTOM-01"/u);

  const validGateInspector = renderToStaticMarkup(React.createElement(WorkflowNodeInspector, {
    node: gateNode,
    allNodes: draft.nodes,
    executionMode: 'greenfield',
    onUpdateNode: noop,
    onRemoveNode: noop,
    onFocusNode: noop,
  }));
  assert.match(validGateInspector, /data-testid="wf-canvas-inspector"/u);
  assert.match(validGateInspector, /class="wf-exec-support-box is-full" data-testid="wf-node-exec-support"/u);
  assert.match(validGateInspector, /绿地人工门禁可执行/u);
  assert.match(validGateInspector, /title="删除节点"/u);

  // Negative cases: required stage cannot be deleted; unapproved custom human_gate warns user
  const codingNode = draft.nodes.find(n => n.id === 'coding');
  const requiredInspector = renderToStaticMarkup(React.createElement(WorkflowNodeInspector, {
    node: codingNode,
    allNodes: draft.nodes,
    executionMode: 'greenfield',
    onUpdateNode: noop,
    onRemoveNode: noop,
    onFocusNode: noop,
  }));
  assert.doesNotMatch(requiredInspector, /title="删除节点"/u);
  assert.match(requiredInspector, /当前模式必选/u);

  const invalidGate = { ...gateNode, requireHumanApproval: false };
  const invalidNodes = draft.nodes.map(n => (n.id === invalidGate.id ? invalidGate : n));
  const invalidGateInspector = renderToStaticMarkup(React.createElement(WorkflowNodeInspector, {
    node: invalidGate,
    allNodes: invalidNodes,
    executionMode: 'greenfield',
    onUpdateNode: noop,
    onRemoveNode: noop,
    onFocusNode: noop,
  }));
  assert.match(invalidGateInspector, /class="wf-exec-support-box is-warn" data-testid="wf-node-exec-support"/u);
  assert.match(invalidGateInspector, /须开启人工审批/u);
});

test('WorkflowEditorPanel split maintains clean boundaries without ReactFlow coupling, cycles, any, or ts-ignore', async () => {
  const panelPath = path.resolve(process.cwd(), 'frontend/studio/WorkflowEditorPanel.tsx');
  const subFiles = [
    'frontend/studio/workflow-editor/WorkflowEditorCanvas.tsx',
    'frontend/studio/workflow-editor/WorkflowEditorHeader.tsx',
    'frontend/studio/workflow-editor/WorkflowEditorLeftRail.tsx',
    'frontend/studio/workflow-editor/WorkflowNodesTable.tsx',
    'frontend/studio/workflow-editor/WorkflowNodeInspector.tsx',
  ];

  const panelSrc = await readFile(panelPath, 'utf8');
  assert.doesNotMatch(panelSrc, /@xyflow\/react/u, 'Container must delegate React Flow rendering to WorkflowEditorCanvas');
  assert.match(panelSrc, /window\.addEventListener\('keydown'/u, 'Keyboard shortcuts must remain wired');
  assert.match(panelSrc, /lockWorkflowVersion/u, 'Version lock flow must remain wired');
  assert.match(panelSrc, /createCustomNodeTemplate\(draft\.nodes, 'human_gate'/u, 'Edge insertion must keep human_gate entry');
  assert.ok(panelSrc.split(/\r?\n/u).length < 500, 'WorkflowEditorPanel container should stay well below monolithic size');

  for (const rel of [panelPath, ...subFiles.map(f => path.resolve(process.cwd(), f))]) {
    const src = await readFile(rel, 'utf8');
    assert.doesNotMatch(src, /@ts-ignore|@ts-expect-error|@ts-nocheck/u, `No TS suppression directives allowed in ${rel}`);
    assert.doesNotMatch(src, /:\s*any\b|\bas\s+any\b|<any>/u, `No explicit any allowed in ${rel}`);
  }

  for (const rel of subFiles) {
    const src = await readFile(path.resolve(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(src, /WorkflowEditorPanel/u, `Submodule ${rel} must not depend back on WorkflowEditorPanel`);
  }
});
