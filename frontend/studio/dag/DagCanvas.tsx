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
import { Crosshair, Maximize2, Minus, Move, Plus } from 'lucide-react';
import type { RunRecord } from '../types';
import {
  NODE_HEIGHT,
  NODE_WIDTH,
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
import { buildDagEdges, buildDagNodes, buildVisibleGraph, computeInitialFocusIds } from './canvas-helpers';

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

  const [zoomPct, setZoomPct] = useState(92);
  const [compactZoom, setCompactZoom] = useState(false);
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
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore */ }
    const t = setTimeout(() => {
      rfRef.current.fitView({ padding: 0.1, minZoom: 0.52, maxZoom: 0.96, duration: 240 });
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

  const { visibleItems, visiblePositions, visibleCoord, bandViews, remapMap } = useMemo(
    () => buildVisibleGraph(layout, collapsedBands, itemById, customPositions),
    [layout, collapsedBands, itemById, customPositions],
  );
  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;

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

  // Initial focus ONLY when run, layout mode, or coding task expansion changes — NEVER on SSE updates!
  useEffect(() => {
    const timer = setTimeout(() => {
      const focusIds = computeInitialFocusIds(visibleItemsRef.current);
      if (focusIds && focusIds.length > 0) {
        rfRef.current.fitView({
          nodes: focusIds.map(id => ({ id })),
          padding: 0.24,
          minZoom: 0.82,
          maxZoom: 0.98,
          duration: 240,
        });
      } else {
        rfRef.current.fitView({ padding: 0.08, minZoom: 0.56, maxZoom: 0.96, duration: 220 });
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [run?.id, layout.resolvedMode, codingExpanded]);

  const handleFit = useCallback(() => {
    rfRef.current.fitView({ padding: 0.08, minZoom: 0.3, maxZoom: 0.96, duration: 220 });
  }, []);

  const activeTarget = useMemo(
    () => visibleItems.find(i => i.status === 'failed')
      ?? visibleItems.find(i => i.status === 'running')
      ?? visibleItems.find(i => i.status === 'waiting')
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

  const handleMoveEnd = useCallback((_e: unknown, vp: { zoom: number }) => {
    const pct = Math.round(vp.zoom * 100);
    setZoomPct(pct);
    setCompactZoom(pct < COMPACT_ZOOM_THRESHOLD);
  }, []);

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
        onMoveEnd={handleMoveEnd}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.1} color="#cbd5e1" />
        <MiniMap pannable zoomable className="dag-minimap" nodeStrokeWidth={2} nodeColor={minimapNodeColor} />
      </ReactFlow>

      <div className="dag-zoom-bar" aria-label="画布缩放控制">
        <button type="button" onClick={() => rfRef.current.zoomOut({ duration: 140 })} title="缩小"><Minus size={14} /></button>
        <span title={compactZoom ? '语义精简模式（缩放 < 70%）' : '详细卡片模式'}>{zoomPct}%</span>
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
