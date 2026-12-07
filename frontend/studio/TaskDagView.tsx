import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  getBezierPath,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  CheckCircle2,
  Circle,
  Clock,
  Database,
  Download,
  FileCode2,
  FileText,
  FlaskConical,
  Focus,
  GitBranch,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Maximize2,
  Minus,
  Palette,
  Plus,
  Server,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { renderMarkdownHtml } from './api';
import type { AutomaticDeliveryStatus, PlanTask, RunArtifact, RunRecord } from './types';

type TaskStatusKind = 'passed' | 'running' | 'failed' | 'planned';

type DagNodeData = {
  task: PlanTask;
  status: TaskStatusKind;
  statusLabel: string;
  selected: boolean;
  dimmed: boolean;
  httpSummary: string;
  browserSummary: string;
  onSelect: (id: string) => void;
};

type StageBandData = {
  index: number;
  title: string;
  count: number;
  parallel: boolean;
  bandWidth: number;
  bandHeight: number;
};

type DagNode = Node<DagNodeData, 'dagTask'>;
type StageBandNode = Node<StageBandData, 'stageBand'>;
type AnyDagNode = DagNode | StageBandNode;

type DagEdgeData = {
  rankSpan?: number;
  arcDir?: 1 | -1;
};

type DagEdge = Edge<DagEdgeData, 'dagEdge'>;

const NODE_WIDTH = 268;
const NODE_HEIGHT = 138;
const COL_GAP = 76;
const ROW_GAP = 26;
const BAND_PAD_X = 16;
const BAND_HEAD_H = 44;
const BAND_PAD_BOTTOM = 18;

function pickTaskRoleMeta(task: PlanTask): { icon: typeof Layers; tone: string } {
  const text = `${task.phase || ''} ${task.title || ''} ${task.owner || ''}`.toLowerCase();
  if (/数据|存储|sqlite|db|schema|model|持久/.test(text)) return { icon: Database, tone: 'amber' };
  if (/接口|api|后端|服务|路由|server|http/.test(text)) return { icon: Server, tone: 'blue' };
  if (/测试|验收|集成|联调|test|qa|verify/.test(text)) return { icon: FlaskConical, tone: 'emerald' };
  if (/样式|主题|视觉|动画|css|theme|style/.test(text)) return { icon: Palette, tone: 'violet' };
  if (/前端|页面|视图|看板|交互|ui|组件/.test(text)) return { icon: LayoutGrid, tone: 'sky' };
  return { icon: Layers, tone: 'slate' };
}

function resolveRunTaskStatus(run: RunRecord | null, automatic: AutomaticDeliveryStatus | null): {
  kind: TaskStatusKind;
  label: string;
  httpSummary: string;
  browserSummary: string;
} {
  const attempts = automatic?.attempts?.length ? automatic.attempts : (run?.automaticDelivery?.attempts ?? []);
  const accepted = attempts.some(a => a.routing === 'accepted' && a.status === 'passed');
  const last = attempts.at(-1);
  const httpSummary = last?.http ? `HTTP ${last.http.passed}/${last.http.passed + last.http.failed}` : '';
  const browserSummary = last?.browser ? `Edge ${last.browser.passed}/${last.browser.passed + last.browser.failed}` : '';
  const status = automatic?.status ?? run?.automaticDelivery?.status ?? run?.status ?? '';
  const stage = automatic?.stage ?? '';

  if (status === 'completed' || accepted) return { kind: 'passed', label: '已通过', httpSummary, browserSummary };
  if (['failed', 'stopped', 'interrupted'].includes(status)) return { kind: 'failed', label: '未通过', httpSummary, browserSummary };
  if (['running', 'queued'].includes(status) && ['coding', 'verification', 'testing', 'delivery'].includes(stage)) {
    return { kind: 'running', label: '执行中', httpSummary, browserSummary };
  }
  return { kind: 'planned', label: '待执行', httpSummary: '', browserSummary: '' };
}

function computeHorizontalLayout(tasks: PlanTask[]) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    inDegree.set(t.id, 0);
    children.set(t.id, []);
  }
  for (const t of tasks) {
    for (const dep of new Set(t.dependsOn ?? [])) {
      if (!byId.has(dep) || dep === t.id) continue;
      inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      children.get(dep)!.push(t.id);
    }
  }
  const rank = new Map<string, number>();
  const queue = tasks.filter(t => (inDegree.get(t.id) ?? 0) === 0).map(t => t.id);
  for (const id of queue) rank.set(id, 0);
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i];
    const r = rank.get(id) ?? 0;
    for (const next of children.get(id) ?? []) {
      rank.set(next, Math.max(rank.get(next) ?? 0, r + 1));
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) queue.push(next);
    }
  }
  for (const t of tasks) {
    if (!rank.has(t.id)) rank.set(t.id, 0);
  }

  const columns = new Map<number, PlanTask[]>();
  for (const t of tasks) {
    const r = rank.get(t.id) ?? 0;
    if (!columns.has(r)) columns.set(r, []);
    columns.get(r)!.push(t);
  }
  const sortedRanks = [...columns.keys()].sort((a, b) => a - b);
  const maxColCount = Math.max(1, ...sortedRanks.map(r => columns.get(r)!.length));
  const maxInnerHeight = maxColCount * NODE_HEIGHT + (maxColCount - 1) * ROW_GAP;
  const bandHeight = BAND_HEAD_H + maxInnerHeight + BAND_PAD_BOTTOM;
  const bandWidth = NODE_WIDTH + BAND_PAD_X * 2;
  const colPitch = bandWidth + COL_GAP;

  const positions = new Map<string, { x: number; y: number }>();
  const bands: { id: string; x: number; y: number; data: StageBandData }[] = [];

  for (let colIdx = 0; colIdx < sortedRanks.length; colIdx += 1) {
    const colTasks = columns.get(sortedRanks[colIdx])!;
    const colInnerH = colTasks.length * NODE_HEIGHT + (colTasks.length - 1) * ROW_GAP;
    const startY = BAND_HEAD_H + Math.round((maxInnerHeight - colInnerH) / 2);
    const bandX = colIdx * colPitch;
    const nodeX = bandX + BAND_PAD_X;
    for (let rowIdx = 0; rowIdx < colTasks.length; rowIdx += 1) {
      positions.set(colTasks[rowIdx].id, {
        x: nodeX,
        y: startY + rowIdx * (NODE_HEIGHT + ROW_GAP),
      });
    }
    const distinctPhases = [...new Set(colTasks.map(t => t.phase || t.workflowModule?.group || '').filter(Boolean))];
    const title = colTasks.length > 1
      ? (distinctPhases.length === 1 ? distinctPhases[0] : '并行开发阶段')
      : (distinctPhases[0] || (colIdx === 0 ? '基础底座' : colIdx === sortedRanks.length - 1 ? '集成收敛' : `阶段 ${colIdx + 1}`));
    bands.push({
      id: `stage-band-${colIdx}`,
      x: bandX,
      y: 0,
      data: {
        index: colIdx + 1,
        title,
        count: colTasks.length,
        parallel: colTasks.length > 1,
        bandWidth,
        bandHeight,
      },
    });
  }

  const parallelCount = bands.filter(b => b.data.parallel).reduce((sum, b) => sum + b.data.count, 0);
  return { positions, bands, ranks: rank, parallelCount };
}

function collectLineage(tasks: PlanTask[], rootId: string) {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    parents.set(t.id, [...(t.dependsOn ?? [])]);
    children.set(t.id, []);
  }
  for (const t of tasks) {
    for (const d of t.dependsOn ?? []) {
      if (children.has(d)) children.get(d)!.push(t.id);
    }
  }
  const walk = (map: Map<string, string[]>) => {
    const set = new Set<string>([rootId]);
    const q = [rootId];
    for (let i = 0; i < q.length; i += 1) {
      for (const next of map.get(q[i]) ?? []) {
        if (!set.has(next)) { set.add(next); q.push(next); }
      }
    }
    return set;
  };
  return { upstream: walk(parents), downstream: walk(children) };
}

const StageBand = memo(function StageBand({ data }: NodeProps<StageBandNode>) {
  return (
    <div
      className={`dag-band${data.parallel ? ' is-parallel' : ''}`}
      style={{ width: data.bandWidth, height: data.bandHeight }}
      aria-hidden="true"
    >
      <div className="dag-band-head">
        <span className="dag-band-num">{String(data.index).padStart(2, '0')}</span>
        <strong className="dag-band-title">{data.title}</strong>
        {data.parallel ? (
          <span className="dag-parallel-badge"><Sparkles size={10} /> {data.count} 路并行</span>
        ) : (
          <span className="dag-band-count">{data.count} 项</span>
        )}
      </div>
    </div>
  );
});

const DagTaskNode = memo(function DagTaskNode({ data }: NodeProps<DagNode>) {
  const { task, status, statusLabel, selected, dimmed, httpSummary, browserSummary, onSelect } = data;
  const phase = task.phase || task.workflowModule?.group || '工程任务';
  const reqs = task.requirementIds ?? [];
  const roleMeta = pickTaskRoleMeta(task);
  const RoleIcon = roleMeta.icon;

  return (
    <div
      className={`dag-node dag-status-${status}${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`}
      data-task={task.id}
      onClick={e => { e.stopPropagation(); onSelect(task.id); }}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(task.id); } }}
    >
      <Handle type="target" position={Position.Left} className="dag-handle" />

      <div className="dag-node-header">
        <span className={`dag-role-ico dag-tone-${roleMeta.tone}`}>
          <RoleIcon size={14} />
        </span>
        <div className="dag-header-meta">
          <span className="dag-node-id">{task.id}</span>
          <span className="dag-node-phase">{phase}</span>
        </div>
        <span className={`dag-pill dag-pill-${status}`}>
          {status === 'passed' && <CheckCircle2 size={11} />}
          {status === 'running' && <Loader2 size={11} className="st-spin" />}
          {status === 'failed' && <XCircle size={11} />}
          {status === 'planned' && <Circle size={10} />}
          {statusLabel}
        </span>
      </div>

      <div className="dag-node-body">
        <div className="dag-node-title">{task.workflowModule?.name || task.title}</div>
        {task.description && <div className="dag-node-desc">{task.description}</div>}
      </div>

      <div className="dag-node-foot">
        <div className="dag-foot-reqs">
          {reqs.slice(0, 2).map(r => <code key={r}>{r}</code>)}
          {reqs.length > 2 && <span className="dag-req-more">+{reqs.length - 2}</span>}
          {reqs.length === 0 && <span className="dag-foot-meta">{task.owner || '全栈'}</span>}
        </div>
        <span className="dag-foot-checks">
          {httpSummary || browserSummary ? [httpSummary, browserSummary].filter(Boolean).join(' · ') : (task.owner || '待派发')}
        </span>
      </div>

      <Handle type="source" position={Position.Right} className="dag-handle" />
    </div>
  );
});

const DagCurvedEdge = memo(function DagCurvedEdge(props: EdgeProps<DagEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data } = props;
  const span = data?.rankSpan ?? 1;
  let edgePath: string;
  if (span > 1 && Math.abs(targetY - sourceY) < 28) {
    const dir = data?.arcDir ?? 1;
    const arch = Math.min(198, 122 + (span - 1) * 24) * dir;
    const midY = (sourceY + targetY) / 2 + arch;
    const c1x = sourceX + (targetX - sourceX) * 0.22;
    const c2x = sourceX + (targetX - sourceX) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${c1x} ${midY}, ${c2x} ${midY}, ${targetX} ${targetY}`;
  } else {
    [edgePath] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, curvature: 0.32 });
  }
  return <BaseEdge path={edgePath} markerEnd={markerEnd} style={style} />;
});

const nodeTypes = { stageBand: StageBand, dagTask: DagTaskNode };
const edgeTypes = { dagEdge: DagCurvedEdge };

function CanvasInner({
  tasks,
  run,
  automatic,
  selectedId,
  focusLineage,
  onSelect,
}: {
  tasks: PlanTask[];
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  selectedId: string | null;
  focusLineage: boolean;
  onSelect: (id: string | null) => void;
}) {
  const rf = useReactFlow();
  const [zoomPct, setZoomPct] = useState(100);
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
  const layout = useMemo(() => computeHorizontalLayout(tasks), [tasks]);
  const lineage = useMemo(() => (selectedId ? collectLineage(tasks, selectedId) : null), [tasks, selectedId]);

  const nodes = useMemo<AnyDagNode[]>(() => {
    const bandNodes: StageBandNode[] = layout.bands.map(b => ({
      id: b.id,
      type: 'stageBand',
      position: { x: b.x, y: b.y },
      data: b.data,
      draggable: false,
      selectable: false,
      focusable: false,
      zIndex: -1,
    }));
    const taskNodes: DagNode[] = tasks.map(task => {
      const pos = layout.positions.get(task.id) ?? { x: 0, y: 0 };
      const inLineage = !focusLineage || !lineage || lineage.upstream.has(task.id) || lineage.downstream.has(task.id);
      return {
        id: task.id,
        type: 'dagTask',
        position: pos,
        zIndex: 2,
        data: {
          task,
          status: statusInfo.kind,
          statusLabel: statusInfo.label,
          selected: task.id === selectedId,
          dimmed: !inLineage,
          httpSummary: statusInfo.httpSummary,
          browserSummary: statusInfo.browserSummary,
          onSelect: id => onSelect(id),
        },
      };
    });
    return [...bandNodes, ...taskNodes];
  }, [tasks, layout, statusInfo, selectedId, focusLineage, lineage, onSelect]);

  const edges = useMemo<DagEdge[]>(() => {
    const byId = new Set(tasks.map(t => t.id));
    const list: DagEdge[] = [];
    let skipIndex = 0;
    for (const task of tasks) {
      for (const dep of new Set(task.dependsOn ?? [])) {
        if (!byId.has(dep) || dep === task.id) continue;
        const related = selectedId && (task.id === selectedId || dep === selectedId
          || (lineage && ((lineage.upstream.has(dep) && lineage.upstream.has(task.id))
            || (lineage.downstream.has(dep) && lineage.downstream.has(task.id)))));
        const dimmed = Boolean(focusLineage && selectedId && !related);
        const rankSpan = Math.max(1, (layout.ranks.get(task.id) ?? 0) - (layout.ranks.get(dep) ?? 0));
        const arcDir: 1 | -1 = rankSpan > 1 ? ((skipIndex++ % 2 === 0) ? 1 : -1) : 1;
        const stroke = related
          ? '#2563eb'
          : statusInfo.kind === 'passed'
            ? '#10b981'
            : statusInfo.kind === 'running'
              ? '#2563eb'
              : statusInfo.kind === 'failed'
                ? '#ef4444'
                : '#cbd5e1';
        list.push({
          id: `${dep}->${task.id}`,
          source: dep,
          target: task.id,
          type: 'dagEdge',
          zIndex: 1,
          animated: Boolean(statusInfo.kind === 'running' || related),
          data: { rankSpan, arcDir },
          style: {
            stroke,
            strokeWidth: related ? 2.25 : 1.75,
            opacity: dimmed ? 0.14 : 0.92,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
            color: stroke,
          },
        });
      }
    }
    return list;
  }, [tasks, layout.ranks, selectedId, focusLineage, lineage, statusInfo.kind]);

  useEffect(() => {
    const timer = setTimeout(() => {
      rf.fitView({ padding: 0.14, duration: 280 });
    }, 60);
    return () => clearTimeout(timer);
  }, [tasks.length, run?.id, rf]);

  const handleFit = useCallback(() => {
    rf.fitView({ padding: 0.14, duration: 260 });
  }, [rf]);

  return (
    <div className="dag-canvas-shell">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.14 }}
        minZoom={0.35}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
        onPaneClick={() => onSelect(null)}
        onMoveEnd={(_e, vp) => setZoomPct(Math.round(vp.zoom * 100))}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="#d4d4d8" />
        <MiniMap
          pannable
          zoomable
          className="dag-minimap"
          nodeStrokeWidth={2}
          nodeColor={n => {
            if (n.type === 'stageBand') return 'transparent';
            const st = (n.data as DagNodeData | undefined)?.status;
            if (st === 'passed') return '#10b981';
            if (st === 'running') return '#2563eb';
            if (st === 'failed') return '#ef4444';
            return '#cbd5e1';
          }}
        />
      </ReactFlow>

      <div className="dag-zoom-bar" aria-label="画布缩放控制">
        <button type="button" onClick={() => rf.zoomOut({ duration: 150 })} title="缩小"><Minus size={14} /></button>
        <span>{zoomPct}%</span>
        <button type="button" onClick={() => rf.zoomIn({ duration: 150 })} title="放大"><Plus size={14} /></button>
        <div className="dag-zoom-sep" />
        <button type="button" onClick={handleFit} title="居中适配全图"><Maximize2 size={14} /></button>
      </div>
    </div>
  );
}

export function TaskDagView({
  projectId,
  run,
  automatic,
  onStartDelivery,
}: {
  projectId: string;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  onStartDelivery: () => void;
}) {
  const [subMode, setSubMode] = useState<'graph' | 'list' | 'docs'>('graph');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusLineage, setFocusLineage] = useState(false);

  const tasks = run?.tasks ?? [];
  const selectedTask = useMemo(() => tasks.find(t => t.id === selectedId) ?? null, [tasks, selectedId]);
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
  const layoutSummary = useMemo(() => computeHorizontalLayout(tasks), [tasks]);

  useEffect(() => {
    if (selectedId && !tasks.some(t => t.id === selectedId)) setSelectedId(null);
  }, [tasks, selectedId]);

  const edgeCount = useMemo(() => {
    const valid = new Set(tasks.map(t => t.id));
    return tasks.reduce((sum, t) => sum + (t.dependsOn ?? []).filter(d => valid.has(d) && d !== t.id).length, 0);
  }, [tasks]);

  const downstreamOf = useCallback((id: string) => tasks.filter(t => (t.dependsOn ?? []).includes(id)).map(t => t.id), [tasks]);

  const archArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'architecture.md')
    ?? run?.artifacts?.find(a => a.name === 'task.md');
  const taskDocArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'task.md');

  if (!tasks.length) {
    return (
      <div className="st-empty">
        <GitBranch size={28} strokeWidth={1.5} />
        <h3>尚未生成任务编排图</h3>
        <p>启动自动交付后，PM Agent 会根据设计规格自动拆解并行开发任务并绘制依赖编排 DAG。</p>
        <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动自动交付</button>
      </div>
    );
  }

  return (
    <div className="dag-view-root">
      <div className="dag-topbar">
        <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
          <button type="button" role="tab" aria-selected={subMode === 'graph'} onClick={() => setSubMode('graph')}>
            <GitBranch size={14} /> 编排流程图
          </button>
          <button type="button" role="tab" aria-selected={subMode === 'list'} onClick={() => setSubMode('list')}>
            <List size={14} /> 任务清单
          </button>
          <button type="button" role="tab" aria-selected={subMode === 'docs'} onClick={() => setSubMode('docs')}>
            <FileText size={14} /> 架构与任务文档
          </button>
        </div>

        <div className="dag-topbar-right">
          <span className="dag-count-meta">
            {layoutSummary.bands.length} 个阶段 · {tasks.length} 个任务 · {edgeCount} 条依赖
            {layoutSummary.parallelCount > 0 ? ` · ${layoutSummary.parallelCount} 项并行` : ''}
          </span>
          {subMode === 'graph' && (
            <button
              type="button"
              className={`st-btn st-btn-sm ${focusLineage ? 'st-btn-active' : 'st-btn-ghost'}`}
              onClick={() => setFocusLineage(v => !v)}
              title="选中节点时淡化无关连线"
            >
              <Focus size={13} /> 聚焦链路
            </button>
          )}
        </div>
      </div>

      {subMode === 'graph' && (
        <div className="dag-stage-wrap">
          <ReactFlowProvider>
            <CanvasInner
              tasks={tasks}
              run={run}
              automatic={automatic}
              selectedId={selectedId}
              focusLineage={focusLineage}
              onSelect={setSelectedId}
            />
          </ReactFlowProvider>

          {selectedTask && (
            <aside className="dag-drawer" aria-label="任务详情">
              <div className="dag-drawer-head">
                <div>
                  <div className="dag-drawer-kicker">
                    <code>{selectedTask.id}</code>
                    <span>{selectedTask.phase || selectedTask.workflowModule?.group || '核心任务'}</span>
                    <span className={`dag-pill dag-pill-${statusInfo.kind}`}>{statusInfo.label}</span>
                  </div>
                  <h3>{selectedTask.workflowModule?.name || selectedTask.title}</h3>
                </div>
                <button type="button" className="st-icon-btn" onClick={() => setSelectedId(null)} aria-label="关闭详情">
                  <X size={16} />
                </button>
              </div>

              <div className="dag-drawer-body">
                {selectedTask.description && (
                  <section className="dag-drawer-sec">
                    <h4>任务目标</h4>
                    <p>{selectedTask.description}</p>
                  </section>
                )}

                <section className="dag-drawer-sec dag-drawer-deps">
                  <div>
                    <h4>前置依赖</h4>
                    <div className="dag-chip-row">
                      {(selectedTask.dependsOn ?? []).length ? (selectedTask.dependsOn ?? []).map(dep => (
                        <button key={dep} type="button" className="dag-chip-btn" onClick={() => setSelectedId(dep)}>{dep}</button>
                      )) : <span className="dag-muted">起始节点（无前置）</span>}
                    </div>
                  </div>
                  <div>
                    <h4>后续任务</h4>
                    <div className="dag-chip-row">
                      {downstreamOf(selectedTask.id).length ? downstreamOf(selectedTask.id).map(next => (
                        <button key={next} type="button" className="dag-chip-btn" onClick={() => setSelectedId(next)}>{next}</button>
                      )) : <span className="dag-muted">末层收敛节点</span>}
                    </div>
                  </div>
                </section>

                {(selectedTask.acceptance ?? []).length > 0 && (
                  <section className="dag-drawer-sec">
                    <h4>验收条件</h4>
                    <ul className="dag-bullet-list">
                      {(selectedTask.acceptance ?? []).map((item, idx) => <li key={idx}>{item}</li>)}
                    </ul>
                  </section>
                )}

                {(selectedTask.writePaths ?? selectedTask.suggestedFiles ?? []).length > 0 && (
                  <section className="dag-drawer-sec">
                    <h4>涉及文件</h4>
                    <div className="dag-chip-row">
                      {(selectedTask.writePaths ?? selectedTask.suggestedFiles ?? []).map(file => (
                        <span key={file} className="dag-file-pill"><FileCode2 size={12} /> {file}</span>
                      ))}
                    </div>
                  </section>
                )}

                {(selectedTask.requirementIds ?? []).length > 0 && (
                  <section className="dag-drawer-sec">
                    <h4>关联需求条款</h4>
                    <div className="dag-req-list">
                      {(selectedTask.requirementIds ?? []).map(reqId => {
                        const req = run?.spec?.requirements?.find(r => r.id === reqId);
                        return (
                          <div key={reqId} className="dag-req-card">
                            <code>{reqId}</code>
                            <span>{req ? req.description : '设计规格条款'}</span>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {(statusInfo.httpSummary || statusInfo.browserSummary) && (
                  <section className="dag-drawer-sec">
                    <h4>当前运行验证证据</h4>
                    <div className="dag-evidence-row">
                      {statusInfo.httpSummary && <span className="dag-pill dag-pill-passed">{statusInfo.httpSummary}</span>}
                      {statusInfo.browserSummary && <span className="dag-pill dag-pill-passed">{statusInfo.browserSummary}</span>}
                    </div>
                  </section>
                )}
              </div>
            </aside>
          )}
        </div>
      )}

      {subMode === 'list' && (
        <div className="st-scroll-pane">
          <div className="st-table-card">
            <table className="st-table">
              <thead>
                <tr>
                  <th>编号</th>
                  <th>任务名称</th>
                  <th>阶段</th>
                  <th>负责角色</th>
                  <th>前置依赖</th>
                  <th>需求覆盖</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map(t => (
                  <tr key={t.id} onClick={() => { setSelectedId(t.id); setSubMode('graph'); }} className="st-row-click">
                    <td><code>{t.id}</code></td>
                    <td className="st-cell-strong">{t.workflowModule?.name || t.title}</td>
                    <td>{t.phase || t.workflowModule?.group || '—'}</td>
                    <td>{t.owner || '全栈'}</td>
                    <td>{(t.dependsOn ?? []).length ? (t.dependsOn ?? []).join(', ') : '—'}</td>
                    <td>{(t.requirementIds ?? []).join(', ') || '—'}</td>
                    <td><span className={`dag-pill dag-pill-${statusInfo.kind}`}>{statusInfo.label}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subMode === 'docs' && (
        <div className="st-scroll-pane">
          <div className="st-doc-grid">
            {[archArtifact, taskDocArtifact].filter((a, idx, arr): a is RunArtifact => Boolean(a) && arr.indexOf(a) === idx).map(art => (
              <section key={art.name} className="st-doc-card">
                <header className="st-doc-head">
                  <div>
                    <strong>{art.title || art.name}</strong>
                    <code>{art.name}</code>
                  </div>
                  {run && (
                    <a
                      className="st-btn st-btn-sm st-btn-ghost"
                      href={`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(art.name)}?download=1`}
                      download={art.name}
                    >
                      <Download size={13} /> 下载
                    </a>
                  )}
                </header>
                <article className="st-md" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(art.content) }} />
              </section>
            ))}
            {!archArtifact && !taskDocArtifact && (
              <div className="st-empty-inline"><Clock size={18} /> 暂无架构与任务文档产物。</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
