import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type OnNodesChange,
} from '@xyflow/react';
import {
  ArrowRight,
  GitBranch,
  GitMerge,
  GripVertical,
  LayoutGrid,
  Maximize2,
  Minus,
  Plus,
  Rocket,
  Trash2,
} from 'lucide-react';
import type { RunRecord, WorkflowGraphDraft, WorkflowNodeConfig } from '../types';
import {
  computeWorkflowPositions,
  describeNodeExecutionSupport,
  iconForWorkflowNode,
  isNodeRequiredForMode,
  nodeDimensionsFor,
  phaseZoneOf,
  type NodeExecutionSupport,
  type PhaseZoneKey,
} from '../workflow-editor-helpers';

export type NodePositionMap = Record<string, { x: number; y: number }>;

export interface FocusNodeRequest {
  id: string;
  tick: number;
}

export interface StagedBranchLanePreview {
  id: string;
  goal: string;
  branch: string;
  gate: string;
  isMvp: boolean;
  status?: string;
}

export interface StagedCodingPreview {
  mvp: StagedBranchLanePreview;
  branches: StagedBranchLanePreview[];
  extraCount: number;
  maxDevelopers: number;
  fromLiveRun: boolean;
}

export interface EditorFlowNodeData extends Record<string, unknown> {
  node: WorkflowNodeConfig;
  isCore: boolean;
  isSelected: boolean;
  isImpacted: boolean;
  hasError: boolean;
  execSupport: NodeExecutionSupport;
  stagedCoding?: StagedCodingPreview | null;
}

function gateLabel(startWhen?: string): string {
  if (startWhen === 'verified') return '验收后切分支';
  if (startWhen === 'contract') return '契约后并行';
  return '快检后切分支';
}

function deriveStagedCodingPreview(
  draft: WorkflowGraphDraft,
  currentRun?: RunRecord | null,
): StagedCodingPreview | null {
  if (draft.executionMode !== 'greenfield') return null;
  const rawStages = currentRun?.coordination?.stages ?? [];
  const maxDevelopers = currentRun?.stagePolicy?.maxDevelopers ?? 2;
  if (rawStages.length > 0) {
    const mapped: StagedBranchLanePreview[] = rawStages.map((s, idx) => ({
      id: s.id || `V${idx}`,
      goal: s.goal || (idx === 0 ? '最小可用 MVP 基线' : `阶段 V${idx} 迭代`),
      branch: idx === 0 ? 'main · MVP 基线' : `feat/${(s.id || `v${idx}`).toLowerCase()}`,
      gate: idx === 0 ? '入口 + 核心页 + 自测' : gateLabel(s.startWhen),
      isMvp: idx === 0,
      status: s.status,
    }));
    const [mvp, ...rest] = mapped;
    const branches = rest.length
      ? rest.slice(0, 2)
      : [{ id: 'V1', goal: '切出功能分支迭代与联调', branch: 'feat/v1-iteration', gate: '快检后切分支', isMvp: false }];
    return {
      mvp,
      branches,
      extraCount: Math.max(0, rest.length - 2),
      maxDevelopers,
      fromLiveRun: true,
    };
  }
  return {
    mvp: {
      id: 'V0',
      goal: '最小可用骨架 · 入口 + 核心页 + 自测',
      branch: 'main · MVP 基线',
      gate: '通过快检后切分支',
      isMvp: true,
    },
    branches: [
      { id: 'V1', goal: '核心业务模块（独立 Worktree 分支）', branch: 'feat/v1-core', gate: '按阶段切分支', isMvp: false },
      { id: 'V2', goal: '扩展视图与集成收口（独立 Worktree）', branch: 'feat/v2-ext', gate: '按阶段切分支', isMvp: false },
    ],
    extraCount: 0,
    maxDevelopers,
    fromLiveRun: false,
  };
}

export interface EditorZoneBandData extends Record<string, unknown> {
  zoneKey: PhaseZoneKey;
  index: number;
  title: string;
  hint: string;
  width: number;
  height: number;
}

export type EditorAnyNode = Node<EditorFlowNodeData, 'wfNode'> | Node<EditorZoneBandData, 'wfZone'>;

export interface EditorEdgeData extends Record<string, unknown> {
  isSelected: boolean;
  isImpacted: boolean;
  onInsertBetween: (source: string, target: string) => void;
  onDeleteEdge: (source: string, target: string) => void;
}

export function buildWorkflowFlowNodes({
  draft,
  positions,
  serverLayers,
  currentRun,
  selectedNodeId,
  affectedSet,
  errorNodeSet,
}: {
  draft: WorkflowGraphDraft;
  positions: NodePositionMap;
  serverLayers?: string[][];
  currentRun?: RunRecord | null;
  selectedNodeId: string;
  affectedSet: ReadonlySet<string>;
  errorNodeSet: ReadonlySet<string>;
}): EditorAnyNode[] {
  const fallback = computeWorkflowPositions(draft.nodes, serverLayers, draft.executionMode);
  const resolvedPos = new Map<string, { x: number; y: number }>();
  for (const n of draft.nodes) {
    resolvedPos.set(n.id, positions[n.id] || fallback[n.id] || { x: 24, y: 24 });
  }
  const stagedCoding = deriveStagedCodingPreview(draft, currentRun);

  // Build dynamic 3-phase backdrop zones so greenfield ordering rules are visually unmistakable
  const zoneSpecs: { key: PhaseZoneKey; title: string; hint: string; memberIds: string[] }[] = [
    { key: 'pre', title: '需求与设计区', hint: '前置阶段 · 须早于编码', memberIds: [] },
    {
      key: 'dev',
      title: draft.executionMode === 'greenfield' ? '分阶段 MVP 与分支并行研发区' : '开发与自定义扩展区',
      hint: '先建 V0 MVP 基线 → 切分支逐阶段推进',
      memberIds: [],
    },
    { key: 'verify', title: '独立验收与交付区', hint: '须晚于编码', memberIds: [] },
  ];
  for (const n of draft.nodes) {
    const z = phaseZoneOf(n.id).key;
    if (z === 'pre') zoneSpecs[0].memberIds.push(n.id);
    else if (z === 'verify') zoneSpecs[2].memberIds.push(n.id);
    else zoneSpecs[1].memberIds.push(n.id);
  }

  const zoneNodes: Node<EditorZoneBandData, 'wfZone'>[] = [];
  zoneSpecs.forEach((spec, idx) => {
    if (!spec.memberIds.length) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of spec.memberIds) {
      const p = resolvedPos.get(id)!;
      const dims = nodeDimensionsFor(id, draft.executionMode);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + dims.width);
      maxY = Math.max(maxY, p.y + dims.height);
    }
    zoneNodes.push({
      id: `wf-zone-${spec.key}`,
      type: 'wfZone',
      position: { x: minX - 18, y: minY - 38 },
      data: {
        zoneKey: spec.key,
        index: idx + 1,
        title: spec.title,
        hint: draft.executionMode === 'greenfield' ? spec.hint : '存量自由拓扑区',
        width: (maxX - minX) + 36,
        height: (maxY - minY) + 54,
      },
      draggable: false,
      selectable: false,
      focusable: false,
      zIndex: -1,
    });
  });

  const cardNodes: Node<EditorFlowNodeData, 'wfNode'>[] = draft.nodes.map(n => ({
    id: n.id,
    type: 'wfNode',
    position: resolvedPos.get(n.id)!,
    zIndex: selectedNodeId === n.id ? 4 : 2,
    data: {
      node: n,
      isCore: isNodeRequiredForMode(n.id, draft.executionMode),
      isSelected: selectedNodeId === n.id,
      isImpacted: affectedSet.has(n.id),
      hasError: errorNodeSet.has(n.id),
      execSupport: describeNodeExecutionSupport(n, draft.executionMode, draft.nodes),
      stagedCoding: n.id === 'coding' ? stagedCoding : null,
    },
  }));

  return [...zoneNodes, ...cardNodes];
}

export function buildWorkflowFlowEdges({
  draft,
  affectedSet,
  selectedEdgeId,
  onInsertBetween,
  onDeleteEdge,
}: {
  draft: WorkflowGraphDraft;
  affectedSet: ReadonlySet<string>;
  selectedEdgeId: string | null;
  onInsertBetween: (source: string, target: string) => void;
  onDeleteEdge: (source: string, target: string) => void;
}): Edge<EditorEdgeData>[] {
  const nodeIds = new Set(draft.nodes.map(n => n.id));
  const list: Edge<EditorEdgeData>[] = [];
  for (const node of draft.nodes) {
    for (const dep of node.dependsOn || []) {
      if (!nodeIds.has(dep)) continue;
      const edgeId = `${dep}->${node.id}`;
      const isSelected = selectedEdgeId === edgeId;
      const impacted = affectedSet.has(node.id);
      const stroke = isSelected ? '#4f46e5' : impacted ? '#d97706' : '#94a3b8';
      list.push({
        id: edgeId,
        source: dep,
        target: node.id,
        type: 'wfEdge',
        animated: impacted || isSelected,
        zIndex: isSelected ? 5 : 1,
        data: {
          isSelected,
          isImpacted: impacted,
          onInsertBetween,
          onDeleteEdge,
        },
        style: { stroke, strokeWidth: isSelected ? 2.5 : impacted ? 2.1 : 1.7 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
      });
    }
  }
  return list;
}

const WorkflowZoneBackdrop = memo(function WorkflowZoneBackdrop({ data }: NodeProps<Node<EditorZoneBandData, 'wfZone'>>) {
  return (
    <div
      className={`wf-zone-band is-${data.zoneKey}`}
      style={{ width: data.width, height: data.height }}
    >
      <div className="wf-zone-head">
        <span className="wf-zone-num">{String(data.index).padStart(2, '0')}</span>
        <strong>{data.title}</strong>
        <span>{data.hint}</span>
      </div>
    </div>
  );
});

const WorkflowFlowNode = memo(function WorkflowFlowNode({ data }: NodeProps<Node<EditorFlowNodeData, 'wfNode'>>) {
  const { node, isCore, isSelected, isImpacted, hasError, execSupport, stagedCoding } = data;
  const zone = phaseZoneOf(node.id);
  const iconMeta = iconForWorkflowNode(node);
  const Icon = iconMeta.icon;
  const scopeLimited = node.enabled && (execSupport.executable === 'unsupported' || execSupport.executable === 'ignored');
  const cls = [
    'wf-rf-node',
    `wf-zone-${zone.key}`,
    stagedCoding ? 'is-staged-coding' : '',
    !node.enabled ? 'is-disabled' : '',
    isSelected ? 'is-selected' : '',
    isImpacted ? 'is-impacted' : '',
    hasError ? 'is-error' : '',
  ].filter(Boolean).join(' ');

  if (stagedCoding) {
    return (
      <div className={cls} data-testid={`wf-canvas-node-${node.id}`}>
        <Handle type="target" position={Position.Left} className="wf-rf-handle wf-rf-handle-in" />
        <div className="wf-rf-top">
          <span className="wf-rf-grip"><GripVertical size={12} /></span>
          <span className={`dag-role-ico wf-role-ico dag-tone-${iconMeta.tone}`}>
            <Icon size={13} />
          </span>
          <div className="wf-rf-id-stack">
            <code>{node.id} · {node.title || 'MVP 基线 → 切分支分阶段并行研发'}</code>
            <span>{stagedCoding.fromLiveRun ? '已关联当前运行分阶段计划' : '阶段式研发模板 · 先做 MVP 再切分支推进'}</span>
          </div>
          <div className="wf-rf-badges">
            {isCore && <span className="wf-rf-pill is-core">必选</span>}
            <span className="wf-rf-pill is-staged-tag">MVP → 切分支</span>
            <span className="wf-rf-pill">并行 ≤ {stagedCoding.maxDevelopers} 席</span>
            {node.requireHumanApproval && <span className="wf-rf-pill is-gate">门禁</span>}
            {isImpacted && <span className="wf-rf-pill is-impact">受影响</span>}
          </div>
        </div>
        <div className="wf-staged-rail" data-testid="wf-coding-staged-rail">
          <div className="wf-staged-mvp">
            <div className="wf-staged-chip-head">
              <Rocket size={12} />
              <strong>{stagedCoding.mvp.id} · MVP 基线</strong>
            </div>
            <div className="wf-staged-goal" title={stagedCoding.mvp.goal}>{stagedCoding.mvp.goal}</div>
            <div className="wf-staged-foot">
              <code>{stagedCoding.mvp.branch}</code>
              <span>{stagedCoding.mvp.gate}</span>
            </div>
          </div>

          <div className="wf-staged-connector" aria-hidden="true">
            <GitBranch size={12} />
            <span>切分支</span>
            <ArrowRight size={11} />
          </div>

          <div className="wf-staged-branches">
            {stagedCoding.branches.map(br => (
              <div key={br.id} className="wf-staged-branch-card">
                <div className="wf-staged-branch-top">
                  <strong>{br.id}</strong>
                  <code>{br.branch}</code>
                  <span>{br.gate}</span>
                </div>
                <div className="wf-staged-branch-goal" title={br.goal}>{br.goal}</div>
              </div>
            ))}
            {stagedCoding.extraCount > 0 && (
              <div className="wf-staged-extra">+{stagedCoding.extraCount} 个后续阶段分支</div>
            )}
          </div>

          <div className="wf-staged-connector is-merge" aria-hidden="true">
            <GitMerge size={12} />
            <span>合并</span>
            <ArrowRight size={11} />
          </div>

          <div className="wf-staged-merge">
            <strong>阶段收口</strong>
            <span>增量审查 + 复盘</span>
            <em>→ 独立验收</em>
          </div>
        </div>
        <div className="wf-rf-meta">
          <span>{zone.label} · V0 基线后分阶段切独立 Worktree 开发</span>
          {node.writePaths?.length
            ? <span className="wf-rf-paths">写: {node.writePaths.join(', ')}</span>
            : <span>单节点重试 ≤ {node.maxRetries ?? 2}</span>}
        </div>
        <Handle type="source" position={Position.Right} className="wf-rf-handle wf-rf-handle-out" />
      </div>
    );
  }

  return (
    <div className={cls} data-testid={`wf-canvas-node-${node.id}`}>
      <Handle type="target" position={Position.Left} className="wf-rf-handle wf-rf-handle-in" />
      <div className="wf-rf-top">
        <span className="wf-rf-grip"><GripVertical size={12} /></span>
        <span className={`dag-role-ico wf-role-ico dag-tone-${iconMeta.tone}`}>
          <Icon size={13} />
        </span>
        <div className="wf-rf-id-stack">
          <code>{node.id}</code>
          <span>{node.assignedRole}</span>
        </div>
        <div className="wf-rf-badges">
          {isCore && <span className="wf-rf-pill is-core">必选</span>}
          {!node.enabled && <span className="wf-rf-pill is-muted">跳过</span>}
          {scopeLimited && (
            <span className="wf-rf-pill is-scope-warn" title={execSupport.detail}>
              {execSupport.executable === 'ignored' ? '未调度' : '不可执行'}
            </span>
          )}
          {node.requireHumanApproval && <span className="wf-rf-pill is-gate">门禁</span>}
          {isImpacted && <span className="wf-rf-pill is-impact">受影响</span>}
        </div>
      </div>
      <div className="wf-rf-title">{node.title || node.id}</div>
      <div className="wf-rf-meta">
        <span>{zone.label}</span>
        {node.writePaths?.length ? <span className="wf-rf-paths">写: {node.writePaths.join(', ')}</span> : <span>重试 ≤ {node.maxRetries ?? 2}</span>}
      </div>
      <Handle type="source" position={Position.Right} className="wf-rf-handle wf-rf-handle-out" />
    </div>
  );
});

const WorkflowSmartEdge = memo(function WorkflowSmartEdge(props: EdgeProps<Edge<EditorEdgeData>>) {
  const { source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data } = props;
  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 14, offset: 22,
  });

  return (
    <>
      <BaseEdge path={edgePath} markerEnd={markerEnd} style={style} interactionWidth={18} />
      {data?.isSelected && (
        <EdgeLabelRenderer>
          <div
            className="wf-edge-toolbar nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            <button
              type="button"
              className="wf-edge-btn is-insert"
              title="在此连线中间插入新节点"
              onClick={e => { e.stopPropagation(); data.onInsertBetween(source, target); }}
            >
              <Plus size={11} /> 插入节点
            </button>
            <button
              type="button"
              className="wf-edge-btn is-del"
              title="删除此依赖连线 (Delete)"
              onClick={e => { e.stopPropagation(); data.onDeleteEdge(source, target); }}
            >
              <Trash2 size={11} /> 删除
            </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

const EDITOR_NODE_TYPES = { wfNode: WorkflowFlowNode, wfZone: WorkflowZoneBackdrop };
const EDITOR_EDGE_TYPES = { wfEdge: WorkflowSmartEdge };

export interface WorkflowEditorCanvasProps {
  draft: WorkflowGraphDraft;
  positions: NodePositionMap;
  serverLayers?: string[][];
  currentRun?: RunRecord | null;
  selectedNodeId: string;
  selectedEdgeId: string | null;
  affectedSet: ReadonlySet<string>;
  errorNodeSet: ReadonlySet<string>;
  fitTick: number;
  focusNodeRequest: FocusNodeRequest | null;
  onPositionsChange: (updates: NodePositionMap) => void;
  onConnectNodes: (source: string, target: string) => void;
  onSelectNode: (nodeId: string) => void;
  onSelectEdge: (edgeId: string | null) => void;
  onInsertBetween: (source: string, target: string) => void;
  onDeleteEdge: (source: string, target: string) => void;
  onAutoLayout: () => void;
}

function WorkflowCanvasInner({
  draft,
  positions,
  serverLayers,
  currentRun,
  selectedNodeId,
  selectedEdgeId,
  affectedSet,
  errorNodeSet,
  fitTick,
  focusNodeRequest,
  onPositionsChange,
  onConnectNodes,
  onSelectNode,
  onSelectEdge,
  onInsertBetween,
  onDeleteEdge,
  onAutoLayout,
}: WorkflowEditorCanvasProps) {
  const flowNodes = useMemo(
    () => buildWorkflowFlowNodes({ draft, positions, serverLayers, currentRun, selectedNodeId, affectedSet, errorNodeSet }),
    [draft, positions, serverLayers, currentRun, selectedNodeId, affectedSet, errorNodeSet],
  );

  const flowEdges = useMemo(
    () => buildWorkflowFlowEdges({ draft, affectedSet, selectedEdgeId, onInsertBetween, onDeleteEdge }),
    [draft, affectedSet, selectedEdgeId, onInsertBetween, onDeleteEdge],
  );

  const rf = useReactFlow();
  const rfRef = useRef(rf);
  rfRef.current = rf;
  const nodesRef = useRef(flowNodes);
  nodesRef.current = flowNodes;

  const [zoomPct, setZoomPct] = useState(100);

  // Fit view ONLY when explicit layout tick increments (load / preset / auto-layout)
  useEffect(() => {
    const t = setTimeout(() => {
      rfRef.current.fitView({ padding: 0.1, maxZoom: 0.96, duration: 220 });
    }, 60);
    return () => clearTimeout(t);
  }, [fitTick]);

  // Pan to focused node ONLY when focusNodeRequest.tick increments — NEVER on edits/drags!
  useEffect(() => {
    if (!focusNodeRequest) return;
    const node = nodesRef.current.find(n => n.id === focusNodeRequest.id);
    if (!node) return;
    const dims = nodeDimensionsFor(node.id, draft.executionMode);
    rfRef.current.setCenter(node.position.x + dims.width / 2, node.position.y + dims.height / 2, { zoom: 0.96, duration: 240 });
  }, [focusNodeRequest?.tick, focusNodeRequest?.id, draft.executionMode]);

  const handleNodesChange = useCallback<OnNodesChange<EditorAnyNode>>(changes => {
    const posUpdates: NodePositionMap = {};
    for (const ch of changes.getByType('position')) {
      if (ch.position && !ch.id.startsWith('wf-zone-')) {
        posUpdates[ch.id] = { x: Math.round(ch.position.x), y: Math.round(ch.position.y) };
      }
    }
    if (Object.keys(posUpdates).length > 0) {
      onPositionsChange(posUpdates);
    }
  }, [onPositionsChange]);

  const handleNodeDragStop = useCallback((_evt: unknown, node: EditorAnyNode) => {
    if (node.type !== 'wfNode') return;
    onPositionsChange({ [node.id]: { x: Math.round(node.position.x), y: Math.round(node.position.y) } });
  }, [onPositionsChange]);

  const handleConnect = useCallback((conn: Connection) => {
    if (!conn.source || !conn.target || conn.source === conn.target) return;
    onConnectNodes(conn.source, conn.target);
  }, [onConnectNodes]);

  const handleEdgeClick = useCallback((_evt: React.MouseEvent, edge: Edge<EditorEdgeData>) => {
    onSelectEdge(selectedEdgeId === edge.id ? null : edge.id);
  }, [onSelectEdge, selectedEdgeId]);

  const handleNodeClick = useCallback((_evt: React.MouseEvent, node: EditorAnyNode) => {
    if (node.type !== 'wfNode') return;
    onSelectNode(node.id);
  }, [onSelectNode]);

  const handlePaneClick = useCallback(() => {
    onSelectEdge(null);
  }, [onSelectEdge]);

  return (
    <div className="wf-canvas-stage">
      <div className="wf-canvas-tip">
        拖拽右侧圆点连线 · 单击连线可选中并插入/删除 · Ctrl+Z 撤销
      </div>
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={EDITOR_NODE_TYPES}
        edgeTypes={EDITOR_EDGE_TYPES}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onConnect={handleConnect}
        onEdgeClick={handleEdgeClick}
        onNodeClick={handleNodeClick}
        onPaneClick={handlePaneClick}
        onMoveEnd={(_e, vp) => setZoomPct(Math.round(vp.zoom * 100))}
        fitView
        fitViewOptions={{ padding: 0.1, maxZoom: 0.96 }}
        minZoom={0.4}
        maxZoom={1.5}
        snapToGrid
        snapGrid={[12, 12]}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.1} color="#cbd5e1" />
      </ReactFlow>

      <div className="dag-zoom-bar" aria-label="设计器画布控制">
        <button type="button" onClick={() => rfRef.current.zoomOut({ duration: 140 })} title="缩小"><Minus size={14} /></button>
        <span>{zoomPct}%</span>
        <button type="button" onClick={() => rfRef.current.zoomIn({ duration: 140 })} title="放大"><Plus size={14} /></button>
        <div className="dag-zoom-sep" />
        <button type="button" onClick={() => rfRef.current.fitView({ padding: 0.1, maxZoom: 0.96, duration: 220 })} title="适配全图">
          <Maximize2 size={14} />
        </button>
        <div className="dag-zoom-sep" />
        <button type="button" onClick={onAutoLayout} title="重新自动排版节点">
          <LayoutGrid size={13} /> 自动排版
        </button>
      </div>
    </div>
  );
}

export function WorkflowEditorCanvas(props: WorkflowEditorCanvasProps) {
  return (
    <div className="wf-canvas-fill" data-testid="wf-canvas-editor">
      <ReactFlowProvider>
        <WorkflowCanvasInner {...props} />
      </ReactFlowProvider>
    </div>
  );
}
