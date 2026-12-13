import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { executionOrder, stepStatus } from '../frontend/studio/dag/flow-model.ts';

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

const DEFAULT_STAGE_IDS = [
  'intake', 'meeting', 'spec', 'planning', 'design_review',
  'coding', 'api_test', 'e2e_test', 'review', 'release',
];

function makeHumanGateNode(id, title, dependsOn, { enabled = true, assignedRole = 'product' } = {}) {
  return {
    id,
    kind: 'human_gate',
    title,
    enabled,
    assignedRole,
    requireHumanApproval: true,
    dependsOn,
    writePaths: [],
    maxRetries: 1,
  };
}

function buildMultiGateGreenfieldGraph(projectId = 'proj-p-gates') {
  const graph = createDefaultWorkflowGraphDraft({ projectId, executionMode: 'greenfield' });
  graph.nodes.splice(1, 0, makeHumanGateNode('business_signoff', '业务立项审批', ['intake']));
  graph.nodes.find(n => n.id === 'meeting').dependsOn = ['business_signoff'];

  graph.nodes.push(makeHumanGateNode('code_signoff', '编码提测审批', ['coding'], { assignedRole: 'review' }));
  graph.nodes.find(n => n.id === 'api_test').dependsOn = ['code_signoff'];

  graph.nodes.push(makeHumanGateNode('release_signoff', '发版放行审批', ['review'], { assignedRole: 'review' }));
  graph.nodes.find(n => n.id === 'release').dependsOn = ['release_signoff'];
  return graph;
}

function buildPausedSignoffRun(graph, overrides = {}) {
  return {
    id: 'run-p-1',
    projectId: 'proj-p-gates',
    status: 'awaiting_human',
    executionMode: 'greenfield',
    workflowVersionTag: 'v1.2',
    workflowGraph: graph,
    pendingHumanNodeId: 'business_signoff',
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
        summary: '已归档原始需求文档。',
      },
      business_signoff: {
        nodeId: 'business_signoff',
        title: '业务立项审批',
        agentRole: '人工审批门禁',
        mode: 'human_gate',
        attempt: 1,
        status: 'awaiting_approval',
        summary: '到达人工审批门禁「业务立项审批」，等待人工确认后继续。',
        inputContext: { kind: 'human_gate', dependsOn: ['intake'], nextNodeId: 'meeting' },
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
    ...overrides,
  };
}

test('greenfield executionOrder places custom human_gate nodes at pre-coding, post-coding, and pre-release slots without leaking non-gate custom nodes', () => {
  const graph = buildMultiGateGreenfieldGraph();
  const order = executionOrder({ executionMode: 'greenfield', workflowGraph: graph }, DEFAULT_STAGE_IDS);
  assert.deepEqual(order, [
    'intake', 'business_signoff', 'meeting', 'spec', 'planning', 'design_review',
    'coding', 'code_signoff', 'api_test', 'e2e_test', 'review', 'release_signoff', 'release',
  ]);

  // Consecutive custom gates stay strictly ordered between their dependencies
  const chained = createDefaultWorkflowGraphDraft({ projectId: 'proj-chain' });
  chained.nodes.push(makeHumanGateNode('gate_alpha', '初审审批', ['intake']));
  chained.nodes.push(makeHumanGateNode('gate_beta', '复审审批', ['gate_alpha']));
  chained.nodes.find(n => n.id === 'meeting').dependsOn = ['gate_beta'];
  const chainedOrder = executionOrder({ workflowGraph: chained }, DEFAULT_STAGE_IDS);
  assert.equal(chainedOrder.indexOf('intake') < chainedOrder.indexOf('gate_alpha'), true);
  assert.equal(chainedOrder.indexOf('gate_alpha') < chainedOrder.indexOf('gate_beta'), true);
  assert.equal(chainedOrder.indexOf('gate_beta') < chainedOrder.indexOf('meeting'), true);

  // Disabled custom human_gate remains at its dependency slot with skipped status
  const disabledGraph = buildMultiGateGreenfieldGraph('proj-disabled');
  disabledGraph.nodes.find(n => n.id === 'release_signoff').enabled = false;
  const disabledRun = { workflowGraph: disabledGraph };
  const disabledOrder = executionOrder(disabledRun, DEFAULT_STAGE_IDS);
  assert.equal(disabledOrder.indexOf('review') + 1, disabledOrder.indexOf('release_signoff'));
  assert.equal(disabledOrder.indexOf('release_signoff') + 1, disabledOrder.indexOf('release'));
  assert.equal(stepStatus(disabledRun, null, 'release_signoff'), 'skipped');

  // Negative: unexecutable custom task/checkpoint in greenfield does not enter executionOrder
  const withInvalidTask = createDefaultWorkflowGraphDraft({ projectId: 'proj-invalid-task' });
  withInvalidTask.nodes.push({
    id: 'custom_scan',
    kind: 'task',
    title: '未绑定扫描任务',
    enabled: true,
    assignedRole: 'testing',
    requireHumanApproval: false,
    dependsOn: ['spec'],
    writePaths: [],
  });
  withInvalidTask.nodes.find(n => n.id === 'planning').dependsOn = ['custom_scan'];
  assert.deepEqual(executionOrder({ workflowGraph: withInvalidTask }, DEFAULT_STAGE_IDS), DEFAULT_STAGE_IDS);

  // Negative: cyclic workflow graph falls back safely to defaults
  const cyclic = createDefaultWorkflowGraphDraft({ projectId: 'proj-cycle' });
  cyclic.nodes.find(n => n.id === 'spec').dependsOn = ['planning'];
  cyclic.nodes.find(n => n.id === 'planning').dependsOn = ['spec'];
  assert.deepEqual(executionOrder({ workflowGraph: cyclic }, DEFAULT_STAGE_IDS), DEFAULT_STAGE_IDS);
});

test('ExecutionFlowChart and NodeInspector show custom human_gate nodes with title, status, order, focus, and selectability', async () => {
  const { currentStage, stepsForRun } = await loadStudioModule('frontend/studio/ExecutionFlowChart.tsx');
  const { NodeInspector } = await loadStudioModule('frontend/studio/NodeInspector.tsx');

  const graph = buildMultiGateGreenfieldGraph();
  const run = buildPausedSignoffRun(graph);
  const steps = stepsForRun(run, run.automaticDelivery);

  assert.equal(currentStage(run, run.automaticDelivery), 'business_signoff');
  const signoffStep = steps.find(s => s.id === 'business_signoff');
  assert.ok(signoffStep, 'business_signoff must enter stepsForRun');
  assert.equal(signoffStep.label, '业务立项审批');
  assert.equal(signoffStep.status, 'awaiting_approval');
  assert.equal(signoffStep.kind, 'human_gate');
  assert.equal(signoffStep.stepNumber, 2);

  const html = renderToStaticMarkup(
    React.createElement(NodeInspector, {
      run,
      automatic: run.automaticDelivery,
      view: 'execution',
      pinnedStage: '',
      onStageSelect: () => {},
      busy: false,
      onRetryNode: async () => {},
    }),
  );

  // Track renders custom nodes in exact dependency order with aria-current on the blocking gate
  const intakePos = html.indexOf('data-testid="pipeline-node-intake"');
  const businessPos = html.indexOf('data-testid="pipeline-node-business_signoff"');
  const meetingPos = html.indexOf('data-testid="pipeline-node-meeting"');
  const codingPos = html.indexOf('data-testid="pipeline-node-coding"');
  const codeGatePos = html.indexOf('data-testid="pipeline-node-code_signoff"');
  const apiPos = html.indexOf('data-testid="pipeline-node-api_test"');
  const reviewPos = html.indexOf('data-testid="pipeline-node-review"');
  const releaseGatePos = html.indexOf('data-testid="pipeline-node-release_signoff"');
  const releasePos = html.indexOf('data-testid="pipeline-node-release"');

  assert.ok(intakePos >= 0 && intakePos < businessPos && businessPos < meetingPos);
  assert.ok(codingPos >= 0 && codingPos < codeGatePos && codeGatePos < apiPos);
  assert.ok(reviewPos >= 0 && reviewPos < releaseGatePos && releaseGatePos < releasePos);
  assert.match(html, /data-testid="pipeline-node-business_signoff"[^>]*aria-current="step"/u);
  assert.match(html, /data-testid="pipeline-node-business_signoff"[^>]*class="tf-waypoint is-awaiting_approval"/u);
  assert.match(html, /<h2>业务立项审批<\/h2>/u, 'NodeInspector heading must show custom title');
  assert.match(html, /<span class="tf-state is-awaiting_approval">待确认<\/span>/u);
  assert.match(html, /人工审批门禁/u);
  assert.doesNotMatch(html, /<h2>business_signoff<\/h2>/u, 'NodeInspector heading must not fall back to raw ID');

  // Inspecting another stage shows custom gate title on return link instead of raw ID
  const intakeHtml = renderToStaticMarkup(
    React.createElement(NodeInspector, {
      run,
      automatic: run.automaticDelivery,
      view: 'execution',
      pinnedStage: 'intake',
      onStageSelect: () => {},
      busy: false,
      onRetryNode: async () => {},
    }),
  );
  assert.match(intakeHtml, /<h2>原始需求<\/h2>/u);
  assert.match(intakeHtml, /回到业务立项审批/u);
  assert.doesNotMatch(intakeHtml, /回到business_signoff/u);

  // Selecting an upcoming pending custom gate resolves its title and pending status cleanly
  const futureGateHtml = renderToStaticMarkup(
    React.createElement(NodeInspector, {
      run,
      automatic: run.automaticDelivery,
      view: 'execution',
      pinnedStage: 'release_signoff',
      onStageSelect: () => {},
      busy: false,
      onRetryNode: async () => {},
    }),
  );
  assert.match(futureGateHtml, /<h2>发版放行审批<\/h2>/u);
  assert.match(futureGateHtml, /<span class="tf-state is-pending">待执行<\/span>/u);
  assert.doesNotMatch(futureGateHtml, /<h2>release_signoff<\/h2>/u);
});

test('status transitions and waiting_human normalization keep active custom gate highlighted across rounds', async () => {
  const { currentStage, stepsForRun } = await loadStudioModule('frontend/studio/ExecutionFlowChart.tsx');
  const { NodeInspector } = await loadStudioModule('frontend/studio/NodeInspector.tsx');

  const graph = buildMultiGateGreenfieldGraph();
  const runAtCodeGate = buildPausedSignoffRun(graph, {
    pendingHumanNodeId: 'code_signoff',
    currentNodeId: 'code_signoff',
    nodeTraces: {
      intake: { nodeId: 'intake', title: '原始需求', agentRole: '', mode: '', attempt: 1, status: 'passed' },
      business_signoff: { nodeId: 'business_signoff', title: '业务立项审批', agentRole: '人工审批门禁', mode: 'human_gate', attempt: 1, status: 'passed' },
      meeting: { nodeId: 'meeting', title: '需求会议', agentRole: '', mode: '', attempt: 1, status: 'passed' },
      spec: { nodeId: 'spec', title: '设计规格', agentRole: '', mode: '', attempt: 1, status: 'passed' },
      planning: { nodeId: 'planning', title: '任务拆解', agentRole: '', mode: '', attempt: 1, status: 'passed' },
      design_review: { nodeId: 'design_review', title: '设计评审', agentRole: '', mode: '', attempt: 1, status: 'passed' },
      coding: { nodeId: 'coding', title: '开发自测', agentRole: '', mode: '', attempt: 1, status: 'passed' },
      code_signoff: { nodeId: 'code_signoff', title: '编码提测审批', agentRole: '人工审批门禁', mode: 'human_gate', attempt: 1, status: 'waiting_human' },
    },
  });

  assert.equal(currentStage(runAtCodeGate, runAtCodeGate.automaticDelivery), 'code_signoff');
  const steps = stepsForRun(runAtCodeGate, runAtCodeGate.automaticDelivery);
  assert.equal(steps.find(s => s.id === 'business_signoff')?.status, 'passed');
  assert.equal(steps.find(s => s.id === 'code_signoff')?.status, 'waiting_human');

  const html = renderToStaticMarkup(
    React.createElement(NodeInspector, {
      run: runAtCodeGate,
      automatic: runAtCodeGate.automaticDelivery,
      view: 'execution',
      pinnedStage: '',
      onStageSelect: () => {},
      busy: false,
      onRetryNode: async () => {},
    }),
  );
  assert.match(html, /data-testid="pipeline-node-code_signoff"[^>]*aria-current="step"/u);
  assert.match(html, /data-testid="pipeline-node-code_signoff"[^>]*class="tf-waypoint is-awaiting_human"/u);
  assert.match(html, /<h2>编码提测审批<\/h2>/u);
  assert.match(html, /<span class="tf-state is-awaiting_human">待确认<\/span>/u);
});

test('preserves default 10-step, fast template, source mode, brownfield, legacy records, and DAG priority focus', async () => {
  const { stepsForRun, stageName, stageNameForRun } = await loadStudioModule('frontend/studio/ExecutionFlowChart.tsx');
  const { buildFullLifecycleGraph } = await loadStudioModule('frontend/studio/dag/layout.ts');
  const { findPriorityFocusAnchor } = await loadStudioModule('frontend/studio/dag/canvas-helpers.ts');

  // 1. Default 10 steps (null run) and baseline stepNumber preservation
  const defaultSteps = stepsForRun(null, null);
  assert.deepEqual(defaultSteps.map(s => s.id), DEFAULT_STAGE_IDS);
  assert.deepEqual(defaultSteps.map(s => s.stepNumber), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const withBaseline = stepsForRun(null, null, true);
  assert.equal(withBaseline.find(s => s.id === 'prd')?.stepNumber, null);
  assert.equal(withBaseline.filter(s => s.id !== 'prd').length, 10);

  // 2. Fast template (bypassed optional stages + optional custom gate)
  const fastGraph = createDefaultWorkflowGraphDraft({ projectId: 'proj-fast' });
  for (const id of ['meeting', 'planning', 'design_review']) {
    fastGraph.nodes.find(n => n.id === id).enabled = false;
  }
  fastGraph.nodes.push(makeHumanGateNode('fast_signoff', '快速立项审批', ['intake']));
  fastGraph.nodes.find(n => n.id === 'spec').dependsOn = ['fast_signoff'];
  fastGraph.nodes.find(n => n.id === 'coding').dependsOn = ['spec'];
  const fastRun = { workflowGraph: fastGraph, automaticDelivery: { workflowTemplate: 'fast', status: 'running' } };
  const fastSteps = stepsForRun(fastRun, fastRun.automaticDelivery);
  assert.ok(fastSteps.findIndex(s => s.id === 'intake') < fastSteps.findIndex(s => s.id === 'fast_signoff'));
  assert.ok(fastSteps.findIndex(s => s.id === 'fast_signoff') < fastSteps.findIndex(s => s.id === 'spec'));
  assert.equal(fastSteps.find(s => s.id === 'meeting')?.status, 'skipped');
  assert.equal(fastSteps.find(s => s.id === 'planning')?.status, 'skipped');
  assert.equal(fastSteps.find(s => s.id === 'design_review')?.status, 'skipped');

  // 3. Source baseline mode preserves meeting label
  const sourceSteps = stepsForRun({ nodeTraces: { meeting: { nodeId: 'meeting', status: 'passed', meetingAudit: { mode: 'source' } } } }, null);
  assert.equal(sourceSteps.find(s => s.id === 'meeting')?.label, '原文登记');

  // 4. Brownfield mode preserves labels, custom checkpoint/human_gate, and awaiting_human override
  const bfGraph = createDefaultWorkflowGraphDraft({ projectId: 'proj-bf', executionMode: 'brownfield', targetRepoPath: '/tmp/repo' });
  bfGraph.nodes.push(makeHumanGateNode('bf_signoff', '仓库合入审批', ['api_test'], { assignedRole: 'review' }));
  bfGraph.nodes.find(n => n.id === 'review').dependsOn = ['bf_signoff'];
  const bfRun = {
    id: 'run-bf',
    projectId: 'proj-bf',
    status: 'awaiting_human',
    executionMode: 'brownfield',
    workflowGraph: bfGraph,
    pendingHumanNodeId: 'bf_signoff',
    nodeTraces: {
      bf_signoff: { nodeId: 'bf_signoff', title: '仓库合入审批', agentRole: '', mode: '', attempt: 1, status: 'passed' },
    },
  };
  const bfSteps = stepsForRun(bfRun, null);
  assert.equal(bfSteps.find(s => s.id === 'api_test')?.label, '仓库测试');
  assert.equal(bfSteps.find(s => s.id === 'release')?.label, '分支交付');
  assert.equal(bfSteps.find(s => s.id === 'bf_signoff')?.label, '仓库合入审批');
  assert.equal(bfSteps.find(s => s.id === 'bf_signoff')?.status, 'awaiting_human');

  // 5. Legacy records without workflowGraph
  const legacyRun = { id: 'run-legacy', status: 'completed', nodeTraces: { intake: { nodeId: 'intake', status: 'passed' } } };
  assert.deepEqual(stepsForRun(legacyRun, null).map(s => s.id), DEFAULT_STAGE_IDS);
  const orphanGateRun = {
    id: 'run-orphan-gate',
    status: 'awaiting_human',
    pendingHumanNodeId: 'business_signoff',
    nodeTraces: {
      intake: { nodeId: 'intake', status: 'passed' },
      business_signoff: {
        nodeId: 'business_signoff',
        title: '业务立项审批',
        mode: 'human_gate',
        status: 'awaiting_approval',
        inputContext: { kind: 'human_gate', dependsOn: ['intake'], nextNodeId: 'meeting' },
      },
    },
  };
  const orphanSteps = stepsForRun(orphanGateRun, null);
  assert.equal(orphanSteps.findIndex(s => s.id === 'business_signoff'), 1);
  assert.equal(stageNameForRun('business_signoff', orphanGateRun), '业务立项审批');
  assert.deepEqual(['intake', 'spec'].map(stageName), ['原始需求', '设计规格']);

  // 6. Full-lifecycle DAG receives custom gate with waiting status and focuses it
  const signoffRun = buildPausedSignoffRun(buildMultiGateGreenfieldGraph());
  const fullGraph = buildFullLifecycleGraph({
    run: signoffRun,
    automatic: signoffRun.automaticDelivery,
    tasks: [],
    schedule: null,
    taskStatuses: {},
    layerCommits: [],
    expandTasks: true,
  });
  const dagGate = fullGraph.items.find(item => item.id === 'business_signoff');
  assert.ok(dagGate, 'Full-lifecycle DAG must include custom human_gate');
  assert.equal(dagGate.title, '业务立项审批');
  assert.equal(dagGate.status, 'waiting');
  assert.deepEqual(dagGate.dependsOn, ['intake']);
  assert.equal(findPriorityFocusAnchor(fullGraph.items)?.id, 'business_signoff');
});
