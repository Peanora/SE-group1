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
  AlertTriangle,
  CheckCircle2,
  Flag,
  FolderGit2,
  GitBranch,
  GripVertical,
  History,
  LayoutGrid,
  Lock,
  Maximize2,
  Minus,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Table2,
  Trash2,
  Undo2,
  Wrench,
  X,
} from 'lucide-react';
import { studioApi } from './api';
import type {
  GitRepoInspection,
  WorkflowGraphDraft,
  WorkflowNodeConfig,
  WorkflowNodeKind,
  WorkflowRole,
  WorkflowValidationReport,
  WorkflowVersionRecord,
} from './types';
import {
  applyPresetToDraft,
  computeWorkflowPositions,
  CORE_LOCKED_IDS,
  createCustomNodeTemplate,
  iconForWorkflowNode,
  KIND_OPTIONS,
  phaseZoneOf,
  ROLE_OPTIONS,
  runClientLiveChecks,
  WF_NODE_H,
  WF_NODE_W,
  type PhaseZoneKey,
} from './workflow-editor-helpers';

interface EditorFlowNodeData extends Record<string, unknown> {
  node: WorkflowNodeConfig;
  isCore: boolean;
  isSelected: boolean;
  isImpacted: boolean;
  hasError: boolean;
}

interface EditorZoneBandData extends Record<string, unknown> {
  zoneKey: PhaseZoneKey;
  index: number;
  title: string;
  hint: string;
  width: number;
  height: number;
}

type EditorAnyNode = Node<EditorFlowNodeData, 'wfNode'> | Node<EditorZoneBandData, 'wfZone'>;

interface EditorEdgeData extends Record<string, unknown> {
  isSelected: boolean;
  isImpacted: boolean;
  onInsertBetween: (source: string, target: string) => void;
  onDeleteEdge: (source: string, target: string) => void;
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
  const { node, isCore, isSelected, isImpacted, hasError } = data;
  const zone = phaseZoneOf(node.id);
  const iconMeta = iconForWorkflowNode(node);
  const Icon = iconMeta.icon;
  const cls = [
    'wf-rf-node',
    `wf-zone-${zone.key}`,
    !node.enabled ? 'is-disabled' : '',
    isSelected ? 'is-selected' : '',
    isImpacted ? 'is-impacted' : '',
    hasError ? 'is-error' : '',
  ].filter(Boolean).join(' ');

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
          {isCore && <span className="wf-rf-pill is-core">核心</span>}
          {!node.enabled && <span className="wf-rf-pill is-muted">跳过</span>}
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

function WorkflowCanvasInner({
  flowNodes,
  flowEdges,
  fitTick,
  focusNodeRequest,
  onNodesChange,
  onNodeDragStop,
  onConnect,
  onEdgeClick,
  onNodeClick,
  onPaneClick,
  onAutoLayout,
}: {
  flowNodes: EditorAnyNode[];
  flowEdges: Edge<EditorEdgeData>[];
  fitTick: number;
  focusNodeRequest: { id: string; tick: number } | null;
  onNodesChange: OnNodesChange<EditorAnyNode>;
  onNodeDragStop: (_evt: unknown, node: EditorAnyNode) => void;
  onConnect: (conn: Connection) => void;
  onEdgeClick: (_evt: React.MouseEvent, edge: Edge<EditorEdgeData>) => void;
  onNodeClick: (_evt: React.MouseEvent, node: EditorAnyNode) => void;
  onPaneClick: () => void;
  onAutoLayout: () => void;
}) {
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
    rfRef.current.setCenter(node.position.x + WF_NODE_W / 2, node.position.y + WF_NODE_H / 2, { zoom: 0.96, duration: 240 });
  }, [focusNodeRequest?.tick, focusNodeRequest?.id]);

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
        onNodesChange={onNodesChange}
        onNodeDragStop={onNodeDragStop}
        onConnect={onConnect}
        onEdgeClick={onEdgeClick}
        onNodeClick={onNodeClick}
        onPaneClick={onPaneClick}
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

export function WorkflowEditorPanel({
  projectId,
  onLaunchVersion,
  onToast,
}: {
  projectId: string;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const [draft, setDraft] = useState<WorkflowGraphDraft | null>(null);
  const [undoStack, setUndoStack] = useState<WorkflowGraphDraft[]>([]);
  const [redoStack, setRedoStack] = useState<WorkflowGraphDraft[]>([]);
  const [dirty, setDirty] = useState(false);

  const [versions, setVersions] = useState<WorkflowVersionRecord[]>([]);
  const [validation, setValidation] = useState<WorkflowValidationReport | null>(null);
  const [affectedIds, setAffectedIds] = useState<string[]>([]);
  const [repoInfo, setRepoInfo] = useState<GitRepoInspection | null>(null);
  const [lockLabel, setLockLabel] = useState('');
  const [editorMode, setEditorMode] = useState<'canvas' | 'table'>('canvas');
  const [selectedNodeId, setSelectedNodeId] = useState<string>('meeting');
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [fitTick, setFitTick] = useState(0);
  const [focusNodeRequest, setFocusNodeRequest] = useState<{ id: string; tick: number } | null>(null);
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [writePathDraft, setWritePathDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const mutateDraft = useCallback((updater: (prev: WorkflowGraphDraft) => WorkflowGraphDraft) => {
    setDraft(prev => {
      if (!prev) return prev;
      const next = updater(prev);
      if (next === prev) return prev;
      setUndoStack(stack => [...stack.slice(-24), prev]);
      setRedoStack([]);
      setDirty(true);
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack(stack => {
      if (!stack.length || !draft) return stack;
      const previous = stack[stack.length - 1];
      setRedoStack(r => [...r, draft]);
      setDraft(previous);
      setDirty(true);
      return stack.slice(0, -1);
    });
  }, [draft]);

  const handleRedo = useCallback(() => {
    setRedoStack(stack => {
      if (!stack.length || !draft) return stack;
      const restored = stack[stack.length - 1];
      setUndoStack(u => [...u, draft]);
      setDraft(restored);
      setDirty(true);
      return stack.slice(0, -1);
    });
  }, [draft]);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.getWorkflowDraft(projectId);
      setDraft(res.draft);
      setUndoStack([]);
      setRedoStack([]);
      setDirty(false);
      setVersions(res.versions || []);
      setValidation(res.validation);
      setPositions(computeWorkflowPositions(res.draft.nodes, res.validation?.layers));
      setFitTick(t => t + 1);
      if (res.draft.nodes.length && !res.draft.nodes.some(n => n.id === selectedNodeId)) {
        setSelectedNodeId(res.draft.nodes[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载工作流草稿失败');
    } finally {
      setBusy(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const removeEdge = useCallback((source: string, target: string) => {
    mutateDraft(prev => ({
      ...prev,
      nodes: prev.nodes.map(n =>
        n.id === target ? { ...n, dependsOn: n.dependsOn.filter(d => d !== source) } : n,
      ),
    }));
    setSelectedEdgeId(null);
    onToast?.(`已移除依赖连线：${source} → ${target}（可 Ctrl+Z 撤销）`);
  }, [mutateDraft, onToast]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isEditingText = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !isEditingText) {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedEdgeId && !isEditingText) {
        e.preventDefault();
        const [src, tgt] = selectedEdgeId.split('->');
        if (src && tgt) removeEdge(src, tgt);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, selectedEdgeId, removeEdge]);

  const updateNode = useCallback((id: string, patch: Partial<WorkflowNodeConfig>) => {
    mutateDraft(prev => ({
      ...prev,
      nodes: prev.nodes.map(n => (n.id === id ? { ...n, ...patch } : n)),
    }));
  }, [mutateDraft]);

  const addNodeFromLibrary = useCallback((kind: WorkflowNodeKind) => {
    if (!draft) return;
    const anchorId = draft.nodes.some(n => n.id === selectedNodeId) ? selectedNodeId : 'coding';
    const newNode = createCustomNodeTemplate(draft.nodes, kind, [anchorId]);
    mutateDraft(prev => {
      const nextNodes = [...prev.nodes];
      const releaseIdx = nextNodes.findIndex(n => n.id === 'release');
      if (releaseIdx >= 0) nextNodes.splice(releaseIdx, 0, newNode);
      else nextNodes.push(newNode);
      setPositions(computeWorkflowPositions(nextNodes));
      return { ...prev, nodes: nextNodes };
    });
    setSelectedNodeId(newNode.id);
    setSelectedEdgeId(null);
    setFocusNodeRequest(prev => ({ id: newNode.id, tick: (prev?.tick ?? 0) + 1 }));
    onToast?.(`已添加「${newNode.title}」，依赖前置节点 ${anchorId}`);
  }, [draft, selectedNodeId, mutateDraft, onToast]);

  const insertNodeBetween = useCallback((source: string, target: string) => {
    if (!draft) return;
    const newNode = createCustomNodeTemplate(draft.nodes, 'human_gate', [source]);
    mutateDraft(prev => {
      const nextNodes = prev.nodes.map(n => {
        if (n.id !== target) return n;
        const deps = n.dependsOn.filter(d => d !== source);
        if (!deps.includes(newNode.id)) deps.push(newNode.id);
        return { ...n, dependsOn: deps };
      });
      const tgtIdx = nextNodes.findIndex(n => n.id === target);
      if (tgtIdx >= 0) nextNodes.splice(tgtIdx, 0, newNode);
      else nextNodes.push(newNode);
      setPositions(computeWorkflowPositions(nextNodes));
      return { ...prev, nodes: nextNodes };
    });
    setSelectedNodeId(newNode.id);
    setSelectedEdgeId(null);
    setFocusNodeRequest(prev => ({ id: newNode.id, tick: (prev?.tick ?? 0) + 1 }));
    onToast?.(`已在 ${source} 与 ${target} 之间插入「${newNode.title}」`);
  }, [draft, mutateDraft, onToast]);

  const removeCustomNode = useCallback((id: string) => {
    if (CORE_LOCKED_IDS.has(id)) return;
    mutateDraft(prev => {
      const targetNode = prev.nodes.find(n => n.id === id);
      const upstream = targetNode?.dependsOn ?? [];
      const nextNodes = prev.nodes
        .filter(n => n.id !== id)
        .map(n => {
          if (!n.dependsOn.includes(id)) return n;
          const merged = [...new Set([...n.dependsOn.filter(d => d !== id), ...upstream])].filter(d => d !== n.id);
          return { ...n, dependsOn: merged };
        });
      setPositions(computeWorkflowPositions(nextNodes));
      return { ...prev, nodes: nextNodes };
    });
    if (selectedNodeId === id) setSelectedNodeId('intake');
  }, [mutateDraft, selectedNodeId]);

  const handleConnect = useCallback((conn: Connection) => {
    if (!conn.source || !conn.target || conn.source === conn.target) return;
    mutateDraft(prev => ({
      ...prev,
      nodes: prev.nodes.map(n => {
        if (n.id !== conn.target || n.dependsOn.includes(conn.source!)) return n;
        return { ...n, dependsOn: [...n.dependsOn, conn.source!] };
      }),
    }));
    onToast?.(`已连接依赖：${conn.source} → ${conn.target}`);
  }, [mutateDraft, onToast]);

  const handleEdgeClick = useCallback((_evt: React.MouseEvent, edge: Edge<EditorEdgeData>) => {
    setSelectedEdgeId(prev => (prev === edge.id ? null : edge.id));
  }, []);

  const handleNodesChange = useCallback<OnNodesChange<EditorAnyNode>>(changes => {
    const posUpdates: Record<string, { x: number; y: number }> = {};
    for (const ch of changes.getByType('position')) {
      if (ch.position && !ch.id.startsWith('wf-zone-')) {
        posUpdates[ch.id] = { x: Math.round(ch.position.x), y: Math.round(ch.position.y) };
      }
    }
    if (Object.keys(posUpdates).length > 0) {
      setPositions(prev => ({ ...prev, ...posUpdates }));
    }
  }, []);

  const handleNodeDragStop = useCallback((_evt: unknown, node: EditorAnyNode) => {
    if (node.type !== 'wfNode') return;
    setPositions(prev => ({ ...prev, [node.id]: { x: Math.round(node.position.x), y: Math.round(node.position.y) } }));
  }, []);

  const handleNodeClick = useCallback((_e: React.MouseEvent, node: EditorAnyNode) => {
    if (node.type !== 'wfNode') return;
    setSelectedNodeId(node.id);
    setSelectedEdgeId(null);
  }, []);

  const handlePaneClick = useCallback(() => {
    setSelectedEdgeId(null);
  }, []);

  const handleAutoLayout = useCallback(() => {
    if (!draft) return;
    setPositions(computeWorkflowPositions(draft.nodes, validation?.layers));
    setFitTick(t => t + 1);
  }, [draft, validation?.layers]);

  const handleApplyPreset = useCallback((preset: 'standard' | 'fast' | 'strict_gates') => {
    mutateDraft(prev => {
      const next = applyPresetToDraft(prev, preset);
      setPositions(computeWorkflowPositions(next.nodes));
      return next;
    });
    setFitTick(t => t + 1);
    const labels = { standard: '标准 10 节点', fast: '快速交付', strict_gates: '严格门禁' };
    onToast?.(`已套用「${labels[preset]}」预设模板`);
  }, [mutateDraft, onToast]);

  const handleLoadVersionToDraft = useCallback((version: WorkflowVersionRecord) => {
    mutateDraft(() => {
      const cloned = structuredClone(version.graph);
      setPositions(computeWorkflowPositions(cloned.nodes));
      return cloned;
    });
    setFitTick(t => t + 1);
    onToast?.(`已将 ${version.versionTag} 载入草稿，可继续修改并锁版`);
  }, [mutateDraft, onToast]);

  const handleInspectRepo = async () => {
    if (!draft?.targetRepoPath?.trim()) {
      setError('请先填写本地 Git 仓库绝对路径');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { repo } = await studioApi.inspectGitRepo(draft.targetRepoPath.trim());
      setRepoInfo(repo);
      mutateDraft(prev => ({ ...prev, targetRepoPath: repo.repoPath, sourceCommit: repo.sourceCommit }));
      onToast?.(`已检测仓库（${repo.techStack || 'git'}）：分支 ${repo.defaultBranch} · 提交 ${repo.sourceCommit.slice(0, 8)} · ${repo.existingPaths.length} 个文件`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Git 仓库检测失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAndValidate = async (changedNodeIds: string[] = []) => {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.saveWorkflowDraft(projectId, draft, changedNodeIds);
      setDraft(res.draft);
      setDirty(false);
      setVersions(res.versions || []);
      setValidation(res.validation);
      setAffectedIds(res.impact?.affectedDownstreamIds || []);
      onToast?.(res.validation.valid ? '工作流草稿已保存，三层校验全部通过' : '草稿已保存，但存在阻断校验错误');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存草稿失败');
    } finally {
      setBusy(false);
    }
  };

  const handleLockVersion = async () => {
    if (!draft) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.saveWorkflowDraft(projectId, draft);
      const { version } = await studioApi.lockWorkflowVersion(projectId, lockLabel.trim() || `定制流程 (${draft.executionMode})`);
      setLockLabel('');
      await load();
      onToast?.(`已锁定不可变工作流版本 ${version.versionTag}（SHA ${version.graphSha256.slice(0, 8)}）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '锁版失败');
    } finally {
      setBusy(false);
    }
  };

  const focusNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
    setEditorMode('canvas');
    setFocusNodeRequest(prev => ({ id: nodeId, tick: (prev?.tick ?? 0) + 1 }));
  }, []);

  const liveIssues = useMemo(() => (draft ? runClientLiveChecks(draft) : []), [draft]);
  const affectedSet = useMemo(() => new Set(affectedIds), [affectedIds]);
  const errorNodeSet = useMemo(() => {
    const set = new Set<string>();
    for (const i of validation?.issues ?? []) if (i.level === 'error' && i.nodeId) set.add(i.nodeId);
    for (const i of liveIssues) if (i.level === 'error' && i.nodeId) set.add(i.nodeId);
    return set;
  }, [validation, liveIssues]);

  const flowNodes = useMemo<EditorAnyNode[]>(() => {
    if (!draft) return [];
    const fallback = computeWorkflowPositions(draft.nodes, validation?.layers);
    const resolvedPos = new Map<string, { x: number; y: number }>();
    for (const n of draft.nodes) {
      resolvedPos.set(n.id, positions[n.id] || fallback[n.id] || { x: 24, y: 24 });
    }

    // Build dynamic 3-phase backdrop zones so greenfield ordering rules are visually unmistakable
    const zoneSpecs: { key: PhaseZoneKey; title: string; hint: string; memberIds: string[] }[] = [
      { key: 'pre', title: '需求与设计区', hint: '前置阶段 · 须早于编码', memberIds: [] },
      { key: 'dev', title: '开发与自定义扩展区', hint: '核心编码与自测', memberIds: [] },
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
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x + WF_NODE_W);
        maxY = Math.max(maxY, p.y + WF_NODE_H);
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
        isCore: CORE_LOCKED_IDS.has(n.id),
        isSelected: selectedNodeId === n.id,
        isImpacted: affectedSet.has(n.id),
        hasError: errorNodeSet.has(n.id),
      },
    }));

    return [...zoneNodes, ...cardNodes];
  }, [draft, positions, validation?.layers, selectedNodeId, affectedSet, errorNodeSet]);

  const flowEdges = useMemo<Edge<EditorEdgeData>[]>(() => {
    if (!draft) return [];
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
            onInsertBetween: insertNodeBetween,
            onDeleteEdge: removeEdge,
          },
          style: { stroke, strokeWidth: isSelected ? 2.5 : impacted ? 2.1 : 1.7 },
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
        });
      }
    }
    return list;
  }, [draft, affectedSet, selectedEdgeId, insertNodeBetween, removeEdge]);

  if (!draft) {
    return (
      <div className="st-empty">
        <RefreshCw size={22} className="st-spin" />
        <p>正在加载工作流设计器…</p>
      </div>
    );
  }

  const serverErrors = (validation?.issues ?? []).filter(i => i.level === 'error');
  const liveErrors = liveIssues.filter(i => i.level === 'error');
  const totalErrors = Math.max(serverErrors.length, liveErrors.length);
  const isValidNow = (validation ? validation.valid : true) && liveErrors.length === 0;
  const selectedNode = draft.nodes.find(n => n.id === selectedNodeId) ?? draft.nodes[0] ?? null;
  const candidateDeps = selectedNode
    ? draft.nodes.filter(n => n.id !== selectedNode.id && !selectedNode.dependsOn.includes(n.id))
    : [];

  const handleAddWritePath = (raw: string) => {
    if (!selectedNode) return;
    const parts = raw.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const merged = [...new Set([...(selectedNode.writePaths || []), ...parts])];
    updateNode(selectedNode.id, { writePaths: merged });
    setWritePathDraft('');
  };

  return (
    <div className="wf-ide-root" data-testid="workflow-editor-panel">
      {/* Compact Single-Line IDE Toolbar */}
      <div className="wf-ide-toolbar">
        <div className="wf-ide-toolbar-left">
          <select
            className="wf-tb-select"
            data-testid="wf-execution-mode"
            aria-label="研发模式"
            value={draft.executionMode}
            onChange={e => {
              const mode = e.target.value === 'brownfield' ? 'brownfield' : 'greenfield';
              mutateDraft(prev => ({
                ...prev,
                executionMode: mode,
                nodes: prev.nodes.map(n => (n.id === 'e2e_test' ? { ...n, enabled: mode === 'greenfield' } : n)),
              }));
            }}
          >
            <option value="greenfield">绿地新建 (0→1 全栈)</option>
            <option value="brownfield">存量改造 (本地 Git 仓库)</option>
          </select>

          <div className="wf-tb-presets" role="group" aria-label="预设模板">
            <button type="button" className="wf-tb-chip" onClick={() => handleApplyPreset('standard')}>标准 10 步</button>
            <button type="button" className="wf-tb-chip" onClick={() => handleApplyPreset('fast')}>快速交付</button>
            <button type="button" className="wf-tb-chip" onClick={() => handleApplyPreset('strict_gates')}>严格门禁</button>
          </div>

          <label className="wf-tb-check" title="开启需求会议第 2 轮三席交叉质疑">
            <input
              type="checkbox"
              data-testid="wf-cross-critique-toggle"
              checked={draft.enableCrossCritique !== false}
              onChange={e => mutateDraft(prev => ({ ...prev, enableCrossCritique: e.target.checked }))}
            />
            <span>三席交叉质疑</span>
          </label>

          <label className="wf-tb-num" title="全局返工轮次上限">
            <span>返工上限</span>
            <input
              type="number"
              min={1}
              max={5}
              value={draft.maxReworkRounds}
              onChange={e => mutateDraft(prev => ({ ...prev, maxReworkRounds: Number(e.target.value) || 3 }))}
            />
          </label>
        </div>

        <div className="wf-ide-toolbar-right">
          <div className="st-segmented st-segmented-sm" role="tablist" aria-label="编辑模式切换">
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'canvas'}
              data-testid="wf-editor-view-canvas"
              onClick={() => setEditorMode('canvas')}
            >
              <GitBranch size={12} /> 画布
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'table'}
              data-testid="wf-editor-view-table"
              onClick={() => setEditorMode('table')}
            >
              <Table2 size={12} /> 表格
            </button>
          </div>

          <div className="wf-tb-history">
            <button type="button" className="st-icon-btn" onClick={handleUndo} disabled={!undoStack.length} title="撤销 (Ctrl+Z)">
              <Undo2 size={14} />
            </button>
            <button type="button" className="st-icon-btn" onClick={handleRedo} disabled={!redoStack.length} title="重做 (Ctrl+Shift+Z)">
              <Redo2 size={14} />
            </button>
          </div>

          <button
            type="button"
            className="st-btn st-btn-ghost st-btn-sm"
            data-testid="wf-validate-btn"
            onClick={() => void handleSaveAndValidate()}
            disabled={busy}
          >
            <CheckCircle2 size={13} /> {dirty ? '保存校验*' : '保存校验'}
          </button>

          <button
            type="button"
            className="st-btn st-btn-primary st-btn-sm"
            data-testid="wf-lock-btn"
            onClick={() => void handleLockVersion()}
            disabled={busy || totalErrors > 0}
          >
            <Lock size={13} /> 锁定版本
          </button>
        </div>
      </div>

      {error && (
        <div className="st-error-bar">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} aria-label="关闭"><X size={14} /></button>
        </div>
      )}

      {draft.executionMode === 'brownfield' && (
        <div className="wf-repo-strip" data-testid="wf-brownfield-box">
          <div className="wf-repo-row">
            <FolderGit2 size={14} />
            <input
              type="text"
              data-testid="wf-repo-path-input"
              placeholder="输入本地 Git 仓库根目录绝对路径，例如 E:\my-node-project"
              value={draft.targetRepoPath || ''}
              onChange={e => mutateDraft(prev => ({ ...prev, targetRepoPath: e.target.value }))}
            />
            <button type="button" className="st-btn st-btn-sm st-btn-ghost" data-testid="wf-inspect-repo-btn" onClick={() => void handleInspectRepo()} disabled={busy}>
              检测仓库与测试
            </button>
          </div>
          {repoInfo && (
            <div className="wf-repo-meta">
              {repoInfo.techStack && <span>技术栈 <code>{repoInfo.techStack}</code></span>}
              <span>分支 <code>{repoInfo.defaultBranch}</code></span>
              <span>基线 <code>{repoInfo.sourceCommit.slice(0, 10)}</code></span>
              <span>跟踪文件 <strong>{repoInfo.existingPaths.length}</strong></span>
              <span>测试命令 <code>{repoInfo.testCommands.map(t => t.command).join(', ') || 'npm test'}</code></span>
            </div>
          )}
        </div>
      )}

      {(validation || liveIssues.length > 0) && (
        <div
          className={`wf-validation-strip ${isValidNow ? 'is-valid' : 'is-invalid'}`}
          data-testid="wf-validation-box"
        >
          <div className="wf-val-head">
            {isValidNow ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
            <strong>
              {isValidNow
                ? '三层校验通过（无环 / 阶段顺序合法 / 写路径无冲突）'
                : `存在 ${totalErrors} 项阻断错误（点击定位节点修复）`}
            </strong>
            {dirty && <span className="wf-dirty-pill">有未保存更改</span>}
            {affectedIds.length > 0 && (
              <span className="wf-impact-badge">影响下游：{affectedIds.join(' → ')}</span>
            )}
          </div>
          {(liveIssues.length > 0 || (validation?.issues?.length ?? 0) > 0) && (
            <ul className="wf-val-list">
              {liveIssues.map(issue => (
                <li key={issue.id} className={`is-${issue.level}`}>
                  <AlertTriangle size={12} />
                  {issue.nodeId ? (
                    <button type="button" className="wf-val-jump" onClick={() => focusNode(issue.nodeId!)}>
                      <code>{issue.nodeId}</code> {issue.message}
                    </button>
                  ) : (
                    <span>{issue.message}</span>
                  )}
                </li>
              ))}
              {(validation?.issues ?? []).map(issue => (
                <li key={issue.id} className={`is-${issue.level}`}>
                  <AlertTriangle size={12} />
                  {issue.nodeId ? (
                    <button type="button" className="wf-val-jump" onClick={() => focusNode(issue.nodeId!)}>
                      <code>[{issue.layer.toUpperCase()}] {issue.nodeId}</code> {issue.message}（{issue.suggestion}）
                    </button>
                  ) : (
                    <span><code>[{issue.layer.toUpperCase()}]</code> {issue.message}（{issue.suggestion}）</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Full-Height 3-Column IDE Body */}
      <div className="wf-ide-body">
        <aside className="wf-left-rail">
          <div className="wf-rail-section">
            <div className="wf-rail-head">节点组件库</div>
            <div className="wf-palette-btns">
              <button type="button" className="wf-pal-btn" onClick={() => addNodeFromLibrary('human_gate')} disabled={busy}>
                <ShieldCheck size={14} />
                <div>
                  <strong>人工审批门禁</strong>
                  <span>暂停等待人工确认</span>
                </div>
                <Plus size={13} />
              </button>
              <button type="button" className="wf-pal-btn" onClick={() => addNodeFromLibrary('task')} disabled={busy}>
                <Wrench size={14} />
                <div>
                  <strong>自定义工程任务</strong>
                  <span>指定角色与写路径</span>
                </div>
                <Plus size={13} />
              </button>
              <button type="button" className="wf-pal-btn" onClick={() => addNodeFromLibrary('checkpoint')} disabled={busy}>
                <Flag size={14} />
                <div>
                  <strong>质量检查点</strong>
                  <span>验证节点或阶段门</span>
                </div>
                <Plus size={13} />
              </button>
            </div>
          </div>

          <div className="wf-rail-section wf-versions-section" data-testid="wf-versions-list">
            <div className="wf-rail-head">
              <span><History size={12} /> 已锁定版本 ({versions.length})</span>
            </div>
            <input
              type="text"
              className="wf-rail-lock-input"
              placeholder="下次锁版备注（可选）"
              value={lockLabel}
              onChange={e => setLockLabel(e.target.value)}
            />
            {versions.length === 0 ? (
              <p className="wf-rail-empty">校验通过后点击右上角「锁定版本」生成不可变快照，即可按该版本启动运行。</p>
            ) : (
              <div className="wf-version-list">
                {versions.map(v => (
                  <div key={v.id} className="wf-version-card">
                    <div className="wf-ver-top">
                      <strong>{v.versionTag}</strong>
                      <code>{v.graphSha256.slice(0, 7)}</code>
                    </div>
                    <div className="wf-ver-label" title={v.label}>{v.label}</div>
                    <div className="wf-ver-meta">
                      {v.graph.executionMode === 'brownfield' ? '存量' : '绿地'} · {v.graph.nodes.filter(n => n.enabled).length}/{v.graph.nodes.length} 启用
                    </div>
                    <div className="wf-ver-actions">
                      <button
                        type="button"
                        className="st-btn st-btn-ghost st-btn-sm"
                        title="载入草稿继续修改"
                        onClick={() => handleLoadVersionToDraft(v)}
                      >
                        <RotateCcw size={11} /> 载入
                      </button>
                      {onLaunchVersion && (
                        <button
                          type="button"
                          className="st-btn st-btn-primary st-btn-sm"
                          data-testid={`wf-launch-${v.versionTag}`}
                          disabled={busy}
                          onClick={() => void onLaunchVersion(v)}
                        >
                          <Play size={11} /> 启动
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>

        <div className="wf-center-stage">
          {editorMode === 'canvas' ? (
            <div className="wf-canvas-fill" data-testid="wf-canvas-editor">
              <ReactFlowProvider>
                <WorkflowCanvasInner
                  flowNodes={flowNodes}
                  flowEdges={flowEdges}
                  fitTick={fitTick}
                  focusNodeRequest={focusNodeRequest}
                  onNodesChange={handleNodesChange}
                  onNodeDragStop={handleNodeDragStop}
                  onConnect={handleConnect}
                  onEdgeClick={handleEdgeClick}
                  onNodeClick={handleNodeClick}
                  onPaneClick={handlePaneClick}
                  onAutoLayout={handleAutoLayout}
                />
              </ReactFlowProvider>
            </div>
          ) : (
            <div className="wf-table-scroll">
              <table className="wf-nodes-table">
                <thead>
                  <tr>
                    <th>启用</th>
                    <th>节点 ID 与名称</th>
                    <th>类型</th>
                    <th>负责角色</th>
                    <th>前置依赖 (dependsOn)</th>
                    <th>写入路径 (writePaths)</th>
                    <th>人工门禁</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {draft.nodes.map(node => {
                    const isCore = CORE_LOCKED_IDS.has(node.id);
                    const isImpacted = affectedSet.has(node.id);
                    return (
                      <tr
                        key={node.id}
                        className={`${!node.enabled ? 'is-disabled' : ''} ${isImpacted ? 'is-impacted' : ''} ${selectedNodeId === node.id ? 'is-selected' : ''}`}
                        onClick={() => setSelectedNodeId(node.id)}
                      >
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`启用 ${node.id}`}
                            checked={node.enabled}
                            disabled={isCore}
                            onChange={e => updateNode(node.id, { enabled: e.target.checked })}
                          />
                        </td>
                        <td>
                          <div className="wf-node-id-cell">
                            <code>{node.id}</code>
                            {isCore && <span className="wf-rf-pill is-core">核心</span>}
                            {isImpacted && <span className="wf-impact-pill">受影响</span>}
                          </div>
                          <input
                            type="text"
                            className="wf-inline-input"
                            value={node.title}
                            onChange={e => updateNode(node.id, { title: e.target.value })}
                          />
                        </td>
                        <td>
                          <select
                            className="wf-inline-select"
                            value={node.kind}
                            onChange={e => updateNode(node.id, { kind: e.target.value as WorkflowNodeKind })}
                          >
                            {KIND_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                          </select>
                        </td>
                        <td>
                          <select
                            className="wf-inline-select"
                            value={node.assignedRole}
                            onChange={e => updateNode(node.id, { assignedRole: e.target.value as WorkflowRole })}
                          >
                            {ROLE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                          </select>
                        </td>
                        <td>
                          <input
                            type="text"
                            className="wf-inline-input"
                            placeholder="逗号分隔，如 spec, planning"
                            value={node.dependsOn.join(', ')}
                            onChange={e => updateNode(node.id, {
                              dependsOn: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                            })}
                          />
                        </td>
                        <td>
                          <input
                            type="text"
                            className="wf-inline-input"
                            placeholder="如 src/, tests/"
                            value={(node.writePaths || []).join(', ')}
                            onChange={e => updateNode(node.id, {
                              writePaths: e.target.value.split(/[,，\s]+/u).map(s => s.trim()).filter(Boolean),
                            })}
                          />
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <input
                            type="checkbox"
                            aria-label={`人工门禁 ${node.id}`}
                            checked={node.requireHumanApproval}
                            onChange={e => updateNode(node.id, { requireHumanApproval: e.target.checked })}
                          />
                        </td>
                        <td>
                          {!isCore ? (
                            <button
                              type="button"
                              className="st-icon-btn"
                              title="删除节点"
                              onClick={() => removeCustomNode(node.id)}
                            >
                              <Trash2 size={13} />
                            </button>
                          ) : (
                            <span className="st-mono-muted">核心</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {selectedNode && (
          <aside className="wf-right-inspector" data-testid="wf-canvas-inspector">
            <div className="wf-node-inspector-head">
              <div>
                <div className="wf-insp-kicker">
                  <code>{selectedNode.id}</code>
                  <span className="wf-rf-pill">{phaseZoneOf(selectedNode.id).label}</span>
                  {CORE_LOCKED_IDS.has(selectedNode.id) && <span className="wf-rf-pill is-core">核心</span>}
                </div>
                <h4>{selectedNode.title || selectedNode.id}</h4>
              </div>
              {!CORE_LOCKED_IDS.has(selectedNode.id) && (
                <button
                  type="button"
                  className="st-icon-btn"
                  title="删除节点"
                  onClick={() => removeCustomNode(selectedNode.id)}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>

            <div className="wf-insp-scroll">
              <div className="wf-insp-toggles">
                <label className="wf-switch-row">
                  <span>启用该节点{CORE_LOCKED_IDS.has(selectedNode.id) ? '（必选）' : ''}</span>
                  <input
                    type="checkbox"
                    checked={selectedNode.enabled}
                    disabled={CORE_LOCKED_IDS.has(selectedNode.id)}
                    onChange={e => updateNode(selectedNode.id, { enabled: e.target.checked })}
                  />
                </label>
                <label className="wf-switch-row">
                  <span>完成后暂停等待人工审批</span>
                  <input
                    type="checkbox"
                    checked={selectedNode.requireHumanApproval}
                    onChange={e => updateNode(selectedNode.id, { requireHumanApproval: e.target.checked })}
                  />
                </label>
              </div>

              <label className="wf-insp-field">
                <span>节点名称</span>
                <input
                  type="text"
                  value={selectedNode.title}
                  onChange={e => updateNode(selectedNode.id, { title: e.target.value })}
                />
              </label>

              <div className="wf-insp-two">
                <label className="wf-insp-field">
                  <span>节点类型</span>
                  <select
                    value={selectedNode.kind}
                    onChange={e => updateNode(selectedNode.id, { kind: e.target.value as WorkflowNodeKind })}
                  >
                    {KIND_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </label>
                <label className="wf-insp-field">
                  <span>最大重试</span>
                  <input
                    type="number"
                    min={1}
                    max={5}
                    value={selectedNode.maxRetries ?? 2}
                    onChange={e => updateNode(selectedNode.id, { maxRetries: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })}
                  />
                </label>
              </div>

              <label className="wf-insp-field">
                <span>负责角色</span>
                <select
                  value={selectedNode.assignedRole}
                  onChange={e => updateNode(selectedNode.id, { assignedRole: e.target.value as WorkflowRole })}
                >
                  {ROLE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                </select>
              </label>

              <div className="wf-insp-field">
                <span>前置依赖（dependsOn）</span>
                <div className="wf-chip-picker">
                  {selectedNode.dependsOn.length === 0 && <span className="wf-chip-empty">无前置依赖（起始节点）</span>}
                  {selectedNode.dependsOn.map(depId => {
                    const depNode = draft.nodes.find(n => n.id === depId);
                    return (
                      <span key={depId} className="wf-dep-chip">
                        <button type="button" className="wf-dep-jump" onClick={() => focusNode(depId)} title="定位到该节点">
                          {depNode ? `${depNode.title} (${depId})` : depId}
                        </button>
                        <button
                          type="button"
                          className="wf-dep-del"
                          aria-label={`移除前置依赖 ${depId}`}
                          onClick={() => updateNode(selectedNode.id, { dependsOn: selectedNode.dependsOn.filter(d => d !== depId) })}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    );
                  })}
                </div>
                {candidateDeps.length > 0 && (
                  <select
                    aria-label="添加前置依赖"
                    value=""
                    onChange={e => {
                      const val = e.target.value;
                      if (val) updateNode(selectedNode.id, { dependsOn: [...selectedNode.dependsOn, val] });
                    }}
                  >
                    <option value="">+ 选择上游节点添加依赖…</option>
                    {candidateDeps.map(n => (
                      <option key={n.id} value={n.id}>{n.title || n.id} ({n.id})</option>
                    ))}
                  </select>
                )}
              </div>

              <div className="wf-insp-field">
                <span>写入路径范围（并行冲突检测）</span>
                <div className="wf-chip-picker">
                  {(selectedNode.writePaths || []).length === 0 && <span className="wf-chip-empty">未限定路径</span>}
                  {(selectedNode.writePaths || []).map(p => (
                    <span key={p} className="wf-dep-chip is-path">
                      <code>{p}</code>
                      <button
                        type="button"
                        className="wf-dep-del"
                        aria-label={`移除写入路径 ${p}`}
                        onClick={() => updateNode(selectedNode.id, { writePaths: (selectedNode.writePaths || []).filter(item => item !== p) })}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
                <div className="wf-path-add-row">
                  <input
                    type="text"
                    placeholder="输入路径前缀回车，如 src/"
                    value={writePathDraft}
                    onChange={e => setWritePathDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ',') {
                        e.preventDefault();
                        handleAddWritePath(writePathDraft);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="st-btn st-btn-ghost st-btn-sm"
                    disabled={!writePathDraft.trim()}
                    onClick={() => handleAddWritePath(writePathDraft)}
                  >
                    添加
                  </button>
                </div>
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
