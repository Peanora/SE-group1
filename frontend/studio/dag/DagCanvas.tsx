import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  MarkerType,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type OnNodeDrag,
  type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Crosshair, Maximize2, Minus, Move, Plus } from 'lucide-react';
import type { RunRecord } from '../types';
import {
  BAND_HEAD_H,
  BAND_PAD_BOTTOM,
  BAND_PAD_X,
  NODE_HEIGHT,
  NODE_WIDTH,
  type AnyDagNode,
  type BandSpec,
  type DagEdge,
  type DagEdgeData,
  type DagFilterMode,
  type DagNode,
  type DagNodeData,
  type DagPerspective,
  type DagReturnEdgeSpec,
  type GraphItem,
  type LayoutResult,
  type StageBandNode,
  type TaskStatusKind,
} from './types';
import { collectLineage, loadSavedPositions } from './layout';
import { edgeTypes, nodeTypes } from './DagNodeCards';

export function DagCanvas({
  items,
  returnEdges,
  criticalEdgeSet,
  run,
  layout,
  codingExpanded,
  perspective,
  filterMode,
  selectedId,
  focusLineage,
  resetTick,
  onSelect,
  onHasCustomChange,
}: {
  items: GraphItem[];
  returnEdges: DagReturnEdgeSpec[];
  criticalEdgeSet: Set<string>;
  run: RunRecord | null;
  layout: LayoutResult;
  codingExpanded: boolean;
  perspective: DagPerspective;
  filterMode: DagFilterMode;
  selectedId: string | null;
  focusLineage: boolean;
  resetTick: number;
  onSelect: (id: string | null) => void;
  onHasCustomChange: (hasCustom: boolean) => void;
}) {
  const rf = useReactFlow();
  const rfRef = useRef(rf);
  rfRef.current = rf;

  const [zoomPct, setZoomPct] = useState(100);
  const [collapsedBands, setCollapsedBands] = useState<Record<string, boolean>>({});
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);

  const storageKey = `taskflow:dag-full-v3:${run?.id || 'preview'}:${layout.resolvedMode}:${codingExpanded ? 'exp' : 'col'}`;
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>(() => loadSavedPositions(storageKey));

  useEffect(() => {
    setCustomPositions(loadSavedPositions(storageKey));
    setCollapsedBands({});
  }, [storageKey]);

  useEffect(() => {
    if (resetTick === 0) return;
    setCustomPositions({});
    setCollapsedBands({});
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore storage unavailable */ }
    const t = setTimeout(() => {
      rfRef.current.fitView({ padding: 0.12, maxZoom: 0.96, duration: 240 });
    }, 50);
    return () => clearTimeout(t);
  }, [resetTick, storageKey]);

  useEffect(() => {
    onHasCustomChange(Object.keys(customPositions).length > 0 || Object.values(collapsedBands).some(Boolean));
  }, [customPositions, collapsedBands, onHasCustomChange]);

  const toggleBandCollapse = useCallback((bandId: string) => {
    setCollapsedBands(prev => ({ ...prev, [bandId]: !prev[bandId] }));
  }, []);

  const expandBand = useCallback((stageId: string) => {
    setCollapsedBands(prev => ({ ...prev, [stageId]: false }));
  }, []);

  const { visibleItems, visiblePositions, visibleCoord, bandViews, remapMap } = useMemo(() => {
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
        const anyWaiting = members.some(m => m.status === 'waiting');
        const st: TaskStatusKind = anyFailed ? 'failed' : anyRunning ? 'running' : anyWaiting ? 'waiting' : (doneCount === members.length ? 'passed' : 'planned');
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
          statusLabel: st === 'passed' ? '全部通过' : st === 'failed' ? '存在失败' : st === 'running' ? '执行中' : st === 'waiting' ? '待确认' : '待执行',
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

    const remappedItems = vItems.map(item => ({
      ...item,
      dependsOn: [...new Set(item.dependsOn.map(d => remap.get(d) ?? d))].filter(d => d !== item.id),
    }));

    return { visibleItems: remappedItems, visiblePositions: vPos, visibleCoord: vCoord, bandViews: bViews, remapMap: remap };
  }, [layout, collapsedBands, itemById, customPositions]);

  // Lineage highlighting ONLY on explicit selection (never on hover -> zero flicker!)
  const lineage = useMemo(() => (selectedId ? collectLineage(visibleItems, selectedId) : null), [visibleItems, selectedId]);

  const matchesFilter = useCallback((item: GraphItem) => {
    if (filterMode === 'all') return true;
    if (filterMode === 'tasks') return item.kind === 'task';
    if (filterMode === 'critical') return Boolean(item.isCritical);
    if (filterMode === 'failed') return item.status === 'failed';
    return true;
  }, [filterMode]);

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

        const related = Boolean(selectedId && (
          item.id === selectedId || dep === selectedId
          || (lineage && ((lineage.upstream.has(dep) && lineage.upstream.has(item.id))
            || (lineage.downstream.has(dep) && lineage.downstream.has(item.id))))
        ));
        const filterDimmed = filterMode !== 'all' && (!matchesFilter(item) || !matchesFilter(srcItem));
        const lineageDimmed = Boolean(focusLineage && selectedId && !related);
        const dimmed = filterDimmed || lineageDimmed;

        const srcCoord = visibleCoord.get(dep) ?? { row: 0, col: 0 };
        const tgtCoord = visibleCoord.get(item.id) ?? { row: 0, col: 0 };
        const srcPos = visiblePositions.get(dep) ?? { x: 0, y: 0 };
        const tgtPos = visiblePositions.get(item.id) ?? { x: 0, y: 0 };
        const rankSpan = Math.max(1, (layout.ranks.get(item.id) ?? 0) - (layout.ranks.get(dep) ?? 0));

        let sourceHandle: 's-right' | 's-bottom' = 's-bottom';
        let targetHandle: 't-left' | 't-top' = 't-top';
        let routeKind: DagEdgeData['routeKind'] = 'bezier';
        let arcDir: 1 | -1 = 1;
        let laneOffset = 0;

        if (srcCoord.row === tgtCoord.row && tgtCoord.col > srcCoord.col && tgtPos.x > srcPos.x + 20) {
          sourceHandle = 's-right';
          targetHandle = 't-left';
          routeKind = tgtCoord.col - srcCoord.col > 1 ? 'skip-h' : 'smoothstep';
          if (routeKind === 'skip-h') {
            arcDir = (skipIndex % 2 === 0) ? -1 : 1;
            laneOffset = Math.floor(skipIndex / 2) % 3;
            skipIndex += 1;
          }
        } else if (layout.resolvedMode === 'lr' && tgtPos.x > srcPos.x + 20) {
          sourceHandle = 's-right';
          targetHandle = 't-left';
          if (rankSpan > 1 && Math.abs(tgtPos.y - srcPos.y) < NODE_HEIGHT * 0.8) {
            routeKind = 'skip-h';
            arcDir = (skipIndex % 2 === 0) ? 1 : -1;
            laneOffset = Math.floor(skipIndex / 2) % 3;
            skipIndex += 1;
          } else {
            routeKind = 'bezier';
          }
        } else {
          sourceHandle = 's-bottom';
          targetHandle = 't-top';
          if (rankSpan > 1 && Math.abs(tgtPos.x - srcPos.x) < NODE_WIDTH * 0.7) {
            routeKind = 'skip-v';
            arcDir = (skipIndex % 2 === 0) ? 1 : -1;
            laneOffset = Math.floor(skipIndex / 2) % 3;
            skipIndex += 1;
          } else {
            routeKind = 'smoothstep';
          }
        }

        const srcH = handlesMap.get(dep);
        const tgtH = handlesMap.get(item.id);
        if (srcH) srcH[sourceHandle === 's-right' ? 'right' : 'bottom'] = true;
        if (tgtH) tgtH[targetHandle === 't-left' ? 'left' : 'top'] = true;

        const isCriticalEdge = criticalEdgeSet.has(`${dep}->${item.id}`);
        const highlightCritical = isCriticalEdge && (perspective === 'schedule' || filterMode === 'critical');

        let stroke = '#94a3b8';
        if (highlightCritical) {
          stroke = '#ea580c';
        } else if (related) {
          stroke = '#4338ca';
        } else if (srcItem.status === 'failed') {
          stroke = '#dc2626';
        } else if (srcItem.status === 'passed' && item.status === 'running') {
          stroke = '#4338ca';
        } else if (srcItem.status === 'passed') {
          stroke = '#0d9488';
        } else if (srcItem.status === 'skipped' || item.status === 'skipped') {
          stroke = '#cbd5e1';
        }

        const dashed = srcItem.status === 'skipped' || item.status === 'skipped' || (srcItem.status === 'planned' && item.status === 'planned');

        list.push({
          id: `${dep}->${item.id}`,
          source: dep,
          target: item.id,
          sourceHandle,
          targetHandle,
          type: 'dagEdge',
          zIndex: highlightCritical || related ? 3 : 1,
          animated: Boolean(srcItem.status === 'passed' && item.status === 'running'),
          data: { routeKind, rankSpan, arcDir, laneOffset, isCritical: isCriticalEdge },
          style: {
            stroke,
            strokeWidth: highlightCritical ? 2.5 : related ? 2.2 : 1.75,
            strokeDasharray: dashed ? '5 4' : undefined,
            opacity: dimmed ? 0.14 : 0.92,
          },
          markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13, color: stroke },
        });
      }
    }

    // Real recorded return edges (rework_code / PRD revision / retry)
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
  }, [
    visibleItems, visibleCoord, visiblePositions, layout, selectedId, focusLineage,
    lineage, criticalEdgeSet, perspective, filterMode, matchesFilter, returnEdges, remapMap,
  ]);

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
          activeHandles: activeHandlesMap.get(item.id) ?? { top: false, bottom: false, left: false, right: false },
          onSelect,
          onExpandStage: expandBand,
        },
      };
    });
    return [...bandNodes, ...itemNodes];
  }, [
    bandViews, visibleItems, visiblePositions, focusLineage, lineage,
    selectedId, perspective, matchesFilter, activeHandlesMap, onSelect, toggleBandCollapse, expandBand,
  ]);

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

  // Fit view ONLY when run, layout mode, or task expansion explicitly changes — NEVER on polling!
  useEffect(() => {
    const timer = setTimeout(() => {
      rfRef.current.fitView({ padding: 0.08, minZoom: 0.56, maxZoom: 0.96, duration: 220 });
    }, 60);
    return () => clearTimeout(timer);
  }, [run?.id, layout.resolvedMode, codingExpanded]);

  const handleFit = useCallback(() => {
    rfRef.current.fitView({ padding: 0.08, minZoom: 0.3, maxZoom: 0.96, duration: 220 });
  }, []);

  const activeTarget = useMemo(
    () => visibleItems.find(i => i.status === 'running')
      ?? visibleItems.find(i => i.status === 'waiting')
      ?? visibleItems.find(i => i.status === 'failed')
      ?? null,
    [visibleItems],
  );

  const handleLocateActive = useCallback(() => {
    if (!activeTarget) return;
    const pos = visiblePositions.get(activeTarget.id);
    if (!pos) return;
    rfRef.current.setCenter(pos.x + NODE_WIDTH / 2, pos.y + NODE_HEIGHT / 2, { zoom: 0.95, duration: 260 });
    onSelect(activeTarget.id);
  }, [activeTarget, visiblePositions, onSelect]);

  return (
    <div className="dag-canvas-shell" data-testid="lifecycle-dag-canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable
        nodesConnectable={false}
        snapToGrid
        snapGrid={[12, 12]}
        fitView
        fitViewOptions={{ padding: 0.08, minZoom: 0.56, maxZoom: 0.96 }}
        minZoom={0.28}
        maxZoom={1.75}
        proOptions={{ hideAttribution: true }}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onNodeClick={(_e, node) => { if (node.type === 'dagTask') onSelect(node.id); }}
        onPaneClick={() => onSelect(null)}
        onMoveEnd={(_e, vp) => setZoomPct(Math.round(vp.zoom * 100))}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.1} color="#cbd5e1" />
        <MiniMap
          pannable
          zoomable
          className="dag-minimap"
          nodeStrokeWidth={2}
          nodeColor={n => {
            if (n.type === 'stageBand') return 'transparent';
            const item = (n.data as DagNodeData | undefined)?.item;
            if (item?.status === 'passed') return '#0f766e';
            if (item?.status === 'running') return '#4338ca';
            if (item?.status === 'waiting') return '#d97706';
            if (item?.status === 'failed') return '#dc2626';
            return '#94a3b8';
          }}
        />
      </ReactFlow>

      <div className="dag-zoom-bar" aria-label="画布缩放控制">
        <button type="button" onClick={() => rfRef.current.zoomOut({ duration: 140 })} title="缩小"><Minus size={14} /></button>
        <span>{zoomPct}%</span>
        <button type="button" onClick={() => rfRef.current.zoomIn({ duration: 140 })} title="放大"><Plus size={14} /></button>
        <div className="dag-zoom-sep" />
        <button type="button" onClick={handleFit} title="居中适配全图"><Maximize2 size={14} /></button>
        {activeTarget && (
          <>
            <div className="dag-zoom-sep" />
            <button type="button" className="dag-locate-btn" onClick={handleLocateActive} title={`定位 ${activeTarget.title}`}>
              <Crosshair size={13} /> 定位{activeTarget.status === 'failed' ? '异常' : activeTarget.status === 'waiting' ? '待确认' : '当前'}
            </button>
          </>
        )}
        <div className="dag-zoom-sep dag-drag-sep" />
        <span className="dag-drag-tip"><Move size={11} /> 拖拽卡片可自由排版</span>
      </div>
    </div>
  );
}
