import {
  Database,
  FlaskConical,
  Layers,
  LayoutGrid,
  Palette,
  Server,
} from 'lucide-react';
import type { PlanSchedule, PlanTask } from '../types';
import {
  BAND_HEAD_H,
  BAND_PAD_BOTTOM,
  BAND_PAD_X,
  FOLD_COLS,
  NODE_HEIGHT,
  NODE_WIDTH,
  type BandSpec,
  type GraphItem,
  type LayoutMode,
  type LayoutResult,
  type ResolvedLayout,
} from './types';

export function pickItemRoleMeta(item: GraphItem): { icon: typeof Layers; tone: string } {
  if (item.kind === 'collapsed_stage') return { icon: Layers, tone: 'indigo' };
  const text = `${item.phase || ''} ${item.title || ''} ${item.owner || ''}`.toLowerCase();
  if (/数据|存储|sqlite|db|schema|model|持久/.test(text)) return { icon: Database, tone: 'amber' };
  if (/接口|api|后端|服务|路由|server|http/.test(text)) return { icon: Server, tone: 'indigo' };
  if (/测试|验收|集成|联调|test|qa|verify/.test(text)) return { icon: FlaskConical, tone: 'emerald' };
  if (/样式|主题|视觉|动画|css|theme|style/.test(text)) return { icon: Palette, tone: 'violet' };
  if (/前端|页面|视图|看板|交互|ui|组件/.test(text)) return { icon: LayoutGrid, tone: 'sky' };
  return { icon: Layers, tone: 'slate' };
}

export function computeTopologicalRanks<T extends { id: string; dependsOn?: string[] }>(items: T[]) {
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
  const layers = new Map<number, T[]>();
  for (const t of items) {
    const r = rank.get(t.id) ?? 0;
    if (!layers.has(r)) layers.set(r, []);
    layers.get(r)!.push(t);
  }
  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const maxLayerWidth = Math.max(1, ...sortedRanks.map(r => layers.get(r)!.length));
  return { rank, layers, sortedRanks, maxLayerWidth };
}

export function computeTaskLayout(
  taskItems: GraphItem[],
  mode: LayoutMode,
): LayoutResult {
  const { rank, layers, sortedRanks, maxLayerWidth } = computeTopologicalRanks(taskItems);
  let resolvedMode: ResolvedLayout;
  if (mode === 'vertical') resolvedMode = 'tb';
  else if (mode === 'horizontal') resolvedMode = 'lr';
  else resolvedMode = maxLayerWidth > 1 ? 'tb' : (taskItems.length >= 4 ? 'folded' : 'tb');

  const positions = new Map<string, { x: number; y: number }>();
  const gridCoord = new Map<string, { row: number; col: number }>();
  const bandSpecs: BandSpec[] = [];

  if (resolvedMode === 'tb') {
    const colGap = 56;
    const rowGap = 72;
    const widthCols = Math.max(maxLayerWidth, 1);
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
        ? (distinctPhases.length === 1 ? distinctPhases[0] : '同层开发任务')
        : (distinctPhases[0] || (rowIdx === 0 ? '基础底座' : rowIdx === sortedRanks.length - 1 ? '集成收敛' : `阶段 ${rowIdx + 1}`));
      bandSpecs.push({ id: `stage-band-${rowIdx}`, index: rowIdx + 1, title, itemIds: rowItems.map(t => t.id), parallel: rowItems.length > 1 });
    });

  } else if (resolvedMode === 'folded') {
    const ordered: GraphItem[] = [];
    for (const r of sortedRanks) ordered.push(...layers.get(r)!);
    const colGap = 62;
    const rowGap = 72;
    const rowPitch = BAND_HEAD_H + NODE_HEIGHT + BAND_PAD_BOTTOM + rowGap;
    const rowCount = Math.ceil(ordered.length / FOLD_COLS);
    const maxCols = Math.max(Math.min(ordered.length, FOLD_COLS), 1);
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
      const title = phases.length <= 2 ? phases.join(' · ') : `${phases[0]} → ${phases[phases.length - 1]}`;
      bandSpecs.push({ id: `stage-band-${rowIdx}`, index: rowIdx + 1, title: title || `流水阶段 ${rowIdx + 1}`, itemIds: rowItems.map(t => t.id), parallel: false });
    }

  } else {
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
        ? (distinctPhases.length === 1 ? distinctPhases[0] : '同层开发任务')
        : (distinctPhases[0] || `阶段 ${colIdx + 1}`);
      bandSpecs.push({ id: `stage-band-${colIdx}`, index: colIdx + 1, title, itemIds: colItems.map(t => t.id), parallel: colItems.length > 1 });
    });

  }

  const parallelCount = sortedRanks.map(r => layers.get(r)!.length).filter(len => len > 1).reduce((sum, len) => sum + len, 0);
  return { resolvedMode, positions, bandSpecs, ranks: rank, gridCoord, parallelCount, stageCount: bandSpecs.length };
}

export function collectLineage(items: GraphItem[], rootId: string) {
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

export function loadSavedPositions(storageKey: string): Record<string, { x: number; y: number }> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function deriveClientSchedule(tasks: PlanTask[]): PlanSchedule | null {
  if (!tasks.length) return null;
  const round2 = (n: number) => Number(n.toFixed(2));
  const nodes = tasks.map(t => {
    const est = t.estimate ?? { optimisticHours: 2, mostLikelyHours: 3, pessimisticHours: 5, storyPoints: 2 };
    const expectedHours = t.cpm?.expectedHours ?? round2((est.optimisticHours + 4 * est.mostLikelyHours + est.pessimisticHours) / 6);
    const stdDevHours = t.cpm?.stdDevHours ?? round2((est.pessimisticHours - est.optimisticHours) / 6);
    return {
      id: t.id, title: t.workflowModule?.name || t.title, phase: t.phase || t.workflowModule?.group || '工程任务',
      owner: t.owner || '全栈', dependsOn: [...(t.dependsOn ?? [])], estimate: est, expectedHours, stdDevHours,
      variance: Number((stdDevHours * stdDevHours).toFixed(4)), layer: t.cpm?.layer ?? 0,
      es: t.cpm?.es ?? 0, ef: t.cpm?.ef ?? expectedHours, ls: t.cpm?.ls ?? 0, lf: t.cpm?.lf ?? expectedHours,
      totalFloat: t.cpm?.totalFloat ?? 0, freeFloat: t.cpm?.freeFloat ?? 0, isCritical: t.cpm?.isCritical ?? false,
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
      if (p && critSet.has(dep) && Math.abs(n.es - p.ef) < 1e-6) criticalEdges.push(`${dep}->${n.id}`);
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
