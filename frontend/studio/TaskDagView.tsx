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
  buildGateItems,
  computeTwinLayout,
  deriveClientSchedule,
  resolveRunTaskStatus,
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
  onLaunchVersion,
  onToast,
}: {
  projectId: string;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  focusTaskId?: string | null;
  onFocusConsumed?: () => void;
  onStartDelivery: () => void;
  onLaunchVersion?: (version: WorkflowVersionRecord) => Promise<void>;
  onToast?: (msg: string) => void;
}) {
  const [subMode, setSubMode] = useState<'graph' | 'gantt' | 'list' | 'docs' | 'editor'>('graph');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('smart');
  const [showTwinGates, setShowTwinGates] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'detail' | 'logs'>('detail');
  const [onlyIssueLogs, setOnlyIssueLogs] = useState(false);
  const [focusLineage, setFocusLineage] = useState(false);
  const [hasCustomPos, setHasCustomPos] = useState(false);
  const [resetTick, setResetTick] = useState(0);

  const tasks = run?.tasks ?? [];
  const statusInfo = useMemo(() => resolveRunTaskStatus(run, automatic), [run, automatic]);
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
      : statusInfo.kind;
    const liveLabel = liveTask
      ? (liveTask.status === 'passed' ? '已提交通过' : liveTask.status === 'running' ? '编码中' : liveTask.status === 'failed' ? '失败' : '待执行')
      : statusInfo.label;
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
  }), [tasks, statusInfo, schedTaskMap, taskStatusMap]);

  const gateItems = useMemo(() => buildGateItems(tasks, run, automatic), [tasks, run, automatic]);
  const allItems = useMemo(() => (showTwinGates ? [...taskItems, ...gateItems] : taskItems), [taskItems, gateItems, showTwinGates]);
  const selectedItem = useMemo(() => allItems.find(i => i.id === selectedId) ?? null, [allItems, selectedId]);
  const layoutSummary = useMemo(
    () => computeTwinLayout(taskItems, gateItems, layoutMode, showTwinGates),
    [taskItems, gateItems, layoutMode, showTwinGates],
  );

  useEffect(() => {
    if (focusTaskId && allItems.some(i => i.id === focusTaskId)) {
      setSubMode('graph');
      setSelectedId(focusTaskId);
      setInspectorTab('detail');
      onFocusConsumed?.();
    }
  }, [focusTaskId, allItems, onFocusConsumed]);

  useEffect(() => {
    if (selectedId && !selectedId.startsWith('COLLAPSED-') && !allItems.some(t => t.id === selectedId)) {
      setSelectedId(null);
    }
  }, [allItems, selectedId]);

  const edgeCount = useMemo(() => {
    const valid = new Set(allItems.map(t => t.id));
    return allItems.reduce((sum, t) => sum + t.dependsOn.filter(d => valid.has(d) && d !== t.id).length, 0);
  }, [allItems]);

  const downstreamOf = useCallback(
    (id: string) => allItems.filter(t => t.dependsOn.includes(id)).map(t => t.id),
    [allItems],
  );

  const runEvents = useMemo(() => {
    const list = run?.events ?? [];
    return onlyIssueLogs ? list.filter(e => e.level === 'error' || e.level === 'warn') : list;
  }, [run?.events, onlyIssueLogs]);

  const archArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'architecture.md')
    ?? run?.artifacts?.find(a => a.name === 'task.md');
  const taskDocArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'task.md');
  const scheduleArtifact: RunArtifact | undefined = run?.artifacts?.find(a => a.name === 'schedule-plan.md');

  if (!tasks.length) {
    return (
      <div className="dag-view-root">
        <div className="dag-topbar">
          <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
            <button type="button" role="tab" data-testid="dag-tab-editor" aria-selected={subMode === 'editor'} onClick={() => setSubMode('editor')}>
              <Workflow size={14} /> 流程设计器（可改流程）
            </button>
            <button type="button" role="tab" data-testid="dag-tab-graph" aria-selected={subMode !== 'editor'} onClick={() => setSubMode('graph')}>
              <GitBranch size={14} /> 网络图 DAG
            </button>
          </div>
          <div className="dag-topbar-right">
            <button type="button" className="st-btn st-btn-primary st-btn-sm" onClick={onStartDelivery}>启动自动交付</button>
          </div>
        </div>
        {subMode === 'editor' ? (
          <div className="st-scroll-pane">
            <WorkflowEditorPanel projectId={projectId} onLaunchVersion={onLaunchVersion} onToast={onToast} />
          </div>
        ) : (
          <div className="st-empty">
            <GitBranch size={28} strokeWidth={1.5} />
            <h3>尚未生成任务编排图</h3>
            <p>可先点击上方「流程设计器」自定义节点/人工门禁/存量 Git 仓库模式，或直接启动自动交付由 PM Agent 生成并行 DAG。</p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
              <button type="button" className="st-btn st-btn-ghost" onClick={() => setSubMode('editor')}>打开流程设计器</button>
              <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动自动交付</button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="dag-view-root">
      <div className="dag-topbar">
        <div className="st-segmented" role="tablist" aria-label="任务编排视图模式">
          <button type="button" role="tab" data-testid="dag-tab-graph" aria-selected={subMode === 'graph'} onClick={() => setSubMode('graph')}>
            <GitBranch size={14} /> 网络图 DAG
          </button>
          <button type="button" role="tab" data-testid="dag-tab-gantt" aria-selected={subMode === 'gantt'} onClick={() => setSubMode('gantt')}>
            <BarChart3 size={14} /> 甘特图 Gantt
          </button>
          <button type="button" role="tab" data-testid="dag-tab-editor" aria-selected={subMode === 'editor'} onClick={() => setSubMode('editor')}>
            <Workflow size={14} /> 流程设计器
          </button>
          <button type="button" role="tab" data-testid="dag-tab-list" aria-selected={subMode === 'list'} onClick={() => setSubMode('list')}>
            <List size={14} /> 任务清单
          </button>
          <button type="button" role="tab" data-testid="dag-tab-docs" aria-selected={subMode === 'docs'} onClick={() => setSubMode('docs')}>
            <FileText size={14} /> 架构与进度文档
          </button>
        </div>

        <div className="dag-topbar-right">
          <span className="dag-count-meta">
            {layoutSummary.stageCount} 阶段 · {allItems.length} 节点 · {edgeCount} 连线
            {layoutSummary.parallelCount > 0 ? ` · ${layoutSummary.parallelCount} 项并行` : ''}
          </span>

          {subMode === 'graph' && (
            <>
              <button
                type="button"
                className={`st-btn st-btn-sm ${showTwinGates ? 'st-btn-active' : 'st-btn-ghost'}`}
                onClick={() => setShowTwinGates(v => !v)}
                title="在编排图中串联独立验收门禁、ZIP 复验检查点与交付终态"
              >
                <Workflow size={12} /> 全流程孪生
              </button>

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
            </>
          )}
        </div>
      </div>

      {schedule && <CpmSummaryBar schedule={schedule} />}

      {subMode === 'graph' && (
        <div className="dag-stage-wrap">
          <ReactFlowProvider>
            <DagCanvas
              taskItems={taskItems}
              gateItems={gateItems}
              criticalEdgeSet={criticalEdgeSet}
              run={run}
              automatic={automatic}
              layoutMode={layoutMode}
              showTwinGates={showTwinGates}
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
              statusInfo={statusInfo}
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

      {subMode === 'list' && (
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
                {tasks.map(t => (
                  <tr key={t.id} onClick={() => { setSelectedId(t.id); setSubMode('graph'); }} className="st-row-click">
                    <td><code>{t.id}</code></td>
                    <td className="st-cell-strong">{t.workflowModule?.name || t.title}</td>
                    <td>{t.phase || t.workflowModule?.group || '—'}</td>
                    <td>{t.owner || '全栈'}</td>
                    <td>{(t.dependsOn ?? []).length ? (t.dependsOn ?? []).join(', ') : '—'}</td>
                    <td>{(t.requirementIds ?? []).join(', ') || '—'}</td>
                    <td><span className={`dag-pill dag-pill-${statusInfo.kind}`}>{statusInfo.label}</span></td>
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
