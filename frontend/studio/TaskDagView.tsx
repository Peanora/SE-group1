import { useCallback, useEffect, useMemo, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import {
  ArrowDownUp,
  ArrowLeftRight,
  BarChart3,
  Clock,
  Download,
  FileText,
  Focus,
  GitBranch,
  List,
  RotateCcw,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { renderMarkdownHtml } from './api';
import { WorkflowEditorPanel } from './WorkflowEditorPanel';
import type {
  AutomaticDeliveryStatus,
  PlanSchedule,
  RunArtifact,
  RunRecord,
  TaskCpmMetrics,
  WorkflowVersionRecord,
} from './types';
import type { GraphItem, LayoutMode, TaskStatusKind } from './dag/types';
import {
  computeTaskLayout,
  deriveClientSchedule,
} from './dag/layout';
import { ExecutionMap } from './dag/ExecutionMap';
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
  const [subMode, setSubMode] = useState<'flow' | 'graph' | 'gantt' | 'list' | 'docs' | 'editor'>('flow');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('smart');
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
  const schedTaskMap = useMemo(() => new Map((schedule?.tasks ?? []).map(t => [t.id, t])), [schedule]);
  const criticalEdgeSet = useMemo(() => new Set(schedule?.criticalEdges ?? []), [schedule]);
  const taskStatusMap = useMemo(() => (automatic?.taskStatuses ?? run?.taskStatuses ?? {}), [automatic?.taskStatuses, run?.taskStatuses]);

  const taskItems = useMemo<GraphItem[]>(() => tasks.map(t => {
    const sc = schedTaskMap.get(t.id);
    const liveTask = taskStatusMap[t.id];
    const cpm: TaskCpmMetrics | undefined = t.cpm ?? (sc
      ? {
        expectedHours: sc.expectedHours, stdDevHours: sc.stdDevHours, es: sc.es, ef: sc.ef,
        ls: sc.ls, lf: sc.lf, totalFloat: sc.totalFloat, freeFloat: sc.freeFloat,
        isCritical: sc.isCritical, layer: sc.layer,
      }
      : undefined);
    const liveStatus: TaskStatusKind = liveTask
      ? (liveTask.status === 'passed' ? 'passed' : liveTask.status === 'running' ? 'running' : liveTask.status === 'failed' ? 'failed' : 'planned')
      : 'planned';
    const liveLabel = liveTask
      ? (liveTask.status === 'passed' ? '开发通过' : liveTask.status === 'running' ? '编码中' : liveTask.status === 'failed' ? '失败' : '待执行')
      : '暂无记录';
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
  }), [tasks, schedTaskMap, taskStatusMap]);

  const selectedItem = useMemo(() => taskItems.find(i => i.id === selectedId) ?? null, [taskItems, selectedId]);
  const layout = useMemo(
    () => computeTaskLayout(taskItems, layoutMode),
    [taskItems, layoutMode],
  );

  useEffect(() => {
    if (focusTaskId && taskItems.some(i => i.id === focusTaskId)) {
      setSubMode('graph');
      setSelectedId(focusTaskId);
      setInspectorTab('detail');
      onFocusConsumed?.();
    }
  }, [focusTaskId, taskItems, onFocusConsumed]);

  useEffect(() => {
    if (selectedId && !selectedId.startsWith('COLLAPSED-') && !taskItems.some(t => t.id === selectedId)) {
      setSelectedId(null);
    }
  }, [taskItems, selectedId]);

  const edgeCount = useMemo(() => {
    const valid = new Set(taskItems.map(t => t.id));
    return taskItems.reduce((sum, t) => sum + t.dependsOn.filter(d => valid.has(d) && d !== t.id).length, 0);
  }, [taskItems]);

  const downstreamOf = useCallback(
    (id: string) => taskItems.filter(t => t.dependsOn.includes(id)).map(t => t.id),
    [taskItems],
  );

  const runEvents = useMemo(() => {
    const list = run?.events ?? [];
    return onlyIssueLogs ? list.filter(e => e.level === 'error' || e.level === 'warn') : list;
  }, [run?.events, onlyIssueLogs]);

  const archArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'architecture.md')
    ?? run?.artifacts?.find(a => a.name === 'task.md');
  const taskDocArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'task.md');
  const scheduleArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'schedule-plan.md');

  return (
    <div className="dag-view-root">
      <div className="dag-topbar">
        <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
          <button type="button" role="tab" data-testid="dag-tab-flow" aria-selected={subMode === 'flow'} onClick={() => setSubMode('flow')}>
            <Workflow size={14} /> 全流程执行图
          </button>
          <button type="button" role="tab" data-testid="dag-tab-graph" aria-selected={subMode === 'graph'} onClick={() => setSubMode('graph')}>
            <GitBranch size={14} /> 开发依赖 DAG
          </button>
          <button type="button" role="tab" data-testid="dag-tab-gantt" aria-selected={subMode === 'gantt'} onClick={() => setSubMode('gantt')}>
            <BarChart3 size={14} /> 甘特图
          </button>
          <button type="button" role="tab" data-testid="dag-tab-editor" aria-selected={subMode === 'editor'} onClick={() => setSubMode('editor')}>
            <Workflow size={14} /> 流程设计器
          </button>
          <button type="button" role="tab" data-testid="dag-tab-list" aria-selected={subMode === 'list'} onClick={() => setSubMode('list')}>
            <List size={14} /> 任务清单
          </button>
          <button type="button" role="tab" data-testid="dag-tab-docs" aria-selected={subMode === 'docs'} onClick={() => setSubMode('docs')}>
            <FileText size={14} /> 项目文档
          </button>
        </div>
      </div>
      {subMode === 'graph' && tasks.length > 0 && (
        <div className="dag-topbar-right dag-graph-controls">
          <span className="dag-count-meta">{layout.stageCount} 层 · {taskItems.length} 任务 · {edgeCount} 条依赖</span>
          <span className="dag-plan-note">同层任务可并行，新建项目由单 Dev 逐项执行</span>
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
        </div>
      )}

      {subMode === 'flow' && <ExecutionMap run={run} automatic={automatic} onStageSelect={onStageSelect}
        onSelectTask={id => { setSelectedId(id); setInspectorTab('detail'); setSubMode('graph'); }} onShowPlan={() => setSubMode('graph')} onStart={onStartDelivery} />}
      {!tasks.length && ['graph', 'gantt', 'list'].includes(subMode) && <div className="st-empty">
        <GitBranch size={26} /><h3>还没有开发任务</h3><p>任务拆解完成后会显示依赖与排期。</p>
        <button type="button" className="tf-link" onClick={() => setSubMode('flow')}>查看全流程执行图</button>
      </div>}
      {schedule && (subMode === 'graph' || subMode === 'gantt') && <CpmSummaryBar schedule={schedule} />}

      {subMode === 'graph' && tasks.length > 0 && (
        <div className="dag-stage-wrap">
          <ReactFlowProvider>
            <DagCanvas
              taskItems={taskItems}
              criticalEdgeSet={criticalEdgeSet}
              run={run}
              layout={layout}
              selectedId={selectedId}
              focusLineage={focusLineage}
              resetTick={resetTick}
              onSelect={id => setSelectedId(id)}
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
              onSelect={id => setSelectedId(id)}
              onClose={() => setSelectedId(null)}
              onTabChange={setInspectorTab}
              onToggleOnlyIssueLogs={setOnlyIssueLogs}
            />
          )}
        </div>
      )}

      {subMode === 'gantt' && schedule && (
        <GanttView
          projectId={projectId}
          run={run}
          schedule={schedule}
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
                {tasks.map((t, index) => (
                  <tr key={t.id} onClick={() => { setSelectedId(t.id); setSubMode('graph'); }} className="st-row-click">
                    <td><code>{t.id}</code></td>
                    <td className="st-cell-strong">{t.workflowModule?.name || t.title}</td>
                    <td>{t.phase || t.workflowModule?.group || '—'}</td>
                    <td>{t.owner || '全栈'}</td>
                    <td>{(t.dependsOn ?? []).length ? (t.dependsOn ?? []).join(', ') : '—'}</td>
                    <td>{(t.requirementIds ?? []).join(', ') || '—'}</td>
                    <td><span className={`dag-pill dag-pill-${taskItems[index].status}`}>{taskItems[index].statusLabel}</span></td>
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
