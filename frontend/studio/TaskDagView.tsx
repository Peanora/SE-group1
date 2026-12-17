import { useCallback, useEffect, useMemo, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { StageBoard } from './stages/StageBoard';
import { BarChart3, FileText, GitBranch, List, Play } from 'lucide-react';
import { describeRunWorkflowVersion } from './workflow-editor-helpers';
import type {
  AutomaticDeliveryStatus,
  PlanSchedule,
  RunArtifact,
  RunRecord,
} from './types';
import type { DagFilterMode, DagPerspective, LayoutMode } from './dag/types';
import { buildFullLifecycleGraph, computeLifecycleLayout, deriveClientSchedule } from './dag/layout';
import { computeResponsiveMaxCols } from './dag/canvas-helpers';
import { DagCanvas } from './dag/DagCanvas';
import { DagInspectorDrawer } from './dag/DagInspectorDrawer';
import { CpmSummaryBar, GanttView } from './dag/GanttView';
import { DagDocsGrid, DagGraphControls, DagTaskListTable } from './dag/DagSubViews';
import './dag/dag-studio.css';

function resolveExecutionModeBadge(run: RunRecord | null, isParallel: boolean, isBatched: boolean, taskCount: number) {
  if (!run) return '标准 10 节点流程预览';
  if (isParallel) return '多 Worktree 并行执行';
  if (isBatched) return '整包集成提交';
  return taskCount > 0 ? '单 Dev 逐项增量提交' : '全生命周期工作流';
}

export function TaskDagView({
  projectId,
  run,
  automatic,
  focusTaskId,
  onFocusConsumed,
  onStartDelivery,
  onStageSelect,
  onOpenWorkflowConfig,
}: {
  projectId: string;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  focusTaskId?: string | null;
  onFocusConsumed?: () => void;
  onStartDelivery: () => void;
  onStageSelect: (nodeId: string) => void;
  onOpenWorkflowConfig?: () => void;
}) {
  const [subMode, setSubMode] = useState<'graph' | 'gantt' | 'list' | 'docs'>('graph');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('vertical');
  const [maxCols, setMaxCols] = useState<number>(4);
  const [perspective, setPerspective] = useState<DagPerspective>('execution');
  const [filterMode, setFilterMode] = useState<DagFilterMode>('all');
  const [expandTasks, setExpandTasks] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'detail' | 'logs'>('detail');
  const [onlyIssueLogs, setOnlyIssueLogs] = useState(false);
  const [focusLineage, setFocusLineage] = useState(false);
  const [showScheduleEstimates, setShowScheduleEstimates] = useState(false);
  const [hasCustomPos, setHasCustomPos] = useState(false);
  const [resetTick, setResetTick] = useState(0);

  const handlePerspectiveChange = useCallback((next: DagPerspective) => {
    setPerspective(next);
    if (next === 'schedule') setShowScheduleEstimates(true);
  }, []);

  const handleContainerWidthChange = useCallback((width: number) => {
    const nextCols = computeResponsiveMaxCols(width);
    setMaxCols(prev => (prev === nextCols ? prev : nextCols));
  }, []);

  const tasks = run?.tasks ?? [];
  const schedule = useMemo<PlanSchedule | null>(
    () => run?.schedule ?? automatic?.schedule ?? deriveClientSchedule(tasks),
    [run?.schedule, automatic?.schedule, tasks],
  );
  const criticalEdgeSet = useMemo(() => new Set(schedule?.criticalEdges ?? []), [schedule]);
  const taskStatusMap = useMemo(() => (automatic?.taskStatuses ?? run?.taskStatuses ?? {}), [automatic?.taskStatuses, run?.taskStatuses]);
  const layerCommits = useMemo(() => (automatic?.layerCommits ?? run?.layerCommits ?? []), [automatic?.layerCommits, run?.layerCommits]);
  const runVersion = useMemo(() => describeRunWorkflowVersion(run), [run]);

  const isParallelExecution = Boolean(run?.parallelIntegration?.workers && run.parallelIntegration.workers.length > 1);
  const isBatchedRun = layerCommits.length === 1 && (layerCommits[0]?.taskIds?.length ?? 0) > 1;

  const graph = useMemo(() => buildFullLifecycleGraph({
    run, automatic, tasks, schedule, taskStatuses: taskStatusMap, layerCommits, expandTasks,
  }), [run, automatic, tasks, schedule, taskStatusMap, layerCommits, expandTasks]);

  const layout = useMemo(() => computeLifecycleLayout({
    items: graph.items, taskItems: graph.taskItems, mode: layoutMode, scheduleLayers: schedule?.layers,
    codingExpanded: graph.codingExpanded, isParallelExecution, isBatchedRun, maxCols,
  }), [graph.items, graph.taskItems, graph.codingExpanded, layoutMode, schedule?.layers, isParallelExecution, isBatchedRun, maxCols]);

  const selectedItem = useMemo(() => graph.items.find(i => i.id === selectedId) ?? null, [graph.items, selectedId]);

  useEffect(() => {
    if (focusTaskId && graph.items.some(i => i.id === focusTaskId)) {
      setSubMode('graph');
      setExpandTasks(true);
      setSelectedId(focusTaskId);
      setInspectorTab('detail');
      onFocusConsumed?.();
    }
  }, [focusTaskId, graph.items, onFocusConsumed]);

  useEffect(() => {
    if (selectedId && !selectedId.startsWith('COLLAPSED-') && !graph.items.some(t => t.id === selectedId)) {
      setSelectedId(null);
    }
  }, [graph.items, selectedId]);

  const edgeCount = useMemo(() => {
    const valid = new Set(graph.items.map(t => t.id));
    return graph.items.reduce((sum, t) => sum + t.dependsOn.filter(d => valid.has(d) && d !== t.id).length, 0) + graph.returnEdges.length;
  }, [graph.items, graph.returnEdges.length]);

  const passedTaskCount = useMemo(() => graph.taskItems.filter(t => t.status === 'passed').length, [graph.taskItems]);
  const failedCount = useMemo(() => graph.items.filter(i => i.status === 'failed').length, [graph.items]);
  const stageNodeCount = useMemo(() => graph.items.filter(i => i.kind === 'stage').length, [graph.items]);
  const taskNodeCount = useMemo(() => graph.items.filter(i => i.kind === 'task').length, [graph.items]);
  const codingDurationMs = automatic?.nodeTraces?.coding?.durationMs ?? run?.nodeTraces?.coding?.durationMs ?? null;
  const downstreamOf = useCallback((id: string) => graph.items.filter(t => t.dependsOn.includes(id)).map(t => t.id), [graph.items]);
  const runEvents = useMemo(() => {
    const list = run?.events ?? [];
    return onlyIssueLogs ? list.filter(e => e.level === 'error' || e.level === 'warn') : list;
  }, [run?.events, onlyIssueLogs]);

  const docArtifacts = useMemo(() => {
    const list = [
      run?.artifacts?.find(a => a.name === 'architecture.md') ?? run?.artifacts?.find(a => a.name === 'task.md'),
      run?.artifacts?.find(a => a.name === 'task.md'),
      run?.artifacts?.find(a => a.name === 'schedule-plan.md'),
    ];
    return list.filter((a, idx, arr): a is RunArtifact => Boolean(a) && arr.indexOf(a) === idx);
  }, [run?.artifacts]);
  const scheduleArtifact = run?.artifacts?.find(a => a.name === 'schedule-plan.md');

  return (
    <div className="dag-view-root">
      {run?.coordination && <StageBoard run={run} key={run.id} compact/>}
      <div className="dag-topbar dag-toolbar-unified">
        <div className="dag-toolbar-left">
          <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
            <button type="button" role="tab" data-testid="dag-tab-graph" aria-selected={subMode === 'graph'} onClick={() => setSubMode('graph')}>
              <GitBranch size={14} /> 全流程 DAG
            </button>
            <button type="button" role="tab" data-testid="dag-tab-gantt" aria-selected={subMode === 'gantt'} onClick={() => setSubMode('gantt')}>
              <BarChart3 size={14} /> 甘特图
            </button>
            <button type="button" role="tab" data-testid="dag-tab-list" aria-selected={subMode === 'list'} onClick={() => setSubMode('list')}>
              <List size={14} /> 任务清单
            </button>
            <button type="button" role="tab" data-testid="dag-tab-docs" aria-selected={subMode === 'docs'} onClick={() => setSubMode('docs')}>
              <FileText size={14} /> 项目文档
            </button>
          </div>
          <span
            className={`dag-version-pill${runVersion.kind === 'preview' ? ' is-preview' : ''}`}
            data-testid="dag-version-badge"
            title={runVersion.summary}
          >
            {runVersion.tag}
          </span>
        </div>

        {subMode === 'graph' && (
          <DagGraphControls
            stageNodeCount={stageNodeCount}
            taskNodeCount={taskNodeCount}
            edgeCount={edgeCount}
            isParallelExecution={isParallelExecution}
            executionModeBadge={resolveExecutionModeBadge(run, isParallelExecution, isBatchedRun, tasks.length)}
            hasTasks={tasks.length > 0}
            expandTasks={expandTasks}
            onToggleExpandTasks={() => setExpandTasks(v => !v)}
            perspective={perspective}
            onPerspectiveChange={handlePerspectiveChange}
            filterMode={filterMode}
            onFilterModeChange={setFilterMode}
            failedCount={failedCount}
            layoutMode={layoutMode}
            onLayoutModeChange={setLayoutMode}
            hasCustomPos={hasCustomPos}
            onResetLayout={() => setResetTick(v => v + 1)}
            focusLineage={focusLineage}
            onToggleFocusLineage={() => setFocusLineage(v => !v)}
            hasSchedule={Boolean(schedule)}
            showScheduleEstimates={showScheduleEstimates}
            onToggleScheduleEstimates={() => setShowScheduleEstimates(v => !v)}
            onOpenWorkflowConfig={onOpenWorkflowConfig}
          />
        )}

        {!run && subMode === 'graph' && (
          <button type="button" className="st-btn st-btn-primary st-btn-sm" onClick={onStartDelivery}>
            <Play size={13} /> 启动工作流
          </button>
        )}
      </div>

      {schedule && (subMode === 'graph' || subMode === 'gantt') && (
        <CpmSummaryBar
          schedule={schedule}
          passedCount={passedTaskCount}
          totalCount={graph.taskItems.length}
          commitCount={layerCommits.length}
          actualDurationMs={codingDurationMs}
          showEstimates={showScheduleEstimates}
          onToggleEstimates={() => setShowScheduleEstimates(v => !v)}
        />
      )}

      {subMode === 'graph' && (
        <div className="dag-stage-wrap">
          <ReactFlowProvider>
            <DagCanvas
              items={graph.items}
              returnEdges={graph.returnEdges}
              criticalEdgeSet={criticalEdgeSet}
              run={run}
              layout={layout}
              codingExpanded={graph.codingExpanded}
              maxCols={maxCols}
              perspective={perspective}
              filterMode={filterMode}
              selectedId={selectedId}
              focusLineage={focusLineage}
              resetTick={resetTick}
              onSelect={setSelectedId}
              onHasCustomChange={setHasCustomPos}
              onContainerWidthChange={handleContainerWidthChange}
            />
          </ReactFlowProvider>
          {selectedItem && (
            <DagInspectorDrawer
              selectedItem={selectedItem}
              inspectorTab={inspectorTab}
              onlyIssueLogs={onlyIssueLogs}
              run={run}
              automatic={automatic}
              onStageSelect={onStageSelect}
              runEvents={runEvents}
              downstreamOf={downstreamOf}
              onSelect={setSelectedId}
              onClose={() => setSelectedId(null)}
              onTabChange={setInspectorTab}
              onToggleOnlyIssueLogs={setOnlyIssueLogs}
            />
          )}
        </div>
      )}

      {!tasks.length && ['gantt', 'list'].includes(subMode) && (
        <div className="st-empty">
          <GitBranch size={26} />
          <h3>还没有开发任务</h3>
          <p>运行推进到任务拆解阶段后，会自动生成任务依赖清单与甘特排期图。</p>
          <button type="button" className="tf-link" onClick={() => setSubMode('graph')}>返回全流程 DAG</button>
        </div>
      )}

      {subMode === 'gantt' && schedule && (
        <GanttView
          projectId={projectId}
          run={run}
          schedule={schedule}
          taskStatuses={taskStatusMap}
          scheduleArtifact={scheduleArtifact}
          onSelectTask={id => { setSelectedId(id); setSubMode('graph'); }}
        />
      )}

      {subMode === 'list' && tasks.length > 0 && (
        <DagTaskListTable items={graph.taskItems} onSelectTask={id => { setSelectedId(id); setSubMode('graph'); }} />
      )}

      {subMode === 'docs' && <DagDocsGrid projectId={projectId} run={run} artifacts={docArtifacts} />}
    </div>
  );
}
