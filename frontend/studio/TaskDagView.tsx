import { useCallback, useEffect, useMemo, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import {
  Activity,
  ArrowDownUp,
  ArrowLeftRight,
  BarChart3,
  Clock,
  Download,
  FileText,
  Flame,
  Focus,
  GitBranch,
  Layers,
  List,
  Play,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { formatDuration, renderMarkdownHtml } from './api';
import { WorkflowEditorPanel } from './WorkflowEditorPanel';
import type {
  AutomaticDeliveryStatus,
  PlanSchedule,
  RunArtifact,
  RunRecord,
  WorkflowVersionRecord,
} from './types';
import type { DagFilterMode, DagPerspective, LayoutMode } from './dag/types';
import {
  buildFullLifecycleGraph,
  computeLifecycleLayout,
  deriveClientSchedule,
} from './dag/layout';
import { DagCanvas } from './dag/DagCanvas';
import { DagInspectorDrawer } from './dag/DagInspectorDrawer';
import { CpmSummaryBar, GanttView } from './dag/GanttView';

export function TaskDagView({
  projectId,
  run,
  automatic,
  focusTaskId,
  onFocusConsumed,
  onStartDelivery,
  onStageSelect,
  onLaunchVersion,
  onToast,
}: {
  projectId: string;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  focusTaskId?: string | null;
  onFocusConsumed?: () => void;
  onStartDelivery: () => void;
  onStageSelect: (nodeId: string) => void;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const [subMode, setSubMode] = useState<'graph' | 'gantt' | 'list' | 'docs' | 'editor'>('graph');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('vertical');
  const [perspective, setPerspective] = useState<DagPerspective>('execution');
  const [filterMode, setFilterMode] = useState<DagFilterMode>('all');
  const [expandTasks, setExpandTasks] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'detail' | 'logs'>('detail');
  const [onlyIssueLogs, setOnlyIssueLogs] = useState(false);
  const [focusLineage, setFocusLineage] = useState(false);
  const [hasCustomPos, setHasCustomPos] = useState(false);
  const [resetTick, setResetTick] = useState(0);

  const tasks = run?.tasks ?? [];
  const schedule = useMemo<PlanSchedule | null>(
    () => run?.schedule ?? automatic?.schedule ?? deriveClientSchedule(tasks),
    [run?.schedule, automatic?.schedule, tasks],
  );
  const criticalEdgeSet = useMemo(() => new Set(schedule?.criticalEdges ?? []), [schedule]);
  const taskStatusMap = useMemo(() => (automatic?.taskStatuses ?? run?.taskStatuses ?? {}), [automatic?.taskStatuses, run?.taskStatuses]);
  const layerCommits = useMemo(() => (automatic?.layerCommits ?? run?.layerCommits ?? []), [automatic?.layerCommits, run?.layerCommits]);

  const isParallelExecution = Boolean(run?.parallelIntegration?.workers && run.parallelIntegration.workers.length > 1);
  const isBatchedRun = layerCommits.length === 1 && (layerCommits[0]?.taskIds?.length ?? 0) > 1;

  const graph = useMemo(
    () => buildFullLifecycleGraph({
      run,
      automatic,
      tasks,
      schedule,
      taskStatuses: taskStatusMap,
      layerCommits,
      expandTasks,
    }),
    [run, automatic, tasks, schedule, taskStatusMap, layerCommits, expandTasks],
  );

  const layout = useMemo(
    () => computeLifecycleLayout({
      items: graph.items,
      taskItems: graph.taskItems,
      mode: layoutMode,
      scheduleLayers: schedule?.layers,
      codingExpanded: graph.codingExpanded,
      isParallelExecution,
      isBatchedRun,
    }),
    [graph.items, graph.taskItems, graph.codingExpanded, layoutMode, schedule?.layers, isParallelExecution, isBatchedRun],
  );

  const selectedItem = useMemo(
    () => graph.items.find(i => i.id === selectedId) ?? null,
    [graph.items, selectedId],
  );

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
  const codingDurationMs = automatic?.nodeTraces?.coding?.durationMs ?? run?.nodeTraces?.coding?.durationMs ?? null;

  const downstreamOf = useCallback(
    (id: string) => graph.items.filter(t => t.dependsOn.includes(id)).map(t => t.id),
    [graph.items],
  );

  const handleSelectNode = useCallback((id: string | null) => {
    setSelectedId(id);
  }, []);

  const runEvents = useMemo(() => {
    const list = run?.events ?? [];
    return onlyIssueLogs ? list.filter(e => e.level === 'error' || e.level === 'warn') : list;
  }, [run?.events, onlyIssueLogs]);

  const archArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'architecture.md')
    ?? run?.artifacts?.find(a => a.name === 'task.md');
  const taskDocArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'task.md');
  const scheduleArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'schedule-plan.md');

  const executionModeBadge = !run
    ? '标准 10 节点流程预览'
    : isParallelExecution
      ? '多 Worktree 并行执行'
      : isBatchedRun
        ? '整包集成提交'
        : tasks.length > 0
          ? '单 Dev 逐项增量提交'
          : '全生命周期工作流';

  return (
    <div className="dag-view-root">
      <div className="dag-topbar">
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
          <span className="dag-tab-sep" aria-hidden="true" />
          <button type="button" role="tab" data-testid="dag-tab-editor" aria-selected={subMode === 'editor'} onClick={() => setSubMode('editor')}>
            <SlidersHorizontal size={14} /> 流程设计器
          </button>
        </div>

        {!run && subMode === 'graph' && (
          <button type="button" className="st-btn st-btn-primary st-btn-sm" onClick={onStartDelivery}>
            <Play size={13} /> 启动工作流
          </button>
        )}
      </div>

      {subMode === 'graph' && (
        <div className="dag-topbar-right dag-graph-controls">
          <span className="dag-count-meta">
            {layout.stageCount} 阶段 · {graph.items.length} 节点 · {edgeCount} 连线
          </span>
          <span className={`dag-exec-mode-pill${isParallelExecution ? ' is-parallel' : ''}`}>
            {executionModeBadge}
          </span>

          <div className="dag-controls-spacer" />

          {tasks.length > 0 && (
            <button
              type="button"
              className={`st-btn st-btn-sm ${expandTasks ? 'st-btn-active' : 'st-btn-ghost'}`}
              data-testid="toggle-coding-tasks"
              onClick={() => setExpandTasks(v => !v)}
              title="在全流程 DAG 中展开或收起开发子任务"
            >
              <Layers size={12} /> {expandTasks ? `展开开发任务 (${tasks.length})` : `收起开发任务 (${tasks.length})`}
            </button>
          )}

          {tasks.length > 0 && (
            <div className="st-segmented st-segmented-sm" role="group" aria-label="信息视角">
              <button type="button" aria-selected={perspective === 'execution'} onClick={() => setPerspective('execution')}>
                <Activity size={12} /> 实际执行
              </button>
              <button type="button" aria-selected={perspective === 'schedule'} onClick={() => setPerspective('schedule')}>
                <Flame size={12} /> 关键路径
              </button>
            </div>
          )}

          {tasks.length > 0 && (
            <div className="st-segmented st-segmented-sm" role="group" aria-label="节点筛选">
              <button type="button" aria-selected={filterMode === 'all'} onClick={() => setFilterMode('all')}>全部</button>
              <button type="button" aria-selected={filterMode === 'tasks'} onClick={() => setFilterMode('tasks')}>仅开发</button>
              <button type="button" aria-selected={filterMode === 'critical'} onClick={() => setFilterMode('critical')}>CP</button>
              {failedCount > 0 && (
                <button type="button" aria-selected={filterMode === 'failed'} onClick={() => setFilterMode('failed')}>
                  异常 ({failedCount})
                </button>
              )}
            </div>
          )}

          <div className="st-segmented st-segmented-sm" role="group" aria-label="编排方向">
            <button type="button" aria-selected={layoutMode !== 'horizontal'} onClick={() => setLayoutMode('vertical')} title="纵向阶段泳道">
              <ArrowDownUp size={12} /> 纵向
            </button>
            <button type="button" aria-selected={layoutMode === 'horizontal'} onClick={() => setLayoutMode('horizontal')} title="横向全景展开">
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
            title="选中节点时淡化无关节点和连线"
          >
            <Focus size={13} /> 聚焦链路
          </button>
        </div>
      )}

      {schedule && (subMode === 'graph' || subMode === 'gantt') && (
        <CpmSummaryBar
          schedule={schedule}
          passedCount={passedTaskCount}
          totalCount={graph.taskItems.length}
          commitCount={layerCommits.length}
          actualDurationMs={codingDurationMs}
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
              perspective={perspective}
              filterMode={filterMode}
              selectedId={selectedId}
              focusLineage={focusLineage}
              resetTick={resetTick}
              onSelect={handleSelectNode}
              onHasCustomChange={setHasCustomPos}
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
              onSelect={handleSelectNode}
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
        <div className="st-scroll-pane">
          <div className="st-table-card">
            <table className="st-table">
              <thead>
                <tr>
                  <th>提交序</th>
                  <th>编号</th>
                  <th>任务名称</th>
                  <th>阶段</th>
                  <th>前置依赖</th>
                  <th>实测耗时</th>
                  <th>Commit</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {graph.taskItems.map(item => (
                  <tr key={item.id} onClick={() => { setSelectedId(item.id); setSubMode('graph'); }} className="st-row-click">
                    <td>{item.commitSeq != null ? <span className="dag-seq-badge">#{item.commitSeq}</span> : <span className="dag-muted">—</span>}</td>
                    <td><code>{item.id}</code></td>
                    <td className="st-cell-strong">{item.title}</td>
                    <td>{item.phase || '工程任务'}</td>
                    <td>{item.dependsOn.length ? item.dependsOn.join(', ') : '—'}</td>
                    <td>{item.durationMs != null ? formatDuration(item.durationMs) : '—'}</td>
                    <td>{item.commitSha ? <code>{item.commitSha.slice(0, 7)}</code> : '—'}</td>
                    <td><span className={`dag-pill dag-pill-${item.status}`}>{item.statusLabel}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subMode === 'editor' && (
        <div className="wf-editor-host">
          <WorkflowEditorPanel projectId={projectId} onLaunchVersion={onLaunchVersion} onToast={onToast} />
        </div>
      )}

      {subMode === 'docs' && (
        <div className="st-scroll-pane">
          <div className="st-doc-grid">
            {[archArtifact, taskDocArtifact, scheduleArtifact]
              .filter((a, idx, arr): a is RunArtifact => Boolean(a) && arr.indexOf(a) === idx)
              .map(art => (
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
