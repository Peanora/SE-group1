import { MarkerType } from '@xyflow/react';
import {
  BAND_HEAD_H,
  BAND_PAD_BOTTOM,
  BAND_PAD_X,
  NODE_HEIGHT,
  NODE_WIDTH,
  type BandSpec,
  type DagEdge,
  type DagEdgeData,
  type DagFilterMode,
  type DagNode,
  type DagPerspective,
  type DagReturnEdgeSpec,
  type GraphItem,
  type LayoutResult,
  type StageBandNode,
  type TaskStatusKind,
} from './types';

export interface BandViewSpec {
  spec: BandSpec;
  collapsed: boolean;
  memberIds: string[];
  doneCount: number;
  totalCount: number;
}

export interface VisibleGraphState {
  visibleItems: GraphItem[];
  visiblePositions: Map<string, { x: number; y: number }>;
  visibleCoord: Map<string, { row: number; col: number }>;
  bandViews: BandViewSpec[];
  remapMap: Map<string, string>;
}

function summarizeCollapsedStatus(members: GraphItem[], doneCount: number): TaskStatusKind {
  if (members.some(m => m.status === 'failed')) return 'failed';
  if (members.some(m => m.status === 'running')) return 'running';
  if (members.some(m => m.status === 'waiting')) return 'waiting';
  return doneCount === members.length ? 'passed' : 'planned';
}

const COLLAPSED_STATUS_LABEL: Record<TaskStatusKind, string> = {
  passed: '全部通过',
  failed: '存在失败',
  running: '执行中',
  waiting: '待确认',
  skipped: '已跳过',
  planned: '待执行',
};

export function buildVisibleGraph(
  layout: LayoutResult,
  collapsedBands: Record<string, boolean>,
  itemById: Map<string, GraphItem>,
  customPositions: Record<string, { x: number; y: number }>,
): VisibleGraphState {
  const remap = new Map<string, string>();
  const vItems: GraphItem[] = [];
  const vPos = new Map<string, { x: number; y: number }>();
  const vCoord = new Map<string, { row: number; col: number }>();
  const bViews: BandViewSpec[] = [];

  for (const spec of layout.bandSpecs) {
    const isCollapsed = Boolean(collapsedBands[spec.id]);
    const members = spec.itemIds.map(id => itemById.get(id)).filter((x): x is GraphItem => Boolean(x));
    const doneCount = members.filter(m => m.status === 'passed').length;

    if (isCollapsed && members.length > 0) {
      const proxyId = `COLLAPSED-${spec.id}`;
      let sumX = 0;
      let minY = Infinity;
      for (const m of members) {
        remap.set(m.id, proxyId);
        const p = customPositions[m.id] ?? layout.positions.get(m.id) ?? { x: 0, y: 0 };
        sumX += p.x;
        minY = Math.min(minY, p.y);
      }
      const st = summarizeCollapsedStatus(members, doneCount);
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
        statusLabel: COLLAPSED_STATUS_LABEL[st],
        collapsedStageId: spec.id,
        collapsedCount: members.length,
      });
      vPos.set(proxyId, customPositions[proxyId] ?? { x: Math.round(sumX / members.length), y: Number.isFinite(minY) ? minY : BAND_HEAD_H });
      vCoord.set(proxyId, layout.gridCoord.get(members[0].id) ?? { row: 0, col: 0 });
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

  const visibleItems = vItems.map(item => ({
    ...item,
    dependsOn: [...new Set(item.dependsOn.map(d => remap.get(d) ?? d))].filter(d => d !== item.id),
  }));
  return { visibleItems, visiblePositions: vPos, visibleCoord: vCoord, bandViews: bViews, remapMap: remap };
}

function chooseEdgeGeometry(params: {
  srcCoord: { row: number; col: number };
  tgtCoord: { row: number; col: number };
  srcPos: { x: number; y: number };
  tgtPos: { x: number; y: number };
  rankSpan: number;
  resolvedMode: 'tb' | 'lr';
  skipCounter: { count: number };
}): {
  sourceHandle: 's-right' | 's-bottom';
  targetHandle: 't-left' | 't-top';
  routeKind: DagEdgeData['routeKind'];
  arcDir: 1 | -1;
  laneOffset: number;
} {
  const { srcCoord, tgtCoord, srcPos, tgtPos, rankSpan, resolvedMode, skipCounter } = params;
  const takeSkip = (evenDir: 1 | -1): { arcDir: 1 | -1; laneOffset: number } => {
    const idx = skipCounter.count++;
    return { arcDir: idx % 2 === 0 ? evenDir : (evenDir === 1 ? -1 : 1), laneOffset: Math.floor(idx / 2) % 3 };
  };

  if (srcCoord.row === tgtCoord.row && tgtCoord.col > srcCoord.col && tgtPos.x > srcPos.x + 20) {
    if (tgtCoord.col - srcCoord.col > 1) {
      return { sourceHandle: 's-right', targetHandle: 't-left', routeKind: 'skip-h', ...takeSkip(-1) };
    }
    return { sourceHandle: 's-right', targetHandle: 't-left', routeKind: 'smoothstep', arcDir: 1, laneOffset: 0 };
  }
  if (resolvedMode === 'lr' && tgtPos.x > srcPos.x + 20) {
    if (rankSpan > 1 && Math.abs(tgtPos.y - srcPos.y) < NODE_HEIGHT * 0.8) {
      return { sourceHandle: 's-right', targetHandle: 't-left', routeKind: 'skip-h', ...takeSkip(1) };
    }
    return { sourceHandle: 's-right', targetHandle: 't-left', routeKind: 'bezier', arcDir: 1, laneOffset: 0 };
  }
  if (rankSpan > 1 && Math.abs(tgtPos.x - srcPos.x) < NODE_WIDTH * 0.7) {
    return { sourceHandle: 's-bottom', targetHandle: 't-top', routeKind: 'skip-v', ...takeSkip(1) };
  }
  return { sourceHandle: 's-bottom', targetHandle: 't-top', routeKind: 'smoothstep', arcDir: 1, laneOffset: 0 };
}

function resolveEdgeStroke(srcItem: GraphItem, item: GraphItem, highlightCritical: boolean, related: boolean): string {
  if (highlightCritical) return '#ea580c';
  if (related) return '#2d46b9';
  if (srcItem.status === 'failed') return '#be123c';
  if (srcItem.status === 'passed' && item.status === 'running') return '#2d46b9';
  if (srcItem.status === 'passed') return '#0f766e';
  if (srcItem.status === 'skipped' || item.status === 'skipped') return '#cbd5e1';
  return '#94a3b8';
}

export function buildDagEdges(params: {
  visibleItems: GraphItem[];
  visibleCoord: Map<string, { row: number; col: number }>;
  visiblePositions: Map<string, { x: number; y: number }>;
  layout: LayoutResult;
  selectedId: string | null;
  focusLineage: boolean;
  lineage: { upstream: Set<string>; downstream: Set<string> } | null;
  criticalEdgeSet: Set<string>;
  perspective: DagPerspective;
  filterMode: DagFilterMode;
  matchesFilter: (item: GraphItem) => boolean;
  returnEdges: DagReturnEdgeSpec[];
  remapMap: Map<string, string>;
}) {
  const {
    visibleItems, visibleCoord, visiblePositions, layout, selectedId, focusLineage,
    lineage, criticalEdgeSet, perspective, filterMode, matchesFilter, returnEdges, remapMap,
  } = params;
  const byId = new Map(visibleItems.map(t => [t.id, t]));
  const list: DagEdge[] = [];
  const handlesMap = new Map<string, { top: boolean; bottom: boolean; left: boolean; right: boolean }>();
  for (const t of visibleItems) handlesMap.set(t.id, { top: false, bottom: false, left: false, right: false });
  const skipCounter = { count: 0 };

  for (const item of visibleItems) {
    for (const dep of item.dependsOn) {
      const srcItem = byId.get(dep);
      if (!srcItem || dep === item.id) continue;

      const related = Boolean(selectedId && (
        item.id === selectedId || dep === selectedId
        || (lineage && ((lineage.upstream.has(dep) && lineage.upstream.has(item.id))
          || (lineage.downstream.has(dep) && lineage.downstream.has(item.id))))
      ));
      const dimmed = (filterMode !== 'all' && (!matchesFilter(item) || !matchesFilter(srcItem)))
        || Boolean(focusLineage && selectedId && !related);
      const rankSpan = Math.max(1, (layout.ranks.get(item.id) ?? 0) - (layout.ranks.get(dep) ?? 0));
      const geom = chooseEdgeGeometry({
        srcCoord: visibleCoord.get(dep) ?? { row: 0, col: 0 },
        tgtCoord: visibleCoord.get(item.id) ?? { row: 0, col: 0 },
        srcPos: visiblePositions.get(dep) ?? { x: 0, y: 0 },
        tgtPos: visiblePositions.get(item.id) ?? { x: 0, y: 0 },
        rankSpan,
        resolvedMode: layout.resolvedMode,
        skipCounter,
      });

      const srcH = handlesMap.get(dep);
      const tgtH = handlesMap.get(item.id);
      if (srcH) srcH[geom.sourceHandle === 's-right' ? 'right' : 'bottom'] = true;
      if (tgtH) tgtH[geom.targetHandle === 't-left' ? 'left' : 'top'] = true;

      const isCriticalEdge = criticalEdgeSet.has(`${dep}->${item.id}`);
      const highlightCritical = isCriticalEdge && (perspective === 'schedule' || filterMode === 'critical');
      const stroke = resolveEdgeStroke(srcItem, item, highlightCritical, related);
      const dashed = srcItem.status === 'skipped' || item.status === 'skipped'
        || (srcItem.status === 'planned' && item.status === 'planned');

      list.push({
        id: `${dep}->${item.id}`,
        source: dep,
        target: item.id,
        sourceHandle: geom.sourceHandle,
        targetHandle: geom.targetHandle,
        type: 'dagEdge',
        zIndex: highlightCritical || related ? 3 : 1,
        animated: Boolean(srcItem.status === 'passed' && item.status === 'running'),
        data: { routeKind: geom.routeKind, rankSpan, arcDir: geom.arcDir, laneOffset: geom.laneOffset, isCritical: isCriticalEdge },
        style: { stroke, strokeWidth: highlightCritical ? 2.5 : related ? 2.2 : 1.75, strokeDasharray: dashed ? '5 4' : undefined, opacity: dimmed ? 0.14 : 0.92 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13, color: stroke },
      });
    }
  }

  returnEdges.forEach((ret, idx) => {
    const src = remapMap.get(ret.source) ?? ret.source;
    const tgt = remapMap.get(ret.target) ?? ret.target;
    if (!byId.has(src) || !byId.has(tgt) || src === tgt) return;
    const srcH = handlesMap.get(src);
    const tgtH = handlesMap.get(tgt);
    if (srcH) srcH.right = true;
    if (tgtH) tgtH.right = true;
    list.push({
      id: ret.id,
      source: src,
      target: tgt,
      sourceHandle: 's-right',
      targetHandle: 't-top',
      type: 'dagEdge',
      zIndex: 4,
      data: { routeKind: 'return', laneOffset: idx, labelText: ret.label, labelTone: 'amber', isReturn: true },
      style: { stroke: '#d97706', strokeWidth: 2, strokeDasharray: '6 4', opacity: 0.95 },
      markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13, color: '#d97706' },
    });
  });

  return { edges: list, activeHandlesMap: handlesMap };
}

export function buildDagNodes(params: {
  bandViews: BandViewSpec[];
  visibleItems: GraphItem[];
  visiblePositions: Map<string, { x: number; y: number }>;
  focusLineage: boolean;
  lineage: { upstream: Set<string>; downstream: Set<string> } | null;
  selectedId: string | null;
  perspective: DagPerspective;
  compact: boolean;
  matchesFilter: (item: GraphItem) => boolean;
  activeHandlesMap: Map<string, { top: boolean; bottom: boolean; left: boolean; right: boolean }>;
  onSelect: (id: string | null) => void;
  toggleBandCollapse: (bandId: string) => void;
  expandBand: (stageId: string) => void;
}): (StageBandNode | DagNode)[] {
  const {
    bandViews, visibleItems, visiblePositions, focusLineage, lineage, selectedId,
    perspective, compact, matchesFilter, activeHandlesMap, onSelect, toggleBandCollapse, expandBand,
  } = params;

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
        subtitle: spec.subtitle,
        doneCount,
        totalCount,
        parallel: spec.parallel && !collapsed,
        isCodingZone: spec.isCodingZone,
        collapsed,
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
    const dimmed = !inLineage || !matchesFilter(item);
    return {
      id: item.id,
      type: 'dagTask',
      position: pos,
      draggable: true,
      selectable: true,
      zIndex: item.id === selectedId ? 4 : 2,
      data: {
        item,
        perspective,
        selected: item.id === selectedId,
        dimmed,
        compact,
        activeHandles: activeHandlesMap.get(item.id) ?? { top: false, bottom: false, left: false, right: false },
        onSelect,
        onExpandStage: expandBand,
      },
    };
  });
  return [...bandNodes, ...itemNodes];
}

export function computeInitialFocusIds(items: GraphItem[]): string[] | null {
  const priority = items.find(i => i.status === 'failed')
    ?? items.find(i => i.status === 'running')
    ?? items.find(i => i.status === 'waiting')
    ?? null;
  const anchor = priority ?? (items.length > 14 ? (items.find(i => i.kind === 'task') ?? items[0] ?? null) : null);
  if (!anchor) return null;

  const ids = new Set<string>([anchor.id]);
  for (const dep of anchor.dependsOn) ids.add(dep);
  for (const item of items) {
    if (item.dependsOn.includes(anchor.id)) ids.add(item.id);
  }
  return [...ids];
}
