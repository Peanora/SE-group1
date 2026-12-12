import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { Maximize2, Minus, Move, Plus } from 'lucide-react';
import type { AutomaticDeliveryStatus, RunRecord } from '../types';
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
  type DagNode,
  type DagNodeData,
  type GraphItem,
  type LayoutMode,
  type StageBandNode,
  type TaskStatusKind,
} from './types';
import {
  collectLineage,
  computeTwinLayout,
  loadSavedPositions,
  resolveRunTaskStatus,
} from './layout';
import { edgeTypes, nodeTypes } from './DagNodeCards';

export function DagCanvas({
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
    try { window.localStorage.removeItem(storageKey); } catch { /* ignore storage unavailable */ }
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

    const remappedItems = vItems.map(item => ({
      ...item,
      dependsOn: [...new Set(item.dependsOn.map(d => remap.get(d) ?? d))].filter(d => d !== item.id),
    }));

    return { visibleItems: remappedItems, visiblePositions: vPos, visibleCoord: vCoord, bandViews: bViews };
  }, [layout, collapsedBands, itemById, customPositions]);

  const lineage = useMemo(() => (selectedId ? collectLineage(visibleItems, selectedId) : null), [visibleItems, selectedId]);
  const deliveryAttempts = automatic?.attempts ?? run?.automaticDelivery?.attempts ?? [];
  const reworkRounds = Math.max(0, deliveryAttempts.filter(a => a.status !== 'coding_partial_recovery').length - 1);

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
          style: { stroke, strokeWidth: isCriticalEdge ? 2.6 : related ? 2.4 : 1.75, opacity: dimmed ? 0.14 : 0.94 },
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
        });
      }
    }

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
