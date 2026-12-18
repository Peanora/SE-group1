import { useCallback, useMemo, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import {
  Bot,
  CheckCircle2,
  Circle,
  Clock3,
  Code2,
  FileCode2,
  FlaskConical,
  GitBranch,
  Layers,
  LoaderCircle,
  Rocket,
  RotateCcw,
  ShieldCheck,
  SkipForward,
  Sparkles,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { formatDuration } from '../studio/api';
import type { AutomaticDeliveryStatus, NodeTrace, PlanSchedule, RunRecord } from '../studio/types';
import { DagCanvas } from '../studio/dag/DagCanvas';
import { buildFullLifecycleGraph, computeLifecycleLayout, deriveClientSchedule } from '../studio/dag/layout';
import { computeResponsiveMaxCols } from '../studio/dag/canvas-helpers';
import {
  BAND_HEAD_H,
  BAND_PAD_BOTTOM,
  BAND_PAD_X,
  NODE_HEIGHT,
  NODE_WIDTH,
  type BandSpec,
  type GraphItem,
  type LayoutMode,
  type LayoutResult,
  type TaskStatusKind,
} from '../studio/dag/types';
import { labels } from './bridge';
import type { AgentTurn } from './assistant/session';

function normalizeStatus(status?: string): TaskStatusKind {
  if (!status) return 'planned';
  if (['completed', 'passed', 'succeeded'].includes(status)) return 'passed';
  if (['running', 'active', 'in_progress', 'queued'].includes(status)) return 'running';
  if (['failed', 'error', 'declined', 'stopped', 'interrupted'].includes(status)) return 'failed';
  if (
    status.startsWith('awaiting_') ||
    status === 'question' ||
    status === 'approval' ||
    status === 'waiting' ||
    status === 'paused'
  ) {
    return 'waiting';
  }
  if (status === 'skipped') return 'skipped';
  return 'planned';
}

function buildChatRouteGraph(turn: AgentTurn): { items: GraphItem[]; layout: LayoutResult } | null {
  const routes = turn.routes ?? [];
  const workers = turn.workersLog ?? [];
  const items: GraphItem[] = [];

  if (routes.length > 0) {
    for (const r of routes) {
      const st = normalizeStatus(r.status);
      items.push({
        id: r.id,
        title: r.goal || r.id,
        description: r.detail || r.reason || (r.kind === 'development' ? '工程交付流程' : r.role || '协作者'),
        phase: r.wave ? `波次 W${r.wave}` : r.kind === 'development' ? '工程流' : '并行路由',
        owner: r.role || (r.kind === 'development' ? '工程流' : '主控'),
        dependsOn: r.after ?? [],
        requirementIds: [],
        writePaths: r.files,
        writtenFiles: r.files,
        kind: 'task',
        status: st,
        statusLabel: labels[r.status] ?? r.status,
        metricText: r.model ? r.model.split('/').at(-1) : r.detail,
      });
    }
  } else if (workers.length > 0) {
    items.push({
      id: 'goal',
      title: '任务输入',
      description: turn.goal,
      phase: '任务起点',
      owner: '用户',
      dependsOn: [],
      requirementIds: [],
      kind: 'stage',
      stageId: 'intake',
      status: 'passed',
      statusLabel: '已提交',
    });
    const workerIds: string[] = [];
    for (const w of workers) {
      const wid = `W-${w.id}`;
      workerIds.push(wid);
      const st = normalizeStatus(w.status);
      items.push({
        id: wid,
        title: w.name,
        description: w.goal,
        phase: '并行协作者',
        owner: w.name,
        dependsOn: ['goal'],
        requirementIds: [],
        writePaths: w.files.map((f) => f.path),
        writtenFiles: w.files.map((f) => f.path),
        kind: 'task',
        status: st,
        statusLabel: labels[w.status] ?? w.status,
        metricText: `调用 ${w.used ?? 0}/${w.allowance}`,
      });
    }
    const endSt = normalizeStatus(turn.status);
    items.push({
      id: 'summary',
      title: turn.files.length ? `汇总交付（${turn.files.length} 文件）` : '汇总答复',
      description: turn.answer?.slice(0, 120) || '整合并行结果',
      phase: '交付汇总',
      owner: '主控',
      dependsOn: workerIds,
      requirementIds: [],
      writePaths: turn.files.map((f) => f.path),
      writtenFiles: turn.files.map((f) => f.path),
      kind: 'stage',
      stageId: 'release',
      status: endSt,
      statusLabel: labels[turn.status] ?? turn.status,
    });
  } else {
    return null;
  }

  // Compute topological wave bands for ReactFlow DagCanvas
  const byId = new Map(items.map((it) => [it.id, it]));
  const ranks = new Map<string, number>();
  const visiting = new Set<string>();
  const getRank = (id: string): number => {
    const cached = ranks.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const it = byId.get(id);
    const deps = (it?.dependsOn ?? []).filter((d) => d !== id && byId.has(d));
    const lv = deps.length ? 1 + Math.max(...deps.map(getRank)) : 0;
    visiting.delete(id);
    ranks.set(id, lv);
    return lv;
  };
  const rows = new Map<number, GraphItem[]>();
  for (const it of items) {
    const lv = getRank(it.id);
    rows.set(lv, [...(rows.get(lv) ?? []), it]);
  }

  const sortedLevels = [...rows.keys()].sort((a, b) => a - b);
  const positions = new Map<string, { x: number; y: number }>();
  const gridCoord = new Map<string, { row: number; col: number }>();
  const bandSpecs: BandSpec[] = [];
  const colStep = NODE_WIDTH + 34;
  let cursorY = 24;
  let parallelCount = 0;

  sortedLevels.forEach((lv, idx) => {
    const rowItems = rows.get(lv)!;
    const isPar = rowItems.length > 1;
    if (isPar) parallelCount = Math.max(parallelCount, rowItems.length);
    const rowWidth = (rowItems.length - 1) * colStep + NODE_WIDTH;
    const startX = Math.round(-rowWidth / 2);
    const nodeY = cursorY + BAND_HEAD_H + 12;

    rowItems.forEach((it, col) => {
      positions.set(it.id, { x: startX + col * colStep, y: nodeY });
      gridCoord.set(it.id, { row: idx, col });
    });

    bandSpecs.push({
      id: `wave-${lv + 1}`,
      index: idx + 1,
      title: isPar ? `并行波次 W${lv + 1}` : rowItems[0]?.phase || `阶段 ${idx + 1}`,
      subtitle: isPar ? `${rowItems.length} 项并发执行` : undefined,
      itemIds: rowItems.map((it) => it.id),
      parallel: isPar,
      isCodingZone: isPar,
    });

    cursorY = nodeY + NODE_HEIGHT + BAND_PAD_BOTTOM + 36;
  });

  // Shift all x coordinates so min x >= BAND_PAD_X + 24
  let minX = Infinity;
  for (const p of positions.values()) minX = Math.min(minX, p.x);
  const offsetX = Number.isFinite(minX) ? Math.max(0, BAND_PAD_X + 28 - minX) : 0;
  if (offsetX !== 0) {
    for (const [id, p] of positions.entries()) {
      positions.set(id, { x: p.x + offsetX, y: p.y });
    }
  }

  return {
    items,
    layout: {
      resolvedMode: 'tb',
      positions,
      bandSpecs,
      ranks,
      gridCoord,
      parallelCount,
      stageCount: bandSpecs.length,
    },
  };
}

export function TaskGraph({
  run,
  automatic,
  turns,
  onSelectStage,
  onOpenFile,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  turns: AgentTurn[];
  repository?: boolean;
  short?: boolean;
  onSelectStage?: (stageId: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const latestRouteTurn = useMemo(
    () =>
      [...turns]
        .reverse()
        .find((t) => (t.routes?.length ?? 0) > 0 || (t.workersLog?.length ?? 0) > 0) ?? null,
    [turns],
  );
  const hasChatRoutes = Boolean(latestRouteTurn);
  const [sourceMode, setSourceMode] = useState<'studio' | 'chat'>(() => (!run && hasChatRoutes ? 'chat' : 'studio'));
  const effectiveSource = sourceMode === 'chat' && hasChatRoutes ? 'chat' : 'studio';

  const [layoutMode, setLayoutMode] = useState<LayoutMode>('vertical');
  const [maxCols, setMaxCols] = useState<number>(2);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hasCustomPos, setHasCustomPos] = useState(false);
  const [resetTick, setResetTick] = useState(0);

  const handleContainerWidthChange = useCallback((width: number) => {
    const nextCols = computeResponsiveMaxCols(width);
    setMaxCols((prev) => (prev === nextCols ? prev : nextCols));
  }, []);

  // 1. Exact original Web Studio Full Lifecycle DAG
  const tasks = run?.tasks ?? [];
  const schedule = useMemo<PlanSchedule | null>(
    () => run?.schedule ?? automatic?.schedule ?? deriveClientSchedule(tasks),
    [run?.schedule, automatic?.schedule, tasks],
  );
  const criticalEdgeSet = useMemo(() => new Set(schedule?.criticalEdges ?? []), [schedule]);
  const taskStatusMap = useMemo(
    () => automatic?.taskStatuses ?? run?.taskStatuses ?? {},
    [automatic?.taskStatuses, run?.taskStatuses],
  );
  const layerCommits = useMemo(
    () => automatic?.layerCommits ?? run?.layerCommits ?? [],
    [automatic?.layerCommits, run?.layerCommits],
  );
  const isParallelExecution = Boolean(run?.parallelIntegration?.workers && run.parallelIntegration.workers.length > 1);
  const isBatchedRun = layerCommits.length === 1 && (layerCommits[0]?.taskIds?.length ?? 0) > 1;

  const studioGraph = useMemo(
    () =>
      buildFullLifecycleGraph({
        run,
        automatic,
        tasks,
        schedule,
        taskStatuses: taskStatusMap,
        layerCommits,
        expandTasks: true,
      }),
    [run, automatic, tasks, schedule, taskStatusMap, layerCommits],
  );

  const studioLayout = useMemo(
    () =>
      computeLifecycleLayout({
        items: studioGraph.items,
        taskItems: studioGraph.taskItems,
        mode: layoutMode,
        scheduleLayers: schedule?.layers,
        codingExpanded: studioGraph.codingExpanded,
        isParallelExecution,
        isBatchedRun,
        maxCols,
      }),
    [
      studioGraph.items,
      studioGraph.taskItems,
      studioGraph.codingExpanded,
      layoutMode,
      schedule?.layers,
      isParallelExecution,
      isBatchedRun,
      maxCols,
    ],
  );

  // 2. Chat-turn parallel route / worker DAG (rendered with the exact same Studio DagCanvas!)
  const chatGraph = useMemo(
    () => (latestRouteTurn ? buildChatRouteGraph(latestRouteTurn) : null),
    [latestRouteTurn],
  );

  const activeItems = effectiveSource === 'chat' && chatGraph ? chatGraph.items : studioGraph.items;
  const activeLayout = effectiveSource === 'chat' && chatGraph ? chatGraph.layout : studioLayout;
  const activeReturnEdges = effectiveSource === 'chat' ? [] : studioGraph.returnEdges;
  const selectedItem = useMemo(
    () => activeItems.find((item) => item.id === selectedId) ?? null,
    [activeItems, selectedId],
  );

  return (
    <div className="tgStudioWrap dag-view-root">
      <div className="tgStudioBar">
        <div className="tgStudioBarLeft">
          {hasChatRoutes ? (
            <div className="fwSeg" role="tablist" aria-label="编排图来源">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveSource === 'studio'}
                className={effectiveSource === 'studio' ? 'isActive' : ''}
                onClick={() => {
                  setSourceMode('studio');
                  setSelectedId(null);
                }}
              >
                全流程 DAG
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveSource === 'chat'}
                className={effectiveSource === 'chat' ? 'isActive' : ''}
                onClick={() => {
                  setSourceMode('chat');
                  setSelectedId(null);
                }}
              >
                本轮并行
              </button>
            </div>
          ) : (
            <span className="tgStudioCaption">
              <GitBranch />
              {run ? `${activeItems.length} 节点 · 可滚轮缩放与拖拽` : '全流程 DAG · 可滚轮缩放与拖拽'}
            </span>
          )}
        </div>

        <div className="tgStudioBarRight">
          {effectiveSource === 'studio' && (
            <div className="fwSeg" aria-label="排布方向">
              <button
                type="button"
                className={layoutMode === 'vertical' ? 'isActive' : ''}
                title="纵向排布"
                onClick={() => setLayoutMode('vertical')}
              >
                纵向
              </button>
              <button
                type="button"
                className={layoutMode === 'horizontal' ? 'isActive' : ''}
                title="横向排布"
                onClick={() => setLayoutMode('horizontal')}
              >
                横向
              </button>
            </div>
          )}
          {hasCustomPos && (
            <button
              type="button"
              className="tgResetBtn"
              title="重置拖拽位置"
              onClick={() => setResetTick((v) => v + 1)}
            >
              <RotateCcw />
            </button>
          )}
        </div>
      </div>

      <div className="tgStudioStage">
        <ReactFlowProvider>
          <DagCanvas
            key={effectiveSource}
            items={activeItems}
            returnEdges={activeReturnEdges}
            criticalEdgeSet={effectiveSource === 'chat' ? new Set() : criticalEdgeSet}
            run={effectiveSource === 'chat' ? null : run}
            layout={activeLayout}
            codingExpanded={effectiveSource === 'chat' ? true : studioGraph.codingExpanded}
            maxCols={Math.max(3, maxCols)}
            perspective="execution"
            filterMode="all"
            selectedId={selectedId}
            focusLineage={false}
            resetTick={resetTick}
            onSelect={setSelectedId}
            onHasCustomChange={setHasCustomPos}
            onContainerWidthChange={handleContainerWidthChange}
          />
        </ReactFlowProvider>

        {selectedItem && (
          <div className="tgFloatingInspector">
            <div className="tgInspectorHead">
              <Bot />
              <strong>{selectedItem.title}</strong>
              <span className={`tgStatusPill state-${selectedItem.status === 'planned' ? 'pending' : selectedItem.status}`}>
                {selectedItem.statusLabel}
              </span>
              <button
                type="button"
                className="tgInspectorClose"
                aria-label="关闭节点详情"
                onClick={() => setSelectedId(null)}
              >
                <X />
              </button>
            </div>
            {(selectedItem.metricText || selectedItem.description) && (
              <p className="tgInspectorDetail">{selectedItem.description || selectedItem.metricText}</p>
            )}
            {selectedItem.dependsOn.length > 0 && (
              <small className="tgInspectorDeps">前置依赖：{selectedItem.dependsOn.join('、')}</small>
            )}
            {(selectedItem.writtenFiles?.length || selectedItem.writePaths?.length) ? (
              <div className="tgInspectorFiles">
                {(selectedItem.writtenFiles?.length ? selectedItem.writtenFiles : selectedItem.writePaths ?? []).map(
                  (f) => (
                    <button key={f} type="button" className="tgFileChip" onClick={() => onOpenFile?.(f)}>
                      <FileCode2 />
                      <span>{f}</span>
                    </button>
                  ),
                )}
              </div>
            ) : null}
            {selectedItem.stageId && onSelectStage && (
              <button
                type="button"
                className="minor tgOpenStage"
                onClick={() => onSelectStage(selectedItem.stageId!)}
              >
                查看阶段日志
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- Studio-Grade Stage & Parallel Card Checklist ---------- */
function pickRoleIcon(id: string) {
  const key = id.toLowerCase();
  if (key.includes('code') || key.includes('coding') || key.includes('exec')) return Code2;
  if (key.includes('test') || key.includes('verify') || key.includes('check')) return FlaskConical;
  if (key.includes('review') || key.includes('audit')) return ShieldCheck;
  if (key.includes('release') || key.includes('deliver')) return Rocket;
  if (key.includes('meeting')) return Users;
  if (key.includes('plan') || key.includes('spec')) return GitBranch;
  return Layers;
}

function pickTone(id: string) {
  const k = id.toLowerCase();
  if (k.includes('code') || k.includes('coding') || k.includes('exec')) return 'indigo';
  if (k.includes('test') || k.includes('verify') || k.includes('check')) return 'teal';
  if (k.includes('review')) return 'amber';
  if (k.includes('release')) return 'emerald';
  if (k.includes('meeting') || k.includes('plan') || k.includes('spec')) return 'blue';
  return 'violet';
}

function StatusPillIcon({ state }: { state: TaskStatusKind }) {
  if (state === 'passed') return <CheckCircle2 />;
  if (state === 'failed') return <XCircle />;
  if (state === 'running') return <LoaderCircle className="spin" />;
  if (state === 'waiting') return <Clock3 />;
  if (state === 'skipped') return <SkipForward />;
  return <Circle />;
}

const STAGE_ROLE_HINT: Record<string, { role: string; parallelTag?: string }> = {
  intake: { role: '上下文解析' },
  meeting: { role: '产品 · 架构 · 测试', parallelTag: '三席并行' },
  spec: { role: '规格与接口契约' },
  planning: { role: 'WBS 任务拆解' },
  design_review: { role: '架构审校门禁' },
  coding: { role: '隔离工作树编码', parallelTag: '多任务并行' },
  api_test: { role: '接口与回归测试' },
  e2e_test: { role: '真实浏览器验收' },
  review: { role: '独立代码审查' },
  release: { role: '归档复验交付' },
};

export function StageCards({
  list,
  statusOf,
  traces,
  run,
  automatic,
  turns,
  hasProject,
  onSelectStage,
  onOpenFile,
}: {
  list: readonly (readonly [string, string])[];
  statusOf: (id: string) => string;
  traces?: Record<string, NodeTrace>;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  turns: AgentTurn[];
  hasProject: boolean;
  onSelectStage: (id: string) => void;
  onOpenFile?: (path: string) => void;
}) {
  const latestTurn = [...turns]
    .reverse()
    .find((t) => (t.routes?.length ?? 0) > 0 || (t.workersLog?.length ?? 0) > 0);
  const taskStatuses = run?.taskStatuses ?? automatic?.taskStatuses ?? {};

  if (!run && latestTurn) {
    const routes = latestTurn.routes ?? [];
    const workers = latestTurn.workersLog ?? [];
    return (
      <div className="scList">
        {routes.length > 0 ? (
          <div className="scParallelGrid">
            {routes.map((r, i) => {
              const norm = normalizeStatus(r.status);
              const Icon = pickRoleIcon(r.role || r.id);
              return (
                <div key={r.id} className={`scCard state-${norm === 'planned' ? 'pending' : norm}`}>
                  <div className="scCardHead">
                    <span className={`tgRoleIco tone-${pickTone(r.role || r.id)}`}>
                      <Icon />
                    </span>
                    <div className="scCardMeta">
                      <span className="scCardCode mono">{r.wave ? `WAVE ${r.wave}` : `#${i + 1}`}</span>
                      <strong>{r.goal || r.id}</strong>
                    </div>
                    <span className={`tgCardPill state-${norm === 'planned' ? 'pending' : norm}`}>
                      <StatusPillIcon state={norm} />
                      {labels[r.status] ?? r.status}
                    </span>
                  </div>
                  {r.detail && <p className="scCardSummary">{r.detail}</p>}
                  <div className="scCardFoot">
                    <span>{r.role || (r.kind === 'development' ? '工程流' : '主控')}</span>
                    {r.model && <code className="mono">{r.model.split('/').at(-1)}</code>}
                  </div>
                  {r.files && r.files.length > 0 && (
                    <div className="tgInspectorFiles">
                      {r.files.map((f) => (
                        <button key={f} type="button" className="tgFileChip" onClick={() => onOpenFile?.(f)}>
                          <FileCode2 />
                          <span>{f}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="scParallelGrid">
            {workers.map((w) => {
              const norm = normalizeStatus(w.status);
              return (
                <div key={w.id} className={`scCard state-${norm === 'planned' ? 'pending' : norm}`}>
                  <div className="scCardHead">
                    <span className="tgRoleIco tone-indigo">
                      <Users />
                    </span>
                    <div className="scCardMeta">
                      <span className="scCardCode mono">并行协作者 #{w.id}</span>
                      <strong>{w.name}</strong>
                    </div>
                    <span className={`tgCardPill state-${norm === 'planned' ? 'pending' : norm}`}>
                      <StatusPillIcon state={norm} />
                      {labels[w.status] ?? w.status}
                    </span>
                  </div>
                  <p className="scCardSummary">{w.goal}</p>
                  <div className="scCardFoot">
                    <span>调用 {w.used ?? 0}/{w.allowance}</span>
                    {w.files.length > 0 && <span>{w.files.length} 份产出</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="scList">
      {list.map(([id, title], idx) => {
        const rawState = statusOf(id);
        const norm = normalizeStatus(rawState);
        const cssState = norm === 'planned' ? 'pending' : norm === 'waiting' ? 'awaiting' : norm;
        const trace = traces?.[id];
        const Icon = pickRoleIcon(id);
        const clickable = Boolean(run || (id === 'intake' && hasProject));
        const subTasks = id === 'coding' ? run?.tasks ?? [] : [];
        const hint = STAGE_ROLE_HINT[id];

        return (
          <div key={id} className={`scCard state-${cssState}`}>
            <button
              type="button"
              className="scCardBtn"
              disabled={!clickable}
              onClick={() => onSelectStage(id)}
            >
              <div className="scCardHead">
                <span className={`tgRoleIco tone-${pickTone(id)}`}>
                  <Icon />
                </span>
                <div className="scCardMeta">
                  <span className="scCardCode mono">STAGE {String(idx + 1).padStart(2, '0')}</span>
                  <strong>{title}</strong>
                </div>
                {hint?.parallelTag && (
                  <span className="scParallelPill">
                    <Sparkles />
                    {hint.parallelTag}
                  </span>
                )}
                <span className={`tgCardPill state-${cssState}`}>
                  <StatusPillIcon state={norm} />
                  {labels[rawState] ?? rawState}
                </span>
              </div>
              {trace?.summary && <p className="scCardSummary">{trace.summary}</p>}
              <div className="scCardFoot">
                <span>{trace?.agentRole || hint?.role || '工作流节点'}</span>
                <span className="mono">
                  {trace?.testSuite
                    ? `${trace.testSuite.passed} 通过 / ${trace.testSuite.failed} 失败`
                    : trace?.durationMs
                      ? formatDuration(trace.durationMs)
                      : '—'}
                </span>
              </div>
            </button>

            {subTasks.length > 0 && (
              <div className="scSubBand">
                <div className="scSubBandHead">
                  <Sparkles />
                  <span>并行开发子任务</span>
                  <small className="mono">
                    {subTasks.filter((t) => normalizeStatus(taskStatuses[t.id]?.status) === 'passed').length}/
                    {subTasks.length}
                  </small>
                </div>
                <div className="scSubGrid">
                  {subTasks.map((task) => {
                    const st = taskStatuses[task.id]?.status ?? 'pending';
                    const tn = normalizeStatus(st);
                    const tCss = tn === 'planned' ? 'pending' : tn === 'waiting' ? 'awaiting' : tn;
                    return (
                      <button
                        key={task.id}
                        type="button"
                        className={`scSubCard state-${tCss}`}
                        onClick={() => onSelectStage('coding')}
                      >
                        <div className="scSubTop">
                          <span className="mono">{task.id}</span>
                          <i className={`scDot state-${tCss}`} />
                        </div>
                        <b title={task.title}>{task.title}</b>
                        {task.writePaths?.length ? <small>{task.writePaths.length} 文件</small> : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
