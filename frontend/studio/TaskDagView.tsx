import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  getBezierPath,
  getSmoothStepPath,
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
  type OnNodeDrag,
  type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  ArrowDownUp,
  ArrowLeftRight,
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
  GripVertical,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Maximize2,
  Minus,
  Move,
  Palette,
  Plus,
  RotateCcw,
  Server,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { renderMarkdownHtml } from './api';
import type { AutomaticDeliveryStatus, PlanTask, RunArtifact, RunRecord } from './types';

type TaskStatusKind = 'passed' | 'running' | 'failed' | 'planned';
type LayoutMode = 'smart' | 'vertical' | 'horizontal';
type ResolvedLayout = 'tb' | 'folded' | 'lr';

type DagNodeData = {
  task: PlanTask;
  status: TaskStatusKind;
  statusLabel: string;
  selected: boolean;
  dimmed: boolean;
  httpSummary: string;
  browserSummary: string;
  activeHandles: { top: boolean; bottom: boolean; left: boolean; right: boolean };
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
  routeKind: 'bezier' | 'step' | 'skip-h' | 'skip-v';
  rankSpan?: number;
  arcDir?: 1 | -1;
};

type DagEdge = Edge<DagEdgeData, 'dagEdge'>;

const NODE_WIDTH = 276;
const NODE_HEIGHT = 140;
const BAND_PAD_X = 20;
const BAND_HEAD_H = 42;
const BAND_PAD_BOTTOM = 18;
const FOLD_COLS = 3;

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

function computeTopologicalRanks(tasks: PlanTask[]) {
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

  const layers = new Map<number, PlanTask[]>();
  for (const t of tasks) {
    const r = rank.get(t.id) ?? 0;
    if (!layers.has(r)) layers.set(r, []);
    layers.get(r)!.push(t);
  }
  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const maxLayerWidth = Math.max(1, ...sortedRanks.map(r => layers.get(r)!.length));
  return { rank, layers, sortedRanks, maxLayerWidth };
}

type BandSpec = {
  id: string;
  index: number;
  title: string;
  taskIds: string[];
  parallel: boolean;
};

type LayoutResult = {
  resolvedMode: ResolvedLayout;
  positions: Map<string, { x: number; y: number }>;
  bandSpecs: BandSpec[];
  ranks: Map<string, number>;
  gridCoord: Map<string, { row: number; col: number }>;
  parallelCount: number;
  stageCount: number;
};

function computeDagLayout(tasks: PlanTask[], mode: LayoutMode): LayoutResult {
  const { rank, layers, sortedRanks, maxLayerWidth } = computeTopologicalRanks(tasks);

  let resolvedMode: ResolvedLayout;
  if (mode === 'vertical') resolvedMode = 'tb';
  else if (mode === 'horizontal') resolvedMode = 'lr';
  else {
    // Smart mode: true parallel DAGs flow top-to-bottom (TB) so parallel lanes sit side-by-side;
    // long sequential chains (>= 4 linear tasks) fold cleanly into a 3-column multi-row pipeline
    // so every card renders at crisp ~95–100% scale instead of a tiny zoomed-out horizontal strip.
    resolvedMode = maxLayerWidth > 1 ? 'tb' : (tasks.length >= 4 ? 'folded' : 'tb');
  }

  const positions = new Map<string, { x: number; y: number }>();
  const gridCoord = new Map<string, { row: number; col: number }>();
  const bandSpecs: BandSpec[] = [];

  if (resolvedMode === 'tb') {
    const colGap = 44;
    const rowGap = 92;
    const maxRowW = maxLayerWidth * NODE_WIDTH + (maxLayerWidth - 1) * colGap;
    const rowPitch = BAND_HEAD_H + NODE_HEIGHT + BAND_PAD_BOTTOM + rowGap;

    sortedRanks.forEach((r, rowIdx) => {
      const rowTasks = layers.get(r)!;
      const rowW = rowTasks.length * NODE_WIDTH + (rowTasks.length - 1) * colGap;
      const startX = BAND_PAD_X + Math.round((maxRowW - rowW) / 2);
      const y = rowIdx * rowPitch + BAND_HEAD_H;
      rowTasks.forEach((t, colIdx) => {
        positions.set(t.id, { x: startX + colIdx * (NODE_WIDTH + colGap), y });
        gridCoord.set(t.id, { row: rowIdx, col: colIdx });
      });
      const distinctPhases = [...new Set(rowTasks.map(t => t.phase || t.workflowModule?.group || '').filter(Boolean))];
      const title = rowTasks.length > 1
        ? (distinctPhases.length === 1 ? distinctPhases[0] : '并行开发阶段')
        : (distinctPhases[0] || (rowIdx === 0 ? '基础底座' : rowIdx === sortedRanks.length - 1 ? '集成收敛' : `阶段 ${rowIdx + 1}`));
      bandSpecs.push({
        id: `stage-band-${rowIdx}`,
        index: rowIdx + 1,
        title,
        taskIds: rowTasks.map(t => t.id),
        parallel: rowTasks.length > 1,
      });
    });
  } else if (resolvedMode === 'folded') {
    // Order tasks topologically and fold into rows of up to FOLD_COLS (3)
    const ordered: PlanTask[] = [];
    for (const r of sortedRanks) ordered.push(...layers.get(r)!);
    const colGap = 58;
    const rowGap = 96;
    const rowPitch = BAND_HEAD_H + NODE_HEIGHT + BAND_PAD_BOTTOM + rowGap;
    const rowCount = Math.ceil(ordered.length / FOLD_COLS);
    const maxRowW = Math.min(ordered.length, FOLD_COLS) * NODE_WIDTH + (Math.min(ordered.length, FOLD_COLS) - 1) * colGap;

    for (let rowIdx = 0; rowIdx < rowCount; rowIdx += 1) {
      const rowTasks = ordered.slice(rowIdx * FOLD_COLS, (rowIdx + 1) * FOLD_COLS);
      const rowW = rowTasks.length * NODE_WIDTH + (rowTasks.length - 1) * colGap;
      const startX = BAND_PAD_X + Math.round((maxRowW - rowW) / 2);
      const y = rowIdx * rowPitch + BAND_HEAD_H;
      rowTasks.forEach((t, colIdx) => {
        positions.set(t.id, { x: startX + colIdx * (NODE_WIDTH + colGap), y });
        gridCoord.set(t.id, { row: rowIdx, col: colIdx });
      });
      const phases = [...new Set(rowTasks.map(t => t.phase || t.workflowModule?.group || '').filter(Boolean))];
      const title = phases.length <= 2
        ? phases.join(' · ')
        : `${phases[0]} → ${phases[phases.length - 1]}`;
      bandSpecs.push({
        id: `stage-band-${rowIdx}`,
        index: rowIdx + 1,
        title: title || `流水阶段 ${rowIdx + 1}`,
        taskIds: rowTasks.map(t => t.id),
        parallel: false,
      });
    }
  } else {
    // Horizontal LR
    const colGap = 76;
    const rowGap = 28;
    const maxInnerH = maxLayerWidth * NODE_HEIGHT + (maxLayerWidth - 1) * rowGap;
    const colPitch = NODE_WIDTH + BAND_PAD_X * 2 + colGap;

    sortedRanks.forEach((r, colIdx) => {
      const colTasks = layers.get(r)!;
      const colInnerH = colTasks.length * NODE_HEIGHT + (colTasks.length - 1) * rowGap;
      const startY = BAND_HEAD_H + Math.round((maxInnerH - colInnerH) / 2);
      const x = colIdx * colPitch + BAND_PAD_X;
      colTasks.forEach((t, rowIdx) => {
        positions.set(t.id, { x, y: startY + rowIdx * (NODE_HEIGHT + rowGap) });
        gridCoord.set(t.id, { row: rowIdx, col: colIdx });
      });
      const distinctPhases = [...new Set(colTasks.map(t => t.phase || t.workflowModule?.group || '').filter(Boolean))];
      const title = colTasks.length > 1
        ? (distinctPhases.length === 1 ? distinctPhases[0] : '并行开发阶段')
        : (distinctPhases[0] || `阶段 ${colIdx + 1}`);
      bandSpecs.push({
        id: `stage-band-${colIdx}`,
        index: colIdx + 1,
        title,
        taskIds: colTasks.map(t => t.id),
        parallel: colTasks.length > 1,
      });
    });
  }

  const parallelCount = sortedRanks
    .map(r => layers.get(r)!.length)
    .filter(len => len > 1)
    .reduce((sum, len) => sum + len, 0);

  return {
    resolvedMode,
    positions,
    bandSpecs,
    ranks: rank,
    gridCoord,
    parallelCount,
    stageCount: bandSpecs.length,
  };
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

function loadSavedPositions(storageKey: string): Record<string, { x: number; y: number }> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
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
  const { task, status, statusLabel, selected, dimmed, httpSummary, browserSummary, activeHandles, onSelect } = data;
  const phase = task.phase || task.workflowModule?.group || '工程任务';
  const reqs = task.requirementIds ?? [];
  const roleMeta = pickTaskRoleMeta(task);
  const RoleIcon = roleMeta.icon;

  return (
    <div
      className={`dag-node dag-status-${status}${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`}
      data-task={task.id}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(task.id); } }}
    >
      <Handle
        id="t-top"
        type="target"
        position={Position.Top}
        className={`dag-handle${activeHandles.top ? '' : ' is-ghost'}`}
      />
      <Handle
        id="t-left"
        type="target"
        position={Position.Left}
        className={`dag-handle${activeHandles.left ? '' : ' is-ghost'}`}
      />

      <div className="dag-node-header">
        <span className="dag-drag-grip" title="按住拖拽节点"><GripVertical size={13} /></span>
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

      <Handle
        id="s-right"
        type="source"
        position={Position.Right}
        className={`dag-handle${activeHandles.right ? '' : ' is-ghost'}`}
      />
      <Handle
        id="s-bottom"
        type="source"
        position={Position.Bottom}
        className={`dag-handle${activeHandles.bottom ? '' : ' is-ghost'}`}
      />
    </div>
  );
});

const DagSmartEdge = memo(function DagSmartEdge(props: EdgeProps<DagEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data } = props;
  const routeKind = data?.routeKind ?? 'bezier';
  const span = data?.rankSpan ?? 1;
  const dir = data?.arcDir ?? 1;

  let edgePath: string;
  if (routeKind === 'step') {
    [edgePath] = getSmoothStepPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      borderRadius: 18,
      offset: 28,
    });
  } else if (routeKind === 'skip-h' && Math.abs(targetY - sourceY) < 32) {
    const arch = Math.min(185, 118 + (span - 1) * 24) * dir;
    const midY = (sourceY + targetY) / 2 + arch;
    const c1x = sourceX + (targetX - sourceX) * 0.22;
    const c2x = sourceX + (targetX - sourceX) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${c1x} ${midY}, ${c2x} ${midY}, ${targetX} ${targetY}`;
  } else if (routeKind === 'skip-v' && Math.abs(targetX - sourceX) < 32) {
    const arch = Math.min(220, 170 + (span - 1) * 26) * dir;
    const midX = (sourceX + targetX) / 2 + arch;
    const c1y = sourceY + (targetY - sourceY) * 0.22;
    const c2y = sourceY + (targetY - sourceY) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${midX} ${c1y}, ${midX} ${c2y}, ${targetX} ${targetY}`;
  } else {
    [edgePath] = getBezierPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      curvature: 0.36,
    });
  }
  return <BaseEdge path={edgePath} markerEnd={markerEnd} style={style} />;
});

const nodeTypes = { stageBand: StageBand, dagTask: DagTaskNode };
const edgeTypes = { dagEdge: DagSmartEdge };

function CanvasInner({
  tasks,
  run,
  automatic,
  layoutMode,
  selectedId,
  focusLineage,
  resetTick,
  onSelect,
  onHasCustomChange,
}: {
  tasks: PlanTask[];
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  layoutMode: LayoutMode;
  selectedId: string | null;
  focusLineage: boolean;
  resetTick: number;
  onSelect: (id: string | null) => void;
  onHasCustomChange: (hasCustom: boolean) => void;
}) {
  const rf = useReactFlow();
  const [zoomPct, setZoomPct] = useState(100);
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
  const layout = useMemo(() => computeDagLayout(tasks, layoutMode), [tasks, layoutMode]);
  const lineage = useMemo(() => (selectedId ? collectLineage(tasks, selectedId) : null), [tasks, selectedId]);

  const storageKey = `taskflow:dag-pos:${run?.id || 'draft'}:${layout.resolvedMode}`;
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>(() => loadSavedPositions(storageKey));

  // Reload saved custom positions when switching run or layout mode
  useEffect(() => {
    setCustomPositions(loadSavedPositions(storageKey));
  }, [storageKey]);

  // Reset custom positions when user clicks 自动整理
  useEffect(() => {
    if (resetTick === 0) return;
    setCustomPositions({});
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore */ }
    const t = setTimeout(() => {
      rf.fitView({ padding: 0.12, maxZoom: 1.05, duration: 280 });
    }, 40);
    return () => clearTimeout(t);
  }, [resetTick, storageKey, rf]);

  useEffect(() => {
    onHasCustomChange(Object.keys(customPositions).length > 0);
  }, [customPositions, onHasCustomChange]);

  // Compute edges and which handles are actively used per node
  const { edges, activeHandlesMap } = useMemo(() => {
    const byId = new Set(tasks.map(t => t.id));
    const list: DagEdge[] = [];
    const handlesMap = new Map<string, { top: boolean; bottom: boolean; left: boolean; right: boolean }>();
    for (const t of tasks) {
      handlesMap.set(t.id, { top: false, bottom: false, left: false, right: false });
    }
    let skipIndex = 0;

    for (const task of tasks) {
      for (const dep of new Set(task.dependsOn ?? [])) {
        if (!byId.has(dep) || dep === task.id) continue;
        const related = selectedId && (task.id === selectedId || dep === selectedId
          || (lineage && ((lineage.upstream.has(dep) && lineage.upstream.has(task.id))
            || (lineage.downstream.has(dep) && lineage.downstream.has(task.id)))));
        const dimmed = Boolean(focusLineage && selectedId && !related);

        const srcCoord = layout.gridCoord.get(dep) ?? { row: 0, col: 0 };
        const tgtCoord = layout.gridCoord.get(task.id) ?? { row: 0, col: 0 };
        const rankSpan = Math.max(1, (layout.ranks.get(task.id) ?? 0) - (layout.ranks.get(dep) ?? 0));

        let sourceHandle: 's-right' | 's-bottom' = 's-bottom';
        let targetHandle: 't-left' | 't-top' = 't-top';
        let routeKind: DagEdgeData['routeKind'] = 'bezier';
        let arcDir: 1 | -1 = 1;

        if (layout.resolvedMode === 'tb') {
          sourceHandle = 's-bottom';
          targetHandle = 't-top';
          if (rankSpan > 1) {
            routeKind = 'skip-v';
            arcDir = (skipIndex++ % 2 === 0) ? 1 : -1;
          }
        } else if (layout.resolvedMode === 'lr') {
          sourceHandle = 's-right';
          targetHandle = 't-left';
          if (rankSpan > 1) {
            routeKind = 'skip-h';
            arcDir = (skipIndex++ % 2 === 0) ? 1 : -1;
          }
        } else {
          // Folded multi-row pipeline
          if (srcCoord.row === tgtCoord.row && tgtCoord.col > srcCoord.col) {
            sourceHandle = 's-right';
            targetHandle = 't-left';
            if (tgtCoord.col - srcCoord.col > 1) {
              routeKind = 'skip-h';
              arcDir = -1;
            }
          } else {
            sourceHandle = 's-bottom';
            targetHandle = 't-top';
            routeKind = 'step';
          }
        }

        const srcH = handlesMap.get(dep);
        const tgtH = handlesMap.get(task.id);
        if (srcH) srcH[sourceHandle === 's-right' ? 'right' : 'bottom'] = true;
        if (tgtH) tgtH[targetHandle === 't-left' ? 'left' : 'top'] = true;

        const stroke = related
          ? '#2563eb'
          : statusInfo.kind === 'passed'
            ? '#10b981'
            : statusInfo.kind === 'running'
              ? '#2563eb'
              : statusInfo.kind === 'failed'
                ? '#ef4444'
                : '#94a3b8';

        list.push({
          id: `${dep}->${task.id}`,
          source: dep,
          target: task.id,
          sourceHandle,
          targetHandle,
          type: 'dagEdge',
          zIndex: 1,
          animated: Boolean(statusInfo.kind === 'running' || related),
          data: { routeKind, rankSpan, arcDir },
          style: {
            stroke,
            strokeWidth: related ? 2.4 : 1.85,
            opacity: dimmed ? 0.14 : 0.92,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 15,
            height: 15,
            color: stroke,
          },
        });
      }
    }
    return { edges: list, activeHandlesMap: handlesMap };
  }, [tasks, layout, selectedId, focusLineage, lineage, statusInfo.kind]);

  // Build live positions (default layout merged with user dragged coordinates)
  const resolvedPositions = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const t of tasks) {
      const custom = customPositions[t.id];
      const base = layout.positions.get(t.id) ?? { x: 0, y: 0 };
      map.set(t.id, custom ?? base);
    }
    return map;
  }, [tasks, layout.positions, customPositions]);

  // Dynamically compute StageBand bounding boxes from live task positions so dragging stretches bands smoothly
  const nodes = useMemo<AnyDagNode[]>(() => {
    const bandNodes: StageBandNode[] = layout.bandSpecs.map(spec => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const tid of spec.taskIds) {
        const p = resolvedPositions.get(tid);
        if (!p) continue;
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x + NODE_WIDTH);
        maxY = Math.max(maxY, p.y + NODE_HEIGHT);
      }
      if (!Number.isFinite(minX)) { minX = 0; minY = BAND_HEAD_H; maxX = NODE_WIDTH; maxY = BAND_HEAD_H + NODE_HEIGHT; }
      return {
        id: spec.id,
        type: 'stageBand',
        position: { x: minX - BAND_PAD_X, y: minY - BAND_HEAD_H },
        data: {
          index: spec.index,
          title: spec.title,
          count: spec.taskIds.length,
          parallel: spec.parallel,
          bandWidth: (maxX - minX) + BAND_PAD_X * 2,
          bandHeight: (maxY - minY) + BAND_HEAD_H + BAND_PAD_BOTTOM,
        },
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
      };
    });

    const taskNodes: DagNode[] = tasks.map(task => {
      const pos = resolvedPositions.get(task.id) ?? { x: 0, y: 0 };
      const inLineage = !focusLineage || !lineage || lineage.upstream.has(task.id) || lineage.downstream.has(task.id);
      return {
        id: task.id,
        type: 'dagTask',
        position: pos,
        draggable: true,
        selectable: true,
        zIndex: task.id === selectedId ? 4 : 2,
        data: {
          task,
          status: statusInfo.kind,
          statusLabel: statusInfo.label,
          selected: task.id === selectedId,
          dimmed: !inLineage,
          httpSummary: statusInfo.httpSummary,
          browserSummary: statusInfo.browserSummary,
          activeHandles: activeHandlesMap.get(task.id) ?? { top: false, bottom: false, left: false, right: false },
          onSelect: id => onSelect(id),
        },
      };
    });
    return [...bandNodes, ...taskNodes];
  }, [tasks, layout.bandSpecs, resolvedPositions, statusInfo, selectedId, focusLineage, lineage, activeHandlesMap, onSelect]);

  // Handle real dragging via React Flow v13 OnNodesChange (NodeChangeset)
  const handleNodesChange = useCallback<OnNodesChange<AnyDagNode>>(changes => {
    const posUpdates: Record<string, { x: number; y: number }> = {};
    let shouldPersist = false;
    for (const ch of changes.getByType('position')) {
      if (ch.position && !ch.id.startsWith('stage-band-')) {
        posUpdates[ch.id] = { x: Math.round(ch.position.x), y: Math.round(ch.position.y) };
        if (ch.dragging === false) shouldPersist = true;
      }
    }
    if (Object.keys(posUpdates).length > 0) {
      setCustomPositions(prev => {
        const next = { ...prev, ...posUpdates };
        if (shouldPersist) {
          try { window.localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* ignore */ }
        }
        return next;
      });
    }
  }, [storageKey]);

  const handleNodeDragStop = useCallback<OnNodeDrag<AnyDagNode>>((_e, node) => {
    if (node.type !== 'dagTask') return;
    setCustomPositions(prev => {
      const next = { ...prev, [node.id]: { x: Math.round(node.position.x), y: Math.round(node.position.y) } };
      try { window.localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [storageKey]);

  useEffect(() => {
    const timer = setTimeout(() => {
      rf.fitView({ padding: 0.12, maxZoom: 1.05, duration: 260 });
    }, 60);
    return () => clearTimeout(timer);
  }, [tasks.length, run?.id, layout.resolvedMode, rf]);

  const handleFit = useCallback(() => {
    rf.fitView({ padding: 0.12, maxZoom: 1.05, duration: 240 });
  }, [rf]);

  return (
    <div className="dag-canvas-shell">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable
        nodesConnectable={false}
        snapToGrid
        snapGrid={[16, 16]}
        fitView
        fitViewOptions={{ padding: 0.12, maxZoom: 1.05 }}
        minZoom={0.35}
        maxZoom={1.75}
        proOptions={{ hideAttribution: true }}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onNodeClick={(_e, node) => { if (node.type === 'dagTask') onSelect(node.id); }}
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
        <div className="dag-zoom-sep dag-drag-sep" />
        <span className="dag-drag-tip"><Move size={11} /> 拖拽卡片可自由排版</span>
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
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('smart');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusLineage, setFocusLineage] = useState(false);
  const [hasCustomPos, setHasCustomPos] = useState(false);
  const [resetTick, setResetTick] = useState(0);

  const tasks = run?.tasks ?? [];
  const selectedTask = useMemo(() => tasks.find(t => t.id === selectedId) ?? null, [tasks, selectedId]);
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
  const layoutSummary = useMemo(() => computeDagLayout(tasks, layoutMode), [tasks, layoutMode]);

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
        <p>启动自动交付后，PM Agent 会根据设计规格自动拆解并行开发任务并绘制可拖拽的依赖编排 DAG。</p>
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
            {layoutSummary.stageCount} 阶段 · {tasks.length} 任务 · {edgeCount} 依赖
            {layoutSummary.parallelCount > 0 ? ` · ${layoutSummary.parallelCount} 项并行` : ''}
          </span>

          {subMode === 'graph' && (
            <>
              <div className="st-segmented st-segmented-sm" role="group" aria-label="编排方向">
                <button
                  type="button"
                  aria-selected={layoutMode === 'smart'}
                  onClick={() => setLayoutMode('smart')}
                  title="并行图纵向展开，长链路自动折行适配画布"
                >
                  <Sparkles size={12} /> 智能
                </button>
                <button
                  type="button"
                  aria-selected={layoutMode === 'vertical'}
                  onClick={() => setLayoutMode('vertical')}
                  title="自上而下纵向分层"
                >
                  <ArrowDownUp size={12} /> 纵向
                </button>
                <button
                  type="button"
                  aria-selected={layoutMode === 'horizontal'}
                  onClick={() => setLayoutMode('horizontal')}
                  title="自左向右横向展开"
                >
                  <ArrowLeftRight size={12} /> 横向
                </button>
              </div>

              {hasCustomPos && (
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-ghost"
                  onClick={() => setResetTick(v => v + 1)}
                  title="恢复自动排版位置"
                >
                  <RotateCcw size={12} /> 自动整理
                </button>
              )}

              <button
                type="button"
                className={`st-btn st-btn-sm ${focusLineage ? 'st-btn-active' : 'st-btn-ghost'}`}
                onClick={() => setFocusLineage(v => !v)}
                title="选中节点时淡化无关连线"
              >
                <Focus size={13} /> 聚焦链路
              </button>
            </>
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
              layoutMode={layoutMode}
              selectedId={selectedId}
              focusLineage={focusLineage}
              resetTick={resetTick}
              onSelect={setSelectedId}
              onHasCustomChange={setHasCustomPos}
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
