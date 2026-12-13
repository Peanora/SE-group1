import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type OnNodeDrag,
  type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Columns2, Crosshair, Maximize2, Minus, Move, Plus } from 'lucide-react';
import type { RunRecord } from '../types';
import {
  type AnyDagNode,
  type DagFilterMode,
  type DagNodeData,
  type DagPerspective,
  type DagReturnEdgeSpec,
  type GraphItem,
  type LayoutResult,
} from './types';
import { collectLineage, loadSavedPositions } from './layout';
import { edgeTypes, nodeTypes } from './DagNodeCards';
import {
  buildDagEdges,
  buildDagNodes,
  buildVisibleGraph,
  computeInitialViewport,
  computeWidthFitViewport,
  findPriorityFocusAnchor,
  type DagViewportTarget,
  type InitialViewportMode,
} from './canvas-helpers';

const COMPACT_ZOOM_THRESHOLD = 70;

function minimapNodeColor(n: { type?: string; data?: unknown }) {
  if (n.type === 'stageBand') return 'transparent';
  const item = (n.data as DagNodeData | undefined)?.item;
  if (item?.status === 'passed') return '#0f766e';
  if (item?.status === 'running') return '#2d46b9';
  if (item?.status === 'waiting') return '#b45309';
  if (item?.status === 'failed') return '#be123c';
  return '#94a3b8';
}

export function DagCanvas({
  items,
  returnEdges,
  criticalEdgeSet,
  run,
  layout,
  codingExpanded,
  maxCols,
  perspective,
  filterMode,
  selectedId,
  focusLineage,
  resetTick,
  onSelect,
  onHasCustomChange,
  onContainerWidthChange,
}: {
  items: GraphItem[];
  returnEdges: DagReturnEdgeSpec[];
  criticalEdgeSet: Set<string>;
  run: RunRecord | null;
  layout: LayoutResult;
  codingExpanded: boolean;
  maxCols: number;
  perspective: DagPerspective;
  filterMode: DagFilterMode;
  selectedId: string | null;
  focusLineage: boolean;
  resetTick: number;
  onSelect: (id: string | null) => void;
  onHasCustomChange: (hasCustom: boolean) => void;
  onContainerWidthChange?: (width: number) => void;
}) {
  const rf = useReactFlow();
  const rfRef = useRef(rf);
  rfRef.current = rf;
  const shellRef = useRef<HTMLDivElement>(null);

  const [zoomPct, setZoomPct] = useState(90);
  const [compactZoom, setCompactZoom] = useState(false);
  const [viewportMode, setViewportMode] = useState<InitialViewportMode>('fit-width');
  const [collapsedBands, setCollapsedBands] = useState<Record<string, boolean>>({});
  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);

  const storageKey = `taskflow:dag-full-v4:${run?.id || 'preview'}:${layout.resolvedMode}:${codingExpanded ? 'exp' : 'col'}:${maxCols}`;
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>(() => loadSavedPositions(storageKey));

  useEffect(() => {
    setCustomPositions(loadSavedPositions(storageKey));
    setCollapsedBands({});
  }, [storageKey]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || !onContainerWidthChange) return;
    const report = () => {
      if (el.clientWidth > 0) onContainerWidthChange(el.clientWidth);
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(report);
    obs.observe(el);
    return () => obs.disconnect();
  }, [onContainerWidthChange]);

  useEffect(() => {
    onHasCustomChange(Object.keys(customPositions).length > 0 || Object.values(collapsedBands).some(Boolean));
  }, [customPositions, collapsedBands, onHasCustomChange]);

  const toggleBandCollapse = useCallback((bandId: string) => {
    setCollapsedBands(prev => ({ ...prev, [bandId]: !prev[bandId] }));
  }, []);
  const expandBand = useCallback((stageId: string) => {
    setCollapsedBands(prev => ({ ...prev, [stageId]: false }));
  }, []);

  const { visibleItems, visiblePositions, visibleCoord, bandViews, remapMap } = useMemo(
    () => buildVisibleGraph(layout, collapsedBands, itemById, customPositions),
    [layout, collapsedBands, itemById, customPositions],
  );
  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const visiblePositionsRef = useRef(visiblePositions);
  visiblePositionsRef.current = visiblePositions;
  const resolvedModeRef = useRef(layout.resolvedMode);
  resolvedModeRef.current = layout.resolvedMode;

  const readCanvasSize = useCallback(() => {
    const el = shellRef.current;
    return {
      width: el?.clientWidth || 1160,
      height: el?.clientHeight || 640,
    };
  }, []);

  const syncZoomState = useCallback((zoom: number) => {
    const pct = Math.round(zoom * 100);
    setZoomPct(pct);
    setCompactZoom(pct < COMPACT_ZOOM_THRESHOLD);
  }, []);

  const applyViewportTarget = useCallback((target: DagViewportTarget | null, duration = 220) => {
    if (!target) return;
    rfRef.current.setViewport({ x: target.x, y: target.y, zoom: target.zoom }, { duration });
    syncZoomState(target.zoom);
    setViewportMode(target.mode);
  }, [syncZoomState]);

  const applyInitialReadableView = useCallback((duration = 200, explicitFocusId?: string | null) => {
    const { width, height } = readCanvasSize();
    const target = computeInitialViewport({
      visibleItems: visibleItemsRef.current,
      visiblePositions: visiblePositionsRef.current,
      viewportWidth: width,
      viewportHeight: height,
      resolvedMode: resolvedModeRef.current,
      focusNodeId: explicitFocusId ?? null,
    });
    applyViewportTarget(target, duration);
  }, [readCanvasSize, applyViewportTarget]);

  useEffect(() => {
    if (resetTick === 0) return;
    setCustomPositions({});
    setCollapsedBands({});
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore */ }
    const t = setTimeout(() => {
      applyInitialReadableView(220);
    }, 50);
    return () => clearTimeout(t);
  }, [resetTick, storageKey, applyInitialReadableView]);

  const lineage = useMemo(() => (selectedId ? collectLineage(visibleItems, selectedId) : null), [visibleItems, selectedId]);
  const matchesFilter = useCallback((item: GraphItem) => {
    if (filterMode === 'all') return true;
    if (filterMode === 'tasks') return item.kind === 'task';
    if (filterMode === 'critical') return Boolean(item.isCritical);
    if (filterMode === 'failed') return item.status === 'failed';
    return true;
  }, [filterMode]);

  const { edges, activeHandlesMap } = useMemo(() => buildDagEdges({
    visibleItems, visibleCoord, visiblePositions, layout, selectedId, focusLineage,
    lineage, criticalEdgeSet, perspective, filterMode, matchesFilter, returnEdges, remapMap,
  }), [
    visibleItems, visibleCoord, visiblePositions, layout, selectedId, focusLineage,
    lineage, criticalEdgeSet, perspective, filterMode, matchesFilter, returnEdges, remapMap,
  ]);

  const nodes = useMemo<AnyDagNode[]>(() => buildDagNodes({
    bandViews, visibleItems, visiblePositions, focusLineage, lineage, selectedId,
    perspective, compact: compactZoom, matchesFilter, activeHandlesMap, onSelect, toggleBandCollapse, expandBand,
  }), [
    bandViews, visibleItems, visiblePositions, focusLineage, lineage, selectedId,
    perspective, compactZoom, matchesFilter, activeHandlesMap, onSelect, toggleBandCollapse, expandBand,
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

  const itemCountKey = visibleItems.length;

  // Initial readable viewport ONLY when run, layout mode, task expansion, responsive columns, or node count changes — NEVER on SSE log ticks!
  useEffect(() => {
    if (itemCountKey === 0) return;
    const timer = setTimeout(() => {
      applyInitialReadableView(180);
    }, 40);
    return () => clearTimeout(timer);
  }, [run?.id, layout.resolvedMode, codingExpanded, maxCols, itemCountKey, applyInitialReadableView]);

  const handleFitAll = useCallback(() => {
    rfRef.current.fitView({ padding: 0.08, minZoom: 0.25, maxZoom: 0.96, duration: 220 });
    setViewportMode('full');
  }, []);

  const handleFitWidth = useCallback(() => {
    const { width, height } = readCanvasSize();
    const target = computeWidthFitViewport({
      visibleItems: visibleItemsRef.current,
      visiblePositions: visiblePositionsRef.current,
      viewportWidth: width,
      viewportHeight: height,
      resolvedMode: resolvedModeRef.current,
    });
    applyViewportTarget(target, 220);
  }, [readCanvasSize, applyViewportTarget]);

  const activeTarget = useMemo(() => findPriorityFocusAnchor(visibleItems), [visibleItems]);

  const handleLocateActive = useCallback(() => {
    if (!activeTarget) return;
    applyInitialReadableView(240, activeTarget.id);
    onSelect(activeTarget.id);
  }, [activeTarget, applyInitialReadableView, onSelect]);

  const handleMoveEnd = useCallback((_e: unknown, vp: { zoom: number }) => {
    syncZoomState(vp.zoom);
  }, [syncZoomState]);

  return (
    <div
      ref={shellRef}
      className={`dag-canvas-shell${compactZoom ? ' is-compact-zoom' : ''}`}
      data-testid="lifecycle-dag-canvas"
      data-viewport-mode={viewportMode}
      data-zoom-pct={zoomPct}
      data-compact-cards={compactZoom ? 'true' : 'false'}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable
        nodesConnectable={false}
        panOnScroll={maxCols <= 2}
        snapToGrid
        snapGrid={[12, 12]}
        minZoom={0.25}
        maxZoom={1.75}
        proOptions={{ hideAttribution: true }}
        onInit={() => { applyInitialReadableView(0); }}
        onNodesChange={handleNodesChange}
        onNodeDragStop={handleNodeDragStop}
        onNodeClick={(_e, node) => { if (node.type === 'dagTask') onSelect(node.id); }}
        onPaneClick={() => onSelect(null)}
        onMoveEnd={handleMoveEnd}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.1} color="#cbd5e1" />
        <MiniMap pannable zoomable className="dag-minimap" nodeStrokeWidth={2} nodeColor={minimapNodeColor} />
      </ReactFlow>

      <div className="dag-zoom-bar" aria-label="画布缩放与视图定位">
        <button type="button" onClick={() => rfRef.current.zoomOut({ duration: 140 })} title="缩小" aria-label="缩小"><Minus size={14} /></button>
        <span data-testid="dag-zoom-pct" title={compactZoom ? '紧凑卡片模式（缩放 < 70%）' : '清晰可读卡片模式'}>{zoomPct}%</span>
        <button type="button" onClick={() => rfRef.current.zoomIn({ duration: 140 })} title="放大" aria-label="放大"><Plus size={14} /></button>
        <div className="dag-zoom-sep" />
        <button
          type="button"
          data-testid="dag-fit-width"
          className={viewportMode === 'fit-width' ? 'is-active' : undefined}
          onClick={handleFitWidth}
          title="适配宽度（左对齐清晰阅读）"
        >
          <Columns2 size={13} /> 适宽
        </button>
        <button
          type="button"
          data-testid="dag-fit-all"
          className={viewportMode === 'full' ? 'is-active' : undefined}
          onClick={handleFitAll}
          title="一键全览整张编排图"
        >
          <Maximize2 size={13} /> 全览
        </button>
        {activeTarget && (
          <>
            <div className="dag-zoom-sep" />
            <button
              type="button"
              data-testid="dag-locate-active"
              className="dag-locate-btn"
              onClick={handleLocateActive}
              title={`聚焦 ${activeTarget.title} 及其直接上下游依赖`}
            >
              <Crosshair size={13} /> 定位{activeTarget.status === 'failed' ? '阻塞' : activeTarget.status === 'waiting' ? '待确认' : '当前'}
            </button>
          </>
        )}
        <div className="dag-zoom-sep dag-drag-sep" />
        <span className="dag-drag-tip"><Move size={11} /> 拖拽卡片可自由排版</span>
      </div>
    </div>
  );
}
