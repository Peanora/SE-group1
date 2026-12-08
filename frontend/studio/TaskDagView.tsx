import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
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
  Activity,
  AlertCircle,
  ArrowDownUp,
  ArrowLeftRight,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Database,
  Download,
  FileCode2,
  FileText,
  Flame,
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
  PackageCheck,
  Palette,
  Plus,
  RotateCcw,
  Server,
  ShieldCheck,
  Sparkles,
  Workflow,
  X,
  XCircle,
} from 'lucide-react';
import { formatTime, renderMarkdownHtml } from './api';
import { WorkflowEditorPanel } from './WorkflowEditorPanel';
import type { AutomaticDeliveryStatus, PlanSchedule, PlanTask, RunArtifact, RunRecord, TaskCpmMetrics, TaskEstimate, WorkflowVersionRecord } from './types';

type TaskStatusKind = 'passed' | 'running' | 'failed' | 'planned';
type NodeSemanticKind = 'task' | 'qa_audit' | 'checkpoint' | 'done' | 'collapsed_stage';
type LayoutMode = 'smart' | 'vertical' | 'horizontal';
type ResolvedLayout = 'tb' | 'folded' | 'lr';

type GraphItem = {
  id: string;
  title: string;
  description?: string;
  phase?: string;
  owner?: string;
  dependsOn: string[];
  requirementIds: string[];
  acceptance?: string[];
  writePaths?: string[];
  kind: NodeSemanticKind;
  status: TaskStatusKind;
  statusLabel: string;
  metricText?: string;
  sourceTask?: PlanTask;
  estimate?: TaskEstimate;
  cpm?: TaskCpmMetrics;
  isCritical?: boolean;
  commitSha?: string | null;
  writtenFiles?: string[];
  collapsedStageId?: string;
  collapsedCount?: number;
};

type DagNodeData = {
  item: GraphItem;
  selected: boolean;
  dimmed: boolean;
  httpSummary: string;
  browserSummary: string;
  activeHandles: { top: boolean; bottom: boolean; left: boolean; right: boolean };
  onSelect: (id: string) => void;
  onExpandStage?: (stageId: string) => void;
};

type StageBandData = {
  bandId: string;
  index: number;
  title: string;
  doneCount: number;
  totalCount: number;
  parallel: boolean;
  collapsed: boolean;
  isGateStage?: boolean;
  bandWidth: number;
  bandHeight: number;
  onToggleCollapse: (bandId: string) => void;
};

type DagNode = Node<DagNodeData, 'dagTask'>;
type StageBandNode = Node<StageBandData, 'stageBand'>;
type AnyDagNode = DagNode | StageBandNode;

type DagEdgeData = {
  routeKind: 'bezier' | 'step' | 'skip-h' | 'skip-v' | 'loop';
  rankSpan?: number;
  arcDir?: 1 | -1;
  labelText?: string;
  labelTone?: 'indigo' | 'green' | 'teal' | 'amber' | 'red';
  isCritical?: boolean;
};

type DagEdge = Edge<DagEdgeData, 'dagEdge'>;

const NODE_WIDTH = 276;
const NODE_HEIGHT = 152;
const BAND_PAD_X = 18;
const BAND_HEAD_H = 42;
const BAND_PAD_BOTTOM = 14;
const FOLD_COLS = 3;

const STAGE_LABELS: Record<string, string> = {
  intake: '需求录入',
  spec: '设计规格',
  architecture: '架构设计',
  tasks: '任务编排',
  review: '计划核对',
  export: '编码与交付',
};

const KIND_LABELS: Record<NodeSemanticKind, string> = {
  task: '执行任务',
  qa_audit: '独立门禁',
  checkpoint: '物理检查点',
  done: '交付终态',
  collapsed_stage: '已折叠阶段',
};

function pickItemRoleMeta(item: GraphItem): { icon: typeof Layers; tone: string } {
  if (item.kind === 'qa_audit') return { icon: ShieldCheck, tone: 'amber' };
  if (item.kind === 'checkpoint') return { icon: PackageCheck, tone: 'teal' };
  if (item.kind === 'done') return { icon: Download, tone: 'emerald' };
  if (item.kind === 'collapsed_stage') return { icon: Layers, tone: 'indigo' };
  const text = `${item.phase || ''} ${item.title || ''} ${item.owner || ''}`.toLowerCase();
  if (/数据|存储|sqlite|db|schema|model|持久/.test(text)) return { icon: Database, tone: 'amber' };
  if (/接口|api|后端|服务|路由|server|http/.test(text)) return { icon: Server, tone: 'indigo' };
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

function buildGateItems(
  tasks: PlanTask[],
  run: RunRecord | null,
  automatic: AutomaticDeliveryStatus | null,
): GraphItem[] {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const attempts = ad?.attempts ?? [];
  const last = attempts.at(-1);
  const rv = ad?.releaseVerification;
  const status = ad?.status ?? run?.status ?? 'idle';
  const stage = ad?.stage ?? '';
  const phase = ad?.phase ?? '';
  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isCompleted = status === 'completed' || status === 'succeeded';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(status);
  const accepted = attempts.some(a => a.routing === 'accepted' && a.status === 'passed');
  const downloadReady = Boolean(ad?.downloadReady || (isCompleted && ad?.delivery?.sha256));

  // Terminal tasks (no downstream task depends on them) feed into QA Audit Gate
  const referenced = new Set<string>();
  for (const t of tasks) {
    for (const d of t.dependsOn ?? []) referenced.add(d);
  }
  const terminals = tasks.filter(t => !referenced.has(t.id)).map(t => t.id);
  const gateDeps = terminals.length ? terminals : (tasks.length ? [tasks[tasks.length - 1].id] : []);

  const qaStatus: TaskStatusKind = accepted || isCompleted
    ? 'passed'
    : (attempts.length > 0 && isFailed && phase !== 'verifying_archive' ? 'failed'
      : ((stage === 'verification' || stage === 'testing') && isRunning ? 'running' : 'planned'));
  const httpTxt = last?.http ? `HTTP ${last.http.passed}/${last.http.passed + last.http.failed}` : '';
  const edgeTxt = last?.browser ? `Edge ${last.browser.passed}/${last.browser.passed + last.browser.failed}` : '';
  const reviewTxt = last?.review ? (last.review.verdict === 'pass' ? 'Review 0 阻塞' : `${last.review.openBlockingIssues} 阻塞`) : '';

  const zipStatus: TaskStatusKind = rv
    ? (rv.status === 'checks_passed' ? 'passed' : 'failed')
    : (isCompleted ? 'passed' : ((phase === 'sealing' || phase === 'verifying_archive') && isRunning ? 'running' : 'planned'));

  const doneStatus: TaskStatusKind = downloadReady ? 'passed' : (zipStatus === 'failed' ? 'failed' : 'planned');

  const statusText = (s: TaskStatusKind, failText = '未通过') => (
    s === 'passed' ? '已通过' : s === 'running' ? '执行中' : s === 'failed' ? failText : '待执行'
  );

  return [
    {
      id: 'GATE-QA',
      title: '同版本三路独立验收门禁',
      description: '绑定固定候选提交，并行执行 HTTP & SQLite、真实 Edge 双视口与独立代码审查。',
      phase: '质量门禁',
      owner: '独立测试 & 审查 Agent',
      dependsOn: gateDeps,
      requirementIds: [],
      kind: 'qa_audit',
      status: qaStatus,
      statusLabel: statusText(qaStatus, '触发返工'),
      metricText: [httpTxt, edgeTxt, reviewTxt].filter(Boolean).join(' · ') || '等待三路验收',
    },
    {
      id: 'CKPT-ZIP',
      title: '空目录解包冷启 ZIP 复验',
      description: '将正式交付 ZIP 解压至全新临时目录，实测 npm start 冷启动与冻结验收脚本复验。',
      phase: '物理检查点',
      owner: '独立封存复验器',
      dependsOn: ['GATE-QA'],
      requirementIds: [],
      kind: 'checkpoint',
      status: zipStatus,
      statusLabel: statusText(zipStatus, '复验失败'),
      metricText: rv
        ? (rv.status === 'checks_passed' ? `冷启 HTTP ${rv.coldStart?.httpStatus ?? 200} · 复验通过` : '移动视口 / 复验失败')
        : '待冷启复验',
    },
    {
      id: 'DONE-RELEASE',
      title: '正式源码包签发交付',
      description: '全部门禁与空目录复验达标后解锁正式源码 ZIP 下载与 SHA-256 证据包。',
      phase: '交付终态',
      owner: '交付门禁',
      dependsOn: ['CKPT-ZIP'],
      requirementIds: [],
      kind: 'done',
      status: doneStatus,
      statusLabel: doneStatus === 'passed' ? '已签发' : doneStatus === 'failed' ? '门禁拦截' : '待签发',
      metricText: downloadReady && ad?.delivery?.sha256 ? `SHA ${ad.delivery.sha256.slice(0, 8)}` : '未达标拦截中',
    },
  ];
}

function computeTopologicalRanks(items: GraphItem[]) {
  const byId = new Map(items.map(t => [t.id, t]));
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of items) {
    inDegree.set(t.id, 0);
    children.set(t.id, []);
  }
  for (const t of items) {
    for (const dep of new Set(t.dependsOn)) {
      if (!byId.has(dep) || dep === t.id) continue;
      inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      children.get(dep)!.push(t.id);
    }
  }
  const rank = new Map<string, number>();
  const queue = items.filter(t => (inDegree.get(t.id) ?? 0) === 0).map(t => t.id);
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
  for (const t of items) {
    if (!rank.has(t.id)) rank.set(t.id, 0);
  }

  const layers = new Map<number, GraphItem[]>();
  for (const t of items) {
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
  itemIds: string[];
  parallel: boolean;
  isGateStage?: boolean;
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

function computeTwinLayout(
  taskItems: GraphItem[],
  gateItems: GraphItem[],
  mode: LayoutMode,
  showTwinGates: boolean,
): LayoutResult {
  const { rank, layers, sortedRanks, maxLayerWidth } = computeTopologicalRanks(taskItems);

  let resolvedMode: ResolvedLayout;
  if (mode === 'vertical') resolvedMode = 'tb';
  else if (mode === 'horizontal') resolvedMode = 'lr';
  else {
    resolvedMode = maxLayerWidth > 1 ? 'tb' : (taskItems.length >= 4 ? 'folded' : 'tb');
  }

  const positions = new Map<string, { x: number; y: number }>();
  const gridCoord = new Map<string, { row: number; col: number }>();
  const bandSpecs: BandSpec[] = [];
  const allRanks = new Map<string, number>(rank);
  const maxTaskRank = sortedRanks.length ? sortedRanks[sortedRanks.length - 1] : 0;

  if (resolvedMode === 'tb') {
    const colGap = 56;
    const rowGap = 72;
    const widthCols = Math.max(maxLayerWidth, showTwinGates ? gateItems.length : 1);
    const maxRowW = widthCols * NODE_WIDTH + (widthCols - 1) * colGap;
    const rowPitch = BAND_HEAD_H + NODE_HEIGHT + BAND_PAD_BOTTOM + rowGap;

    sortedRanks.forEach((r, rowIdx) => {
      const rowItems = layers.get(r)!;
      const rowW = rowItems.length * NODE_WIDTH + (rowItems.length - 1) * colGap;
      const startX = BAND_PAD_X + Math.round((maxRowW - rowW) / 2);
      const y = rowIdx * rowPitch + BAND_HEAD_H;
      rowItems.forEach((t, colIdx) => {
        positions.set(t.id, { x: startX + colIdx * (NODE_WIDTH + colGap), y });
        gridCoord.set(t.id, { row: rowIdx, col: colIdx });
      });
      const distinctPhases = [...new Set(rowItems.map(t => t.phase || '').filter(Boolean))];
      const title = rowItems.length > 1
        ? (distinctPhases.length === 1 ? distinctPhases[0] : '并行开发阶段')
        : (distinctPhases[0] || (rowIdx === 0 ? '基础底座' : rowIdx === sortedRanks.length - 1 ? '集成收敛' : `阶段 ${rowIdx + 1}`));
      bandSpecs.push({
        id: `stage-band-${rowIdx}`,
        index: rowIdx + 1,
        title,
        itemIds: rowItems.map(t => t.id),
        parallel: rowItems.length > 1,
      });
    });

    if (showTwinGates && gateItems.length > 0) {
      const gateRowIdx = sortedRanks.length;
      const rowW = gateItems.length * NODE_WIDTH + (gateItems.length - 1) * colGap;
      const startX = BAND_PAD_X + Math.round((maxRowW - rowW) / 2);
      const y = gateRowIdx * rowPitch + BAND_HEAD_H;
      gateItems.forEach((g, colIdx) => {
        positions.set(g.id, { x: startX + colIdx * (NODE_WIDTH + colGap), y });
        gridCoord.set(g.id, { row: gateRowIdx, col: colIdx });
        allRanks.set(g.id, maxTaskRank + 1 + colIdx);
      });
      bandSpecs.push({
        id: 'stage-band-gates',
        index: gateRowIdx + 1,
        title: '独立验收门禁与冷启交付',
        itemIds: gateItems.map(g => g.id),
        parallel: false,
        isGateStage: true,
      });
    }
  } else if (resolvedMode === 'folded') {
    const ordered: GraphItem[] = [];
    for (const r of sortedRanks) ordered.push(...layers.get(r)!);
    const colGap = 62;
    const rowGap = 72;
    const rowPitch = BAND_HEAD_H + NODE_HEIGHT + BAND_PAD_BOTTOM + rowGap;
    const rowCount = Math.ceil(ordered.length / FOLD_COLS);
    const maxCols = Math.max(Math.min(ordered.length, FOLD_COLS), showTwinGates ? gateItems.length : 1);
    const maxRowW = maxCols * NODE_WIDTH + (maxCols - 1) * colGap;

    for (let rowIdx = 0; rowIdx < rowCount; rowIdx += 1) {
      const rowItems = ordered.slice(rowIdx * FOLD_COLS, (rowIdx + 1) * FOLD_COLS);
      const rowW = rowItems.length * NODE_WIDTH + (rowItems.length - 1) * colGap;
      const startX = BAND_PAD_X + Math.round((maxRowW - rowW) / 2);
      const y = rowIdx * rowPitch + BAND_HEAD_H;
      rowItems.forEach((t, colIdx) => {
        positions.set(t.id, { x: startX + colIdx * (NODE_WIDTH + colGap), y });
        gridCoord.set(t.id, { row: rowIdx, col: colIdx });
      });
      const phases = [...new Set(rowItems.map(t => t.phase || '').filter(Boolean))];
      const title = phases.length <= 2
        ? phases.join(' · ')
        : `${phases[0]} → ${phases[phases.length - 1]}`;
      bandSpecs.push({
        id: `stage-band-${rowIdx}`,
        index: rowIdx + 1,
        title: title || `流水阶段 ${rowIdx + 1}`,
        itemIds: rowItems.map(t => t.id),
        parallel: false,
      });
    }

    if (showTwinGates && gateItems.length > 0) {
      const gateRowIdx = rowCount;
      const rowW = gateItems.length * NODE_WIDTH + (gateItems.length - 1) * colGap;
      const startX = BAND_PAD_X + Math.round((maxRowW - rowW) / 2);
      const y = gateRowIdx * rowPitch + BAND_HEAD_H;
      gateItems.forEach((g, colIdx) => {
        positions.set(g.id, { x: startX + colIdx * (NODE_WIDTH + colGap), y });
        gridCoord.set(g.id, { row: gateRowIdx, col: colIdx });
        allRanks.set(g.id, maxTaskRank + 1 + colIdx);
      });
      bandSpecs.push({
        id: 'stage-band-gates',
        index: gateRowIdx + 1,
        title: '独立验收门禁与冷启交付',
        itemIds: gateItems.map(g => g.id),
        parallel: false,
        isGateStage: true,
      });
    }
  } else {
    // Horizontal LR
    const colGap = 76;
    const rowGap = 28;
    const maxInnerH = maxLayerWidth * NODE_HEIGHT + (maxLayerWidth - 1) * rowGap;
    const colPitch = NODE_WIDTH + BAND_PAD_X * 2 + colGap;

    sortedRanks.forEach((r, colIdx) => {
      const colItems = layers.get(r)!;
      const colInnerH = colItems.length * NODE_HEIGHT + (colItems.length - 1) * rowGap;
      const startY = BAND_HEAD_H + Math.round((maxInnerH - colInnerH) / 2);
      const x = colIdx * colPitch + BAND_PAD_X;
      colItems.forEach((t, rowIdx) => {
        positions.set(t.id, { x, y: startY + rowIdx * (NODE_HEIGHT + rowGap) });
        gridCoord.set(t.id, { row: rowIdx, col: colIdx });
      });
      const distinctPhases = [...new Set(colItems.map(t => t.phase || '').filter(Boolean))];
      const title = colItems.length > 1
        ? (distinctPhases.length === 1 ? distinctPhases[0] : '并行开发阶段')
        : (distinctPhases[0] || `阶段 ${colIdx + 1}`);
      bandSpecs.push({
        id: `stage-band-${colIdx}`,
        index: colIdx + 1,
        title,
        itemIds: colItems.map(t => t.id),
        parallel: colItems.length > 1,
      });
    });

    if (showTwinGates && gateItems.length > 0) {
      gateItems.forEach((g, idx) => {
        const colIdx = sortedRanks.length + idx;
        const startY = BAND_HEAD_H + Math.round((maxInnerH - NODE_HEIGHT) / 2);
        const x = colIdx * colPitch + BAND_PAD_X;
        positions.set(g.id, { x, y: startY });
        gridCoord.set(g.id, { row: 0, col: colIdx });
        allRanks.set(g.id, maxTaskRank + 1 + idx);
        bandSpecs.push({
          id: `stage-band-gate-${idx}`,
          index: colIdx + 1,
          title: g.phase || '门禁交付',
          itemIds: [g.id],
          parallel: false,
          isGateStage: true,
        });
      });
    }
  }

  const parallelCount = sortedRanks
    .map(r => layers.get(r)!.length)
    .filter(len => len > 1)
    .reduce((sum, len) => sum + len, 0);

  return {
    resolvedMode,
    positions,
    bandSpecs,
    ranks: allRanks,
    gridCoord,
    parallelCount,
    stageCount: bandSpecs.length,
  };
}

function collectLineage(items: GraphItem[], rootId: string) {
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const t of items) {
    parents.set(t.id, [...t.dependsOn]);
    children.set(t.id, []);
  }
  for (const t of items) {
    for (const d of t.dependsOn) {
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
  const allDone = data.totalCount > 0 && data.doneCount === data.totalCount;
  return (
    <div
      className={`dag-band${data.parallel ? ' is-parallel' : ''}${data.isGateStage ? ' is-gate' : ''}${data.collapsed ? ' is-collapsed' : ''}`}
      style={{ width: data.bandWidth, height: data.bandHeight }}
    >
      <div className="dag-band-head">
        <span className="dag-band-num">{String(data.index).padStart(2, '0')}</span>
        <strong className="dag-band-title">{data.title}</strong>
        <div className="dag-band-actions">
          {data.parallel && (
            <span className="dag-parallel-badge"><Sparkles size={10} /> {data.totalCount} 路并行</span>
          )}
          <span className={`dag-band-progress${allDone ? ' is-done' : ''}`}>
            {data.doneCount}/{data.totalCount}
          </span>
          <button
            type="button"
            className="dag-band-toggle nodrag nopan"
            onClick={e => { e.stopPropagation(); data.onToggleCollapse(data.bandId); }}
            title={data.collapsed ? '展开该阶段' : '折叠该阶段'}
          >
            {data.collapsed ? <><ChevronRight size={12} /> 展开</> : <><ChevronDown size={12} /> 折叠</>}
          </button>
        </div>
      </div>
    </div>
  );
});

const DagTaskNode = memo(function DagTaskNode({ data }: NodeProps<DagNode>) {
  const { item, selected, dimmed, httpSummary, browserSummary, activeHandles, onSelect, onExpandStage } = data;
  const phase = item.phase || '工程任务';
  const reqs = item.requirementIds ?? [];
  const roleMeta = pickItemRoleMeta(item);
  const RoleIcon = roleMeta.icon;

  return (
    <div
      className={`dag-node dag-kind-${item.kind} dag-status-${item.status}${item.isCritical ? ' is-critical' : ''}${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}`}
      data-task={item.id}
      data-critical={item.isCritical ? 'true' : undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(item.id); } }}
    >
      <Handle id="t-top" type="target" position={Position.Top} className={`dag-handle${activeHandles.top ? '' : ' is-ghost'}`} />
      <Handle id="t-left" type="target" position={Position.Left} className={`dag-handle${activeHandles.left ? '' : ' is-ghost'}`} />

      <div className="dag-node-header">
        <span className="dag-drag-grip" title="按住拖拽节点"><GripVertical size={13} /></span>
        <span className={`dag-role-ico dag-tone-${roleMeta.tone}`}>
          <RoleIcon size={14} />
        </span>
        <div className="dag-header-meta">
          <span className="dag-node-id">{item.id}</span>
          <span className="dag-node-phase">{phase}</span>
        </div>
        <span className={`dag-pill dag-pill-${item.status}`}>
          {item.status === 'passed' && <CheckCircle2 size={11} />}
          {item.status === 'running' && <Loader2 size={11} className="st-spin" />}
          {item.status === 'failed' && <XCircle size={11} />}
          {item.status === 'planned' && <Circle size={10} />}
          {item.statusLabel}
        </span>
      </div>

      <div className="dag-node-body">
        <div className="dag-node-title">{item.title}</div>
        {item.description && <div className="dag-node-desc">{item.description}</div>}
        {item.kind === 'task' && item.cpm && (
          <div className="dag-cpm-row">
            <span>{item.estimate?.storyPoints ?? '—'} SP · E {item.cpm.expectedHours}h</span>
            <span>ES–EF {item.cpm.es}–{item.cpm.ef}h</span>
            <span className={item.isCritical ? 'dag-tf-crit' : 'dag-tf-ok'}>
              {item.isCritical ? 'CP · TF 0' : `TF ${item.cpm.totalFloat}h`}
            </span>
          </div>
        )}
      </div>

      <div className="dag-node-foot">
        {item.kind === 'collapsed_stage' && item.collapsedStageId && onExpandStage ? (
          <>
            <span className="dag-foot-meta">已折叠 {item.collapsedCount ?? 0} 个节点</span>
            <button
              type="button"
              className="dag-expand-link nodrag nopan"
              onClick={e => { e.stopPropagation(); onExpandStage(item.collapsedStageId!); }}
            >
              点击展开 →
            </button>
          </>
        ) : item.kind !== 'task' ? (
          <>
            <span className={`dag-kind-tag dag-kind-tag-${item.kind}`}>{KIND_LABELS[item.kind]}</span>
            <span className="dag-foot-checks">{item.metricText || item.owner || ''}</span>
          </>
        ) : (
          <>
            <div className="dag-foot-reqs">
              {reqs.slice(0, 2).map(r => <code key={r}>{r}</code>)}
              {reqs.length > 2 && <span className="dag-req-more">+{reqs.length - 2}</span>}
              {reqs.length === 0 && <span className="dag-foot-meta">{item.owner || '全栈'}</span>}
            </div>
            <span className="dag-foot-checks">
              {item.commitSha
                ? `${item.commitSha.slice(0, 7)} · ${item.writtenFiles?.length ?? 0} 文件`
                : (httpSummary || browserSummary ? [httpSummary, browserSummary].filter(Boolean).join(' · ') : (item.owner || '待派发'))}
            </span>
          </>
        )}
      </div>

      <Handle id="s-right" type="source" position={Position.Right} className={`dag-handle${activeHandles.right ? '' : ' is-ghost'}`} />
      <Handle id="s-bottom" type="source" position={Position.Bottom} className={`dag-handle${activeHandles.bottom ? '' : ' is-ghost'}`} />
    </div>
  );
});

const DagSmartEdge = memo(function DagSmartEdge(props: EdgeProps<DagEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data } = props;
  const routeKind = data?.routeKind ?? 'bezier';
  const span = data?.rankSpan ?? 1;
  const dir = data?.arcDir ?? 1;

  let edgePath: string;
  let labelX = (sourceX + targetX) / 2;
  let labelY = (sourceY + targetY) / 2;

  if (routeKind === 'step') {
    [edgePath, labelX, labelY] = getSmoothStepPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      borderRadius: 18,
      offset: 28,
    });
  } else if (routeKind === 'loop') {
    const outerX = Math.min(sourceX, targetX) - 72;
    edgePath = `M ${sourceX} ${sourceY} C ${outerX} ${sourceY}, ${outerX} ${targetY}, ${targetX} ${targetY}`;
    labelX = outerX + 18;
    labelY = (sourceY + targetY) / 2;
  } else if (routeKind === 'skip-h' && Math.abs(targetY - sourceY) < 32) {
    const arch = Math.min(185, 118 + (span - 1) * 24) * dir;
    const midY = (sourceY + targetY) / 2 + arch;
    const c1x = sourceX + (targetX - sourceX) * 0.22;
    const c2x = sourceX + (targetX - sourceX) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${c1x} ${midY}, ${c2x} ${midY}, ${targetX} ${targetY}`;
    labelY = midY - arch * 0.25;
  } else if (routeKind === 'skip-v' && Math.abs(targetX - sourceX) < 32) {
    const arch = Math.min(220, 170 + (span - 1) * 26) * dir;
    const midX = (sourceX + targetX) / 2 + arch;
    const c1y = sourceY + (targetY - sourceY) * 0.22;
    const c2y = sourceY + (targetY - sourceY) * 0.78;
    edgePath = `M ${sourceX} ${sourceY} C ${midX} ${c1y}, ${midX} ${c2y}, ${targetX} ${targetY}`;
    labelX = midX - arch * 0.25;
  } else {
    [edgePath, labelX, labelY] = getBezierPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
      curvature: 0.36,
    });
  }

  return (
    <>
      <BaseEdge path={edgePath} markerEnd={markerEnd} style={style} />
      {data?.labelText && (
        <EdgeLabelRenderer>
          <div
            className={`dag-edge-pill dag-edge-pill-${data.labelTone || 'indigo'}`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {data.labelText}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

const nodeTypes = { stageBand: StageBand, dagTask: DagTaskNode };
const edgeTypes = { dagEdge: DagSmartEdge };

function CanvasInner({
  taskItems,
  gateItems,
  criticalEdgeSet,
  run,
  automatic,
  layoutMode,
  showTwinGates,
  selectedId,
  focusLineage,
  resetTick,
  onSelect,
  onHasCustomChange,
}: {
  taskItems: GraphItem[];
  gateItems: GraphItem[];
  criticalEdgeSet: Set<string>;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  layoutMode: LayoutMode;
  showTwinGates: boolean;
  selectedId: string | null;
  focusLineage: boolean;
  resetTick: number;
  onSelect: (id: string | null) => void;
  onHasCustomChange: (hasCustom: boolean) => void;
}) {
  const rf = useReactFlow();
  const [zoomPct, setZoomPct] = useState(100);
  const [collapsedBands, setCollapsedBands] = useState<Record<string, boolean>>({});
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
  const layout = useMemo(
    () => computeTwinLayout(taskItems, gateItems, layoutMode, showTwinGates),
    [taskItems, gateItems, layoutMode, showTwinGates],
  );

  const allItems = useMemo(
    () => (showTwinGates ? [...taskItems, ...gateItems] : taskItems),
    [taskItems, gateItems, showTwinGates],
  );
  const itemById = useMemo(() => new Map(allItems.map(i => [i.id, i])), [allItems]);

  const storageKey = `taskflow:dag-pos:${run?.id || 'draft'}:${layout.resolvedMode}:${showTwinGates ? 'twin' : 'tasks'}`;
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>(() => loadSavedPositions(storageKey));

  useEffect(() => {
    setCustomPositions(loadSavedPositions(storageKey));
    setCollapsedBands({});
  }, [storageKey]);

  useEffect(() => {
    if (resetTick === 0) return;
    setCustomPositions({});
    setCollapsedBands({});
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore */ }
    const t = setTimeout(() => {
      rf.fitView({ padding: 0.12, maxZoom: 1.05, duration: 280 });
    }, 40);
    return () => clearTimeout(t);
  }, [resetTick, storageKey, rf]);

  useEffect(() => {
    onHasCustomChange(Object.keys(customPositions).length > 0 || Object.values(collapsedBands).some(Boolean));
  }, [customPositions, collapsedBands, onHasCustomChange]);

  const toggleBandCollapse = useCallback((bandId: string) => {
    setCollapsedBands(prev => ({ ...prev, [bandId]: !prev[bandId] }));
  }, []);

  // Resolve visible items + collapsed stage proxy items & remapped dependencies
  const { visibleItems, visiblePositions, visibleCoord, bandViews } = useMemo(() => {
    const remap = new Map<string, string>();
    const vItems: GraphItem[] = [];
    const vPos = new Map<string, { x: number; y: number }>();
    const vCoord = new Map<string, { row: number; col: number }>();
    const bViews: { spec: BandSpec; collapsed: boolean; memberIds: string[]; doneCount: number; totalCount: number }[] = [];

    for (const spec of layout.bandSpecs) {
      const isCollapsed = Boolean(collapsedBands[spec.id]);
      const members = spec.itemIds.map(id => itemById.get(id)).filter((x): x is GraphItem => Boolean(x));
      const doneCount = members.filter(m => m.status === 'passed').length;

      if (isCollapsed && members.length > 0) {
        const proxyId = `COLLAPSED-${spec.id}`;
        for (const m of members) remap.set(m.id, proxyId);
        // Compute average center position of its members
        let sumX = 0;
        let minY = Infinity;
        let firstCoord = { row: 0, col: 0 };
        members.forEach((m, idx) => {
          const p = customPositions[m.id] ?? layout.positions.get(m.id) ?? { x: 0, y: 0 };
          sumX += p.x;
          minY = Math.min(minY, p.y);
          if (idx === 0) firstCoord = layout.gridCoord.get(m.id) ?? { row: 0, col: 0 };
        });
        const anyFailed = members.some(m => m.status === 'failed');
        const anyRunning = members.some(m => m.status === 'running');
        const st: TaskStatusKind = anyFailed ? 'failed' : anyRunning ? 'running' : (doneCount === members.length ? 'passed' : 'planned');
        const proxyDeps = [...new Set(members.flatMap(m => m.dependsOn))].filter(d => !spec.itemIds.includes(d));

        vItems.push({
          id: proxyId,
          title: `${spec.title}（${members.length} 项）`,
          description: members.map(m => m.title).join(' · '),
          phase: `阶段 ${String(spec.index).padStart(2, '0')}`,
          dependsOn: proxyDeps,
          requirementIds: [],
          kind: 'collapsed_stage',
          status: st,
          statusLabel: st === 'passed' ? '全部通过' : st === 'failed' ? '存在失败' : st === 'running' ? '执行中' : '待执行',
          collapsedStageId: spec.id,
          collapsedCount: members.length,
        });
        vPos.set(proxyId, customPositions[proxyId] ?? { x: Math.round(sumX / members.length), y: Number.isFinite(minY) ? minY : BAND_HEAD_H });
        vCoord.set(proxyId, firstCoord);
        bViews.push({ spec, collapsed: true, memberIds: [proxyId], doneCount, totalCount: members.length });
      } else {
        for (const m of members) {
          vItems.push(m);
          vPos.set(m.id, customPositions[m.id] ?? layout.positions.get(m.id) ?? { x: 0, y: 0 });
          vCoord.set(m.id, layout.gridCoord.get(m.id) ?? { row: 0, col: 0 });
        }
        bViews.push({ spec, collapsed: false, memberIds: members.map(m => m.id), doneCount, totalCount: members.length });
      }
    }

    // Remap dependsOn through collapsed stage proxies
    const remappedItems = vItems.map(item => ({
      ...item,
      dependsOn: [...new Set(item.dependsOn.map(d => remap.get(d) ?? d))].filter(d => d !== item.id),
    }));

    return { visibleItems: remappedItems, visiblePositions: vPos, visibleCoord: vCoord, bandViews: bViews };
  }, [layout, collapsedBands, itemById, customPositions]);

  const lineage = useMemo(() => (selectedId ? collectLineage(visibleItems, selectedId) : null), [visibleItems, selectedId]);
  const reworkRounds = Math.max(0, (automatic?.attempts?.length ?? run?.automaticDelivery?.attempts?.length ?? 0) - 1);

  const { edges, activeHandlesMap } = useMemo(() => {
    const byId = new Map(visibleItems.map(t => [t.id, t]));
    const list: DagEdge[] = [];
    const handlesMap = new Map<string, { top: boolean; bottom: boolean; left: boolean; right: boolean }>();
    for (const t of visibleItems) {
      handlesMap.set(t.id, { top: false, bottom: false, left: false, right: false });
    }
    let skipIndex = 0;

    for (const item of visibleItems) {
      for (const dep of item.dependsOn) {
        const srcItem = byId.get(dep);
        if (!srcItem || dep === item.id) continue;
        const related = selectedId && (item.id === selectedId || dep === selectedId
          || (lineage && ((lineage.upstream.has(dep) && lineage.upstream.has(item.id))
            || (lineage.downstream.has(dep) && lineage.downstream.has(item.id)))));
        const dimmed = Boolean(focusLineage && selectedId && !related);

        const srcCoord = visibleCoord.get(dep) ?? { row: 0, col: 0 };
        const tgtCoord = visibleCoord.get(item.id) ?? { row: 0, col: 0 };
        const rankSpan = Math.max(1, (layout.ranks.get(item.id) ?? 0) - (layout.ranks.get(dep) ?? 0));

        let sourceHandle: 's-right' | 's-bottom' = 's-bottom';
        let targetHandle: 't-left' | 't-top' = 't-top';
        let routeKind: DagEdgeData['routeKind'] = 'bezier';
        let arcDir: 1 | -1 = 1;

        if (srcCoord.row === tgtCoord.row && tgtCoord.col > srcCoord.col) {
          sourceHandle = 's-right';
          targetHandle = 't-left';
          if (tgtCoord.col - srcCoord.col > 1 && layout.resolvedMode !== 'tb') {
            routeKind = 'skip-h';
            arcDir = (skipIndex++ % 2 === 0) ? -1 : 1;
          }
        } else if (layout.resolvedMode === 'lr') {
          sourceHandle = 's-right';
          targetHandle = 't-left';
          if (rankSpan > 1) {
            routeKind = 'skip-h';
            arcDir = (skipIndex++ % 2 === 0) ? 1 : -1;
          }
        } else {
          sourceHandle = 's-bottom';
          targetHandle = 't-top';
          routeKind = (layout.resolvedMode === 'folded' || item.kind === 'qa_audit') ? 'step' : 'bezier';
          if (layout.resolvedMode === 'tb' && rankSpan > 1 && item.kind === 'task') {
            routeKind = 'skip-v';
            arcDir = (skipIndex++ % 2 === 0) ? 1 : -1;
          }
        }

        const srcH = handlesMap.get(dep);
        const tgtH = handlesMap.get(item.id);
        if (srcH) srcH[sourceHandle === 's-right' ? 'right' : 'bottom'] = true;
        if (tgtH) tgtH[targetHandle === 't-left' ? 'left' : 'top'] = true;

        // Semantic stroke & crisp pill label
        const isCriticalEdge = criticalEdgeSet.has(`${dep}->${item.id}`);
        let stroke = '#6366f1';
        let labelText: string | undefined;
        let labelTone: DagEdgeData['labelTone'] = 'indigo';

        if (item.kind === 'checkpoint') {
          stroke = srcItem.status === 'passed' ? '#0d9488' : '#94a3b8';
          labelText = srcItem.status === 'passed' ? '复验' : '待复验';
          labelTone = 'teal';
        } else if (item.kind === 'done') {
          stroke = srcItem.status === 'passed' ? '#16a34a' : srcItem.status === 'failed' ? '#dc2626' : '#94a3b8';
          labelText = srcItem.status === 'passed' ? '放行' : srcItem.status === 'failed' ? '拦截' : '待放行';
          labelTone = srcItem.status === 'passed' ? 'green' : srcItem.status === 'failed' ? 'red' : 'indigo';
        } else if (item.kind === 'qa_audit') {
          stroke = srcItem.status === 'passed' ? '#16a34a' : '#4f46e5';
          labelText = '提交验收';
          labelTone = srcItem.status === 'passed' ? 'green' : 'indigo';
        } else if (isCriticalEdge) {
          stroke = '#ea580c';
          labelText = '关键路径';
          labelTone = 'red';
        } else if (related) {
          stroke = '#4f46e5';
        } else if (srcItem.status === 'passed') {
          stroke = '#16a34a';
        } else if (srcItem.status === 'running') {
          stroke = '#4f46e5';
        } else if (srcItem.status === 'failed') {
          stroke = '#dc2626';
        } else {
          stroke = '#94a3b8';
        }

        list.push({
          id: `${dep}->${item.id}`,
          source: dep,
          target: item.id,
          sourceHandle,
          targetHandle,
          type: 'dagEdge',
          zIndex: isCriticalEdge ? 2 : 1,
          animated: Boolean(srcItem.status === 'running' || related),
          data: { routeKind, rankSpan, arcDir, labelText, labelTone, isCritical: isCriticalEdge },
          style: {
            stroke,
            strokeWidth: isCriticalEdge ? 2.6 : related ? 2.4 : 1.75,
            opacity: dimmed ? 0.14 : 0.94,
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

    // Add amber dashed rework loop edge when rework actually occurred in this run
    if (showTwinGates && reworkRounds > 0 && byId.has('GATE-QA') && visibleItems.length > 0) {
      const firstTask = visibleItems.find(i => i.kind === 'task' || i.kind === 'collapsed_stage');
      if (firstTask) {
        const qaH = handlesMap.get('GATE-QA');
        const firstH = handlesMap.get(firstTask.id);
        if (qaH) qaH.left = true;
        if (firstH) firstH.left = true;
        list.push({
          id: `rework-loop-GATE-QA->${firstTask.id}`,
          source: 'GATE-QA',
          target: firstTask.id,
          sourceHandle: 't-left',
          targetHandle: 't-left',
          type: 'dagEdge',
          zIndex: 1,
          data: { routeKind: 'loop', labelText: `自动返工 ${reworkRounds} 轮`, labelTone: 'amber' },
          style: { stroke: '#d97706', strokeWidth: 1.75, strokeDasharray: '5 4', opacity: 0.9 },
          markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13, color: '#d97706' },
        });
      }
    }

    return { edges: list, activeHandlesMap: handlesMap };
  }, [visibleItems, visibleCoord, layout, selectedId, focusLineage, lineage, showTwinGates, reworkRounds, criticalEdgeSet]);

  const nodes = useMemo<AnyDagNode[]>(() => {
    const bandNodes: StageBandNode[] = bandViews.map(({ spec, collapsed, memberIds, doneCount, totalCount }) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const mid of memberIds) {
        const p = visiblePositions.get(mid);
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
          bandId: spec.id,
          index: spec.index,
          title: spec.title,
          doneCount,
          totalCount,
          parallel: spec.parallel && !collapsed,
          collapsed,
          isGateStage: spec.isGateStage,
          bandWidth: (maxX - minX) + BAND_PAD_X * 2,
          bandHeight: (maxY - minY) + BAND_HEAD_H + BAND_PAD_BOTTOM,
          onToggleCollapse: toggleBandCollapse,
        },
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
      };
    });

    const itemNodes: DagNode[] = visibleItems.map(item => {
      const pos = visiblePositions.get(item.id) ?? { x: 0, y: 0 };
      const inLineage = !focusLineage || !lineage || lineage.upstream.has(item.id) || lineage.downstream.has(item.id);
      return {
        id: item.id,
        type: 'dagTask',
        position: pos,
        draggable: true,
        selectable: true,
        zIndex: item.id === selectedId ? 4 : 2,
        data: {
          item,
          selected: item.id === selectedId,
          dimmed: !inLineage,
          httpSummary: statusInfo.httpSummary,
          browserSummary: statusInfo.browserSummary,
          activeHandles: activeHandlesMap.get(item.id) ?? { top: false, bottom: false, left: false, right: false },
          onSelect: id => onSelect(id),
          onExpandStage: stageId => setCollapsedBands(prev => ({ ...prev, [stageId]: false })),
        },
      };
    });
    return [...bandNodes, ...itemNodes];
  }, [bandViews, visibleItems, visiblePositions, focusLineage, lineage, selectedId, statusInfo, activeHandlesMap, onSelect, toggleBandCollapse]);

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
      rf.fitView({ padding: 0.16, maxZoom: 0.96, duration: 260 });
    }, 60);
    return () => clearTimeout(timer);
  }, [taskItems.length, run?.id, layout.resolvedMode, showTwinGates, rf]);

  const handleFit = useCallback(() => {
    rf.fitView({ padding: 0.16, maxZoom: 0.96, duration: 240 });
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
        fitViewOptions={{ padding: 0.16, maxZoom: 0.96 }}
        minZoom={0.35}
        maxZoom={1.75}
        proOptions={{ hideAttribution: true }}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onNodeClick={(_e, node) => { if (node.type === 'dagTask') onSelect(node.id); }}
        onPaneClick={() => onSelect(null)}
        onMoveEnd={(_e, vp) => setZoomPct(Math.round(vp.zoom * 100))}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="#cbd5e1" />
        <MiniMap
          pannable
          zoomable
          className="dag-minimap"
          nodeStrokeWidth={2}
          nodeColor={n => {
            if (n.type === 'stageBand') return 'transparent';
            const item = (n.data as DagNodeData | undefined)?.item;
            if (item?.kind === 'checkpoint') return '#0d9488';
            if (item?.kind === 'qa_audit') return '#d97706';
            if (item?.status === 'passed') return '#16a34a';
            if (item?.status === 'running') return '#4f46e5';
            if (item?.status === 'failed') return '#dc2626';
            return '#94a3b8';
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

function deriveClientSchedule(tasks: PlanTask[]): PlanSchedule | null {
  if (!tasks.length) return null;
  const round2 = (n: number) => Number(n.toFixed(2));
  const nodes = tasks.map(t => {
    const est = t.estimate ?? { optimisticHours: 2, mostLikelyHours: 3, pessimisticHours: 5, storyPoints: 2 };
    const expectedHours = t.cpm?.expectedHours ?? round2((est.optimisticHours + 4 * est.mostLikelyHours + est.pessimisticHours) / 6);
    const stdDevHours = t.cpm?.stdDevHours ?? round2((est.pessimisticHours - est.optimisticHours) / 6);
    return {
      id: t.id,
      title: t.workflowModule?.name || t.title,
      phase: t.phase || t.workflowModule?.group || '工程任务',
      owner: t.owner || '全栈',
      dependsOn: [...(t.dependsOn ?? [])],
      estimate: est,
      expectedHours,
      stdDevHours,
      variance: Number((stdDevHours * stdDevHours).toFixed(4)),
      layer: t.cpm?.layer ?? 0,
      es: t.cpm?.es ?? 0,
      ef: t.cpm?.ef ?? expectedHours,
      ls: t.cpm?.ls ?? 0,
      lf: t.cpm?.lf ?? expectedHours,
      totalFloat: t.cpm?.totalFloat ?? 0,
      freeFloat: t.cpm?.freeFloat ?? 0,
      isCritical: t.cpm?.isCritical ?? false,
    };
  });
  const hasCpm = tasks.every(t => Boolean(t.cpm));
  if (!hasCpm) {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const inDeg = new Map(nodes.map(n => [n.id, 0]));
    const succ = new Map<string, string[]>(nodes.map(n => [n.id, []]));
    for (const n of nodes) {
      for (const d of n.dependsOn) {
        if (byId.has(d) && d !== n.id) {
          inDeg.set(n.id, (inDeg.get(n.id) ?? 0) + 1);
          succ.get(d)!.push(n.id);
        }
      }
    }
    const q = nodes.filter(n => (inDeg.get(n.id) ?? 0) === 0).map(n => n.id);
    const topo: string[] = [];
    for (let i = 0; i < q.length; i += 1) {
      const id = q[i];
      topo.push(id);
      for (const nx of succ.get(id) ?? []) {
        const r = (inDeg.get(nx) ?? 1) - 1;
        inDeg.set(nx, r);
        if (r === 0) q.push(nx);
      }
    }
    let total = 0;
    for (const id of topo) {
      const n = byId.get(id)!;
      const validDeps = n.dependsOn.filter(d => byId.has(d) && d !== id);
      n.layer = validDeps.length ? Math.max(...validDeps.map(d => byId.get(d)!.layer)) + 1 : 0;
      n.es = validDeps.length ? round2(Math.max(...validDeps.map(d => byId.get(d)!.ef))) : 0;
      n.ef = round2(n.es + n.expectedHours);
      if (n.ef > total) total = n.ef;
    }
    for (let i = topo.length - 1; i >= 0; i -= 1) {
      const n = byId.get(topo[i])!;
      const kids = succ.get(n.id) ?? [];
      n.lf = kids.length ? round2(Math.min(...kids.map(k => byId.get(k)!.ls))) : total;
      n.ls = round2(n.lf - n.expectedHours);
      n.totalFloat = Math.abs(n.ls - n.es) < 1e-6 ? 0 : round2(Math.max(0, n.ls - n.es));
      const nextEs = kids.length ? Math.min(...kids.map(k => byId.get(k)!.es)) : total;
      n.freeFloat = Math.abs(nextEs - n.ef) < 1e-6 ? 0 : round2(Math.max(0, nextEs - n.ef));
      n.isCritical = n.totalFloat === 0;
    }
  }
  const totalExpectedHours = round2(Math.max(0, ...nodes.map(n => n.ef)));
  const totalStoryPoints = nodes.reduce((s, n) => s + (n.estimate.storyPoints ?? 0), 0);
  const criticalTaskIds = nodes.filter(n => n.isCritical).map(n => n.id);
  const critSet = new Set(criticalTaskIds);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const criticalEdges: string[] = [];
  for (const n of nodes) {
    if (!n.isCritical) continue;
    for (const dep of n.dependsOn) {
      const p = byId.get(dep);
      if (p && critSet.has(dep) && Math.abs(n.es - p.ef) < 1e-6) {
        criticalEdges.push(`${dep}->${n.id}`);
      }
    }
  }
  const critVar = nodes.filter(n => n.isCritical).reduce((s, n) => s + (n.variance ?? 0), 0);
  return {
    tasks: nodes,
    layers: [],
    totalExpectedHours,
    totalStoryPoints,
    criticalPaths: criticalTaskIds.length ? [criticalTaskIds] : [],
    criticalTaskIds,
    criticalEdges,
    criticalPathStdDev: round2(Math.sqrt(critVar)),
  };
}

export function TaskDagView({
  projectId,
  run,
  automatic,
  focusTaskId,
  onFocusConsumed,
  onStartDelivery,
  onLaunchVersion,
  onToast,
}: {
  projectId: string;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  focusTaskId?: string | null;
  onFocusConsumed?: () => void;
  onStartDelivery: () => void;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const [subMode, setSubMode] = useState<'graph' | 'gantt' | 'list' | 'docs' | 'editor'>('graph');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('smart');
  const [showTwinGates, setShowTwinGates] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'detail' | 'logs'>('detail');
  const [onlyIssueLogs, setOnlyIssueLogs] = useState(false);
  const [focusLineage, setFocusLineage] = useState(false);
  const [hasCustomPos, setHasCustomPos] = useState(false);
  const [resetTick, setResetTick] = useState(0);

  const tasks = run?.tasks ?? [];
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
  const schedule = useMemo<PlanSchedule | null>(
    () => run?.schedule ?? automatic?.schedule ?? deriveClientSchedule(tasks),
    [run?.schedule, automatic?.schedule, tasks],
  );
  const schedTaskMap = useMemo(
    () => new Map((schedule?.tasks ?? []).map(t => [t.id, t])),
    [schedule],
  );
  const criticalEdgeSet = useMemo(
    () => new Set(schedule?.criticalEdges ?? []),
    [schedule],
  );

  const taskStatusMap = useMemo(
    () => (automatic?.taskStatuses ?? run?.taskStatuses ?? {}),
    [automatic?.taskStatuses, run?.taskStatuses],
  );

  const taskItems = useMemo<GraphItem[]>(() => tasks.map(t => {
    const sc = schedTaskMap.get(t.id);
    const liveTask = taskStatusMap[t.id];
    const cpm: TaskCpmMetrics | undefined = t.cpm ?? (sc
      ? {
        expectedHours: sc.expectedHours,
        stdDevHours: sc.stdDevHours,
        es: sc.es,
        ef: sc.ef,
        ls: sc.ls,
        lf: sc.lf,
        totalFloat: sc.totalFloat,
        freeFloat: sc.freeFloat,
        isCritical: sc.isCritical,
        layer: sc.layer,
      }
      : undefined);
    const liveStatus: TaskStatusKind = liveTask
      ? (liveTask.status === 'passed'
        ? 'passed'
        : liveTask.status === 'running'
          ? 'running'
          : liveTask.status === 'failed'
            ? 'failed'
            : 'planned')
      : statusInfo.kind;
    const liveLabel = liveTask
      ? (liveTask.status === 'passed'
        ? '已提交通过'
        : liveTask.status === 'running'
          ? '编码中'
          : liveTask.status === 'failed'
            ? '失败'
            : '待执行')
      : statusInfo.label;
    return {
      id: t.id,
      title: t.workflowModule?.name || t.title,
      description: t.description,
      phase: t.phase || t.workflowModule?.group || '工程任务',
      owner: t.owner || '全栈',
      dependsOn: [...(t.dependsOn ?? [])],
      requirementIds: [...(t.requirementIds ?? [])],
      acceptance: t.acceptance,
      writePaths: t.writePaths ?? t.suggestedFiles,
      kind: 'task',
      status: liveStatus,
      statusLabel: liveLabel,
      commitSha: liveTask?.commitSha ?? null,
      writtenFiles: liveTask?.writtenFiles ?? [],
      sourceTask: t,
      estimate: t.estimate ?? sc?.estimate,
      cpm,
      isCritical: Boolean(cpm?.isCritical),
    };
  }), [tasks, statusInfo, schedTaskMap, taskStatusMap]);

  const gateItems = useMemo(() => buildGateItems(tasks, run, automatic), [tasks, run, automatic]);
  const allItems = useMemo(() => (showTwinGates ? [...taskItems, ...gateItems] : taskItems), [taskItems, gateItems, showTwinGates]);
  const selectedItem = useMemo(() => allItems.find(i => i.id === selectedId) ?? null, [allItems, selectedId]);
  const layoutSummary = useMemo(
    () => computeTwinLayout(taskItems, gateItems, layoutMode, showTwinGates),
    [taskItems, gateItems, layoutMode, showTwinGates],
  );

  // Focus task jumped to from Ctrl+K Command Palette
  useEffect(() => {
    if (focusTaskId && allItems.some(i => i.id === focusTaskId)) {
      setSubMode('graph');
      setSelectedId(focusTaskId);
      setInspectorTab('detail');
      onFocusConsumed?.();
    }
  }, [focusTaskId, allItems, onFocusConsumed]);

  useEffect(() => {
    if (selectedId && !selectedId.startsWith('COLLAPSED-') && !allItems.some(t => t.id === selectedId)) {
      setSelectedId(null);
    }
  }, [allItems, selectedId]);

  const edgeCount = useMemo(() => {
    const valid = new Set(allItems.map(t => t.id));
    return allItems.reduce((sum, t) => sum + t.dependsOn.filter(d => valid.has(d) && d !== t.id).length, 0);
  }, [allItems]);

  const downstreamOf = useCallback(
    (id: string) => allItems.filter(t => t.dependsOn.includes(id)).map(t => t.id),
    [allItems],
  );

  const runEvents = useMemo(() => {
    const list = run?.events ?? [];
    return onlyIssueLogs ? list.filter(e => e.level === 'error' || e.level === 'warn') : list;
  }, [run?.events, onlyIssueLogs]);

  const ad = automatic ?? run?.automaticDelivery ?? null;
  const lastAttempt = ad?.attempts?.at(-1);
  const rv = ad?.releaseVerification;

  const archArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'architecture.md')
    ?? run?.artifacts?.find(a => a.name === 'task.md');
  const taskDocArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'task.md');
  const scheduleArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'schedule-plan.md');

  if (!tasks.length) {
    return (
      <div className="dag-view-root">
        <div className="dag-topbar">
          <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
            <button type="button" role="tab" data-testid="dag-tab-editor" aria-selected={subMode === 'editor'} onClick={() => setSubMode('editor')}>
              <Workflow size={14} /> 流程设计器（可改流程）
            </button>
            <button type="button" role="tab" data-testid="dag-tab-graph" aria-selected={subMode !== 'editor'} onClick={() => setSubMode('graph')}>
              <GitBranch size={14} /> 网络图 DAG
            </button>
          </div>
          <div className="dag-topbar-right">
            <button type="button" className="st-btn st-btn-primary st-btn-sm" onClick={onStartDelivery}>启动自动交付</button>
          </div>
        </div>
        {subMode === 'editor' ? (
          <div className="st-scroll-pane">
            <WorkflowEditorPanel projectId={projectId} onLaunchVersion={onLaunchVersion} onToast={onToast} />
          </div>
        ) : (
          <div className="st-empty">
            <GitBranch size={28} strokeWidth={1.5} />
            <h3>尚未生成任务编排图</h3>
            <p>可先点击上方「流程设计器」自定义节点/人工门禁/存量 Git 仓库模式，或直接启动自动交付由 PM Agent 生成并行 DAG。</p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
              <button type="button" className="st-btn st-btn-ghost" onClick={() => setSubMode('editor')}>打开流程设计器</button>
              <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动自动交付</button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="dag-view-root">
      <div className="dag-topbar">
        <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
          <button type="button" role="tab" data-testid="dag-tab-graph" aria-selected={subMode === 'graph'} onClick={() => setSubMode('graph')}>
            <GitBranch size={14} /> 网络图 DAG
          </button>
          <button type="button" role="tab" data-testid="dag-tab-gantt" aria-selected={subMode === 'gantt'} onClick={() => setSubMode('gantt')}>
            <BarChart3 size={14} /> 甘特图 Gantt
          </button>
          <button type="button" role="tab" data-testid="dag-tab-editor" aria-selected={subMode === 'editor'} onClick={() => setSubMode('editor')}>
            <Workflow size={14} /> 流程设计器
          </button>
          <button type="button" role="tab" data-testid="dag-tab-list" aria-selected={subMode === 'list'} onClick={() => setSubMode('list')}>
            <List size={14} /> 任务清单
          </button>
          <button type="button" role="tab" data-testid="dag-tab-docs" aria-selected={subMode === 'docs'} onClick={() => setSubMode('docs')}>
            <FileText size={14} /> 架构与进度文档
          </button>
        </div>

        <div className="dag-topbar-right">
          <span className="dag-count-meta">
            {layoutSummary.stageCount} 阶段 · {allItems.length} 节点 · {edgeCount} 连线
            {layoutSummary.parallelCount > 0 ? ` · ${layoutSummary.parallelCount} 项并行` : ''}
          </span>

          {subMode === 'graph' && (
            <>
              <button
                type="button"
                className={`st-btn st-btn-sm ${showTwinGates ? 'st-btn-active' : 'st-btn-ghost'}`}
                onClick={() => setShowTwinGates(v => !v)}
                title="在编排图中串联独立验收门禁、ZIP 复验检查点与交付终态"
              >
                <Workflow size={12} /> 全流程孪生
              </button>

              <div className="st-segmented st-segmented-sm" role="group" aria-label="编排方向">
                <button type="button" aria-selected={layoutMode === 'smart'} onClick={() => setLayoutMode('smart')} title="智能布局">
                  <Sparkles size={12} /> 智能
                </button>
                <button type="button" aria-selected={layoutMode === 'vertical'} onClick={() => setLayoutMode('vertical')} title="纵向分层">
                  <ArrowDownUp size={12} /> 纵向
                </button>
                <button type="button" aria-selected={layoutMode === 'horizontal'} onClick={() => setLayoutMode('horizontal')} title="横向展开">
                  <ArrowLeftRight size={12} /> 横向
                </button>
              </div>

              {hasCustomPos && (
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-ghost"
                  onClick={() => setResetTick(v => v + 1)}
                  title="恢复自动排版位置与展开状态"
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

      {schedule && (
        <div className="dag-cpm-summary" data-testid="cpm-summary-bar" aria-label="PERT 与 CPM 进度摘要">
          <div className="dag-cpm-stat">
            <span>总期望工期 (PERT E)</span>
            <strong>{schedule.totalExpectedHours} h</strong>
          </div>
          <div className="dag-cpm-stat is-critical">
            <span><Flame size={12} /> 关键路径 (CP · TF=0)</span>
            <strong>{schedule.criticalPaths[0]?.join(' → ') || '—'}</strong>
          </div>
          <div className="dag-cpm-stat">
            <span>关键路径标准差 (σ)</span>
            <strong>±{schedule.criticalPathStdDev} h</strong>
          </div>
          <div className="dag-cpm-stat">
            <span>总工作量</span>
            <strong>{schedule.totalStoryPoints} SP</strong>
          </div>
        </div>
      )}

      {subMode === 'graph' && (
        <div className="dag-stage-wrap">
          <ReactFlowProvider>
            <CanvasInner
              taskItems={taskItems}
              gateItems={gateItems}
              criticalEdgeSet={criticalEdgeSet}
              run={run}
              automatic={automatic}
              layoutMode={layoutMode}
              showTwinGates={showTwinGates}
              selectedId={selectedId}
              focusLineage={focusLineage}
              resetTick={resetTick}
              onSelect={id => setSelectedId(id)}
              onHasCustomChange={setHasCustomPos}
            />
          </ReactFlowProvider>

          {selectedItem && (
            <aside className="dag-drawer" aria-label="节点检查器">
              <div className="dag-drawer-head">
                <div>
                  <div className="dag-drawer-kicker">
                    <code>{selectedItem.id}</code>
                    <span className={`dag-kind-tag dag-kind-tag-${selectedItem.kind}`}>{KIND_LABELS[selectedItem.kind]}</span>
                    <span className={`dag-pill dag-pill-${selectedItem.status}`}>{selectedItem.statusLabel}</span>
                  </div>
                  <h3>{selectedItem.title}</h3>
                </div>
                <button type="button" className="st-icon-btn" onClick={() => setSelectedId(null)} aria-label="关闭详情">
                  <X size={16} />
                </button>
              </div>

              {/* Dual-Tab Inspector Bar (Detail / Live Run Logs) */}
              <div className="dag-drawer-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'detail'}
                  onClick={() => setInspectorTab('detail')}
                >
                  节点详情
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === 'logs'}
                  onClick={() => setInspectorTab('logs')}
                >
                  <Activity size={12} /> 运行日志 ({run?.events?.length ?? 0})
                </button>
              </div>

              {inspectorTab === 'detail' ? (
                <div className="dag-drawer-body">
                  {selectedItem.description && (
                    <section className="dag-drawer-sec">
                      <h4>节点说明</h4>
                      <p>{selectedItem.description}</p>
                    </section>
                  )}

                  <section className="dag-drawer-sec dag-drawer-deps">
                    <div>
                      <h4>前置依赖</h4>
                      <div className="dag-chip-row">
                        {selectedItem.dependsOn.length ? selectedItem.dependsOn.map(dep => (
                          <button key={dep} type="button" className="dag-chip-btn" onClick={() => setSelectedId(dep)}>{dep}</button>
                        )) : <span className="dag-muted">起始节点</span>}
                      </div>
                    </div>
                    <div>
                      <h4>后续流向</h4>
                      <div className="dag-chip-row">
                        {downstreamOf(selectedItem.id).length ? downstreamOf(selectedItem.id).map(next => (
                          <button key={next} type="button" className="dag-chip-btn" onClick={() => setSelectedId(next)}>{next}</button>
                        )) : <span className="dag-muted">交付终态</span>}
                      </div>
                    </div>
                  </section>

                  {selectedItem.kind === 'qa_audit' && lastAttempt && (
                    <section className="dag-drawer-sec">
                      <h4>独立三路验收证据</h4>
                      <div className="dag-evidence-row">
                        {lastAttempt.http && <span className={`dag-pill dag-pill-${lastAttempt.http.failed === 0 ? 'passed' : 'failed'}`}>HTTP {lastAttempt.http.passed}/{lastAttempt.http.passed + lastAttempt.http.failed}</span>}
                        {lastAttempt.browser && <span className={`dag-pill dag-pill-${lastAttempt.browser.failed === 0 ? 'passed' : 'failed'}`}>Edge {lastAttempt.browser.passed}/{lastAttempt.browser.passed + lastAttempt.browser.failed}</span>}
                        {lastAttempt.review && <span className={`dag-pill dag-pill-${lastAttempt.review.verdict === 'pass' ? 'passed' : 'failed'}`}>Review {lastAttempt.review.verdict}</span>}
                      </div>
                      {lastAttempt.review?.summary && <p style={{ marginTop: 8 }}>{lastAttempt.review.summary}</p>}
                    </section>
                  )}

                  {selectedItem.kind === 'checkpoint' && (
                    <section className="dag-drawer-sec">
                      <h4>空目录 ZIP 复验详情</h4>
                      <p>
                        {rv
                          ? rv.status === 'checks_passed'
                            ? `冷启动返回 HTTP ${rv.coldStart?.httpStatus ?? 200}，HTTP ${rv.http?.passed ?? 0} 项与 Edge ${rv.browserSuite?.passed ?? 0} 项全部通过。`
                            : (ad?.error || '干净目录复验未通过。')
                          : '尚未进入封存复验。'}
                      </p>
                      {(rv?.browserSuite?.failures ?? []).length > 0 && (
                        <div className="ef-fail-box">
                          {(rv?.browserSuite?.failures ?? []).map((f, idx) => (
                            <div key={idx}><b>{f.name}</b>：{String(f.message).split('\n')[0]}</div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}

                  {selectedItem.kind === 'task' && selectedItem.cpm && (
                    <section className="dag-drawer-sec">
                      <h4>PERT 估算与 CPM 调度参数</h4>
                      <div className="dag-evidence-row">
                        <span className="dag-pill dag-pill-planned">SP {selectedItem.estimate?.storyPoints ?? '—'}</span>
                        <span className="dag-pill dag-pill-planned">
                          O/M/P {selectedItem.estimate?.optimisticHours}/{selectedItem.estimate?.mostLikelyHours}/{selectedItem.estimate?.pessimisticHours}h
                        </span>
                        <span className="dag-pill dag-pill-running">E {selectedItem.cpm.expectedHours}h (±{selectedItem.cpm.stdDevHours}h)</span>
                        <span className={`dag-pill ${selectedItem.isCritical ? 'dag-pill-failed' : 'dag-pill-passed'}`}>
                          {selectedItem.isCritical ? '关键路径 TF=0' : `TF ${selectedItem.cpm.totalFloat}h · FF ${selectedItem.cpm.freeFloat}h`}
                        </span>
                      </div>
                      <p style={{ marginTop: 6 }}>
                        ES {selectedItem.cpm.es}h · EF {selectedItem.cpm.ef}h · LS {selectedItem.cpm.ls}h · LF {selectedItem.cpm.lf}h
                      </p>
                    </section>
                  )}

                  {(selectedItem.acceptance ?? []).length > 0 && (
                    <section className="dag-drawer-sec">
                      <h4>验收条件</h4>
                      <ul className="dag-bullet-list">
                        {(selectedItem.acceptance ?? []).map((item, idx) => <li key={idx}>{item}</li>)}
                      </ul>
                    </section>
                  )}

                  {(selectedItem.writePaths ?? []).length > 0 && (
                    <section className="dag-drawer-sec">
                      <h4>涉及文件</h4>
                      <div className="dag-chip-row">
                        {(selectedItem.writePaths ?? []).map(file => (
                          <span key={file} className="dag-file-pill"><FileCode2 size={12} /> {file}</span>
                        ))}
                      </div>
                    </section>
                  )}

                  {(selectedItem.requirementIds ?? []).length > 0 && (
                    <section className="dag-drawer-sec">
                      <h4>关联需求条款</h4>
                      <div className="dag-req-list">
                        {(selectedItem.requirementIds ?? []).map(reqId => {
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

                  {selectedItem.kind === 'task' && selectedItem.commitSha && (
                    <section className="dag-drawer-sec">
                      <h4>增量集成 Git 提交证据</h4>
                      <div className="dag-evidence-row">
                        <span className="dag-pill dag-pill-passed">Commit {selectedItem.commitSha.slice(0, 8)}</span>
                        <span className="dag-pill dag-pill-planned">实际落盘 {selectedItem.writtenFiles?.length ?? 0} 文件</span>
                      </div>
                    </section>
                  )}

                  {selectedItem.kind === 'task' && (statusInfo.httpSummary || statusInfo.browserSummary) && (
                    <section className="dag-drawer-sec">
                      <h4>当前运行验证证据</h4>
                      <div className="dag-evidence-row">
                        {statusInfo.httpSummary && <span className="dag-pill dag-pill-passed">{statusInfo.httpSummary}</span>}
                        {statusInfo.browserSummary && <span className="dag-pill dag-pill-passed">{statusInfo.browserSummary}</span>}
                      </div>
                    </section>
                  )}
                </div>
              ) : (
                <div className="dag-drawer-body">
                  <div className="dag-log-filter">
                    <label className="st-inline-check">
                      <input type="checkbox" checked={onlyIssueLogs} onChange={e => setOnlyIssueLogs(e.target.checked)} />
                      <span>仅看异常与警告</span>
                    </label>
                    <span className="dag-muted">{runEvents.length} 条记录</span>
                  </div>
                  {runEvents.length === 0 ? (
                    <p className="dag-muted">暂无匹配的运行事件。</p>
                  ) : (
                    <ol className="dag-mini-timeline">
                      {runEvents.map((ev, idx) => (
                        <li key={`${ev.sequence ?? idx}-${ev.time}`} className={`dag-mini-tl-item st-lvl-${ev.level || 'info'}`}>
                          <div className="dag-mini-tl-meta">
                            {ev.level === 'error' && <AlertCircle size={11} className="text-fail" />}
                            <span>{formatTime(ev.time)}</span>
                            {ev.stageId && <code>{STAGE_LABELS[ev.stageId] || ev.stageId}</code>}
                          </div>
                          <div className="dag-mini-tl-msg">{ev.message}</div>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </aside>
          )}
        </div>
      )}

      {subMode === 'gantt' && schedule && (
        <div className="st-scroll-pane" data-testid="dag-gantt-view">
          <div className="st-card dag-gantt-card">
            <header className="st-card-head">
              <div>
                <h3>项目进度甘特图（PERT 三点估算 + CPM 关键路径）</h3>
                <p className="st-flow-sub">
                  红橙色条代表关键路径（TF = 0），浅色虚影段表示总浮动时间区间（[EF, LF]）。点击任务可跳转网络图查看详情。
                </p>
              </div>
              {scheduleArtifact && run && (
                <a
                  className="st-btn st-btn-sm st-btn-ghost"
                  href={`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/schedule-plan.md?download=1`}
                  download="schedule-plan.md"
                >
                  <Download size={13} /> schedule-plan.md
                </a>
              )}
            </header>
            <div className="dag-gantt-scroll">
              <div className="dag-gantt-grid">
                <div className="dag-gantt-header">
                  <div className="dag-gantt-col-task">任务</div>
                  <div className="dag-gantt-col-num">PERT E</div>
                  <div className="dag-gantt-col-num">TF</div>
                  <div className="dag-gantt-col-track">
                    <span>0h</span>
                    <span>{Number((schedule.totalExpectedHours * 0.25).toFixed(1))}h</span>
                    <span>{Number((schedule.totalExpectedHours * 0.5).toFixed(1))}h</span>
                    <span>{Number((schedule.totalExpectedHours * 0.75).toFixed(1))}h</span>
                    <span>{schedule.totalExpectedHours}h</span>
                  </div>
                </div>
                {schedule.tasks.map(t => {
                  const total = Math.max(0.01, schedule.totalExpectedHours);
                  const leftPct = (t.es / total) * 100;
                  const widthPct = Math.max(2, ((t.ef - t.es) / total) * 100);
                  const floatPct = Math.max(0, ((t.lf - t.ef) / total) * 100);
                  return (
                    <div
                      key={t.id}
                      className={`dag-gantt-row${t.isCritical ? ' is-critical' : ''}`}
                      data-gantt-task={t.id}
                      onClick={() => { setSelectedId(t.id); setSubMode('graph'); }}
                    >
                      <div className="dag-gantt-col-task">
                        <code>{t.id}</code>
                        <span>{t.title}</span>
                        {t.isCritical && <em className="dag-gantt-cp-tag">CP</em>}
                      </div>
                      <div className="dag-gantt-col-num">{t.expectedHours}h</div>
                      <div className="dag-gantt-col-num">{t.totalFloat}h</div>
                      <div className="dag-gantt-col-track">
                        <div className="dag-gantt-track-bg">
                          {floatPct > 0.2 && (
                            <div
                              className="dag-gantt-float"
                              style={{ left: `${leftPct + widthPct}%`, width: `${Math.min(100 - leftPct - widthPct, floatPct)}%` }}
                              title={`总浮动区间：${t.ef}h → ${t.lf}h (TF ${t.totalFloat}h)`}
                            />
                          )}
                          <div
                            className={`dag-gantt-bar${t.isCritical ? ' is-critical' : ''}`}
                            style={{ left: `${leftPct}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                            title={`${t.id} ${t.title}：ES ${t.es}h → EF ${t.ef}h (PERT E=${t.expectedHours}h, σ=${t.stdDevHours}h)`}
                          >
                            <span>{t.es}–{t.ef}h</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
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

      {subMode === 'editor' && (
        <div className="st-scroll-pane">
          <WorkflowEditorPanel projectId={projectId} onLaunchVersion={onLaunchVersion} onToast={onToast} />
        </div>
      )}

      {subMode === 'docs' && (
        <div className="st-scroll-pane">
          <div className="st-doc-grid">
            {[archArtifact, taskDocArtifact, scheduleArtifact].filter((a, idx, arr): a is RunArtifact => Boolean(a) && arr.indexOf(a) === idx).map(art => (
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
