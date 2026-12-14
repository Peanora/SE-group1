import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownUp,
  ArrowLeftRight,
  Clock,
  Download,
  Flame,
  Focus,
  Layers,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { formatDuration, renderMarkdownHtml } from '../api';
import { useArtifactContent } from '../useArtifactContent';
import type { RunArtifact, RunRecord } from '../types';
import type { DagFilterMode, DagPerspective, GraphItem, LayoutMode } from './types';

export function DagGraphControls({
  stageNodeCount,
  taskNodeCount,
  edgeCount,
  isParallelExecution,
  executionModeBadge,
  hasTasks,
  expandTasks,
  onToggleExpandTasks,
  perspective,
  onPerspectiveChange,
  filterMode,
  onFilterModeChange,
  failedCount,
  layoutMode,
  onLayoutModeChange,
  hasCustomPos,
  onResetLayout,
  focusLineage,
  onToggleFocusLineage,
  hasSchedule,
  showScheduleEstimates,
  onToggleScheduleEstimates,
  onOpenWorkflowConfig,
}: {
  stageNodeCount: number;
  taskNodeCount: number;
  edgeCount: number;
  isParallelExecution: boolean;
  executionModeBadge: string;
  hasTasks: boolean;
  expandTasks: boolean;
  onToggleExpandTasks: () => void;
  perspective: DagPerspective;
  onPerspectiveChange: (next: DagPerspective) => void;
  filterMode: DagFilterMode;
  onFilterModeChange: (next: DagFilterMode) => void;
  failedCount: number;
  layoutMode: LayoutMode;
  onLayoutModeChange: (next: LayoutMode) => void;
  hasCustomPos: boolean;
  onResetLayout: () => void;
  focusLineage: boolean;
  onToggleFocusLineage: () => void;
  hasSchedule?: boolean;
  showScheduleEstimates?: boolean;
  onToggleScheduleEstimates?: () => void;
  onOpenWorkflowConfig?: () => void;
}) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!optionsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOptionsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOptionsOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [optionsOpen]);

  const activeSecondaryCount = Number(perspective !== 'execution')
    + Number(filterMode !== 'all')
    + Number(layoutMode === 'horizontal')
    + Number(focusLineage)
    + Number(Boolean(showScheduleEstimates));

  return (
    <div className="dag-toolbar-controls">
      <span className="dag-count-meta" data-testid="dag-count-meta">
        {stageNodeCount} 主阶段{taskNodeCount > 0 ? ` · ${taskNodeCount} 开发任务` : ''} · {edgeCount} 连线
      </span>

      {hasTasks && (
        <button
          type="button"
          className={`st-btn st-btn-sm ${expandTasks ? 'st-btn-active' : 'st-btn-ghost'}`}
          data-testid="toggle-coding-tasks"
          onClick={onToggleExpandTasks}
          title="在全流程 DAG 中展开或收起开发子任务"
        >
          <Layers size={12} /> {expandTasks ? `收起任务 (${taskNodeCount})` : `展开任务 (${taskNodeCount})`}
        </button>
      )}

      {failedCount > 0 && (
        <button
          type="button"
          className={`st-btn st-btn-sm ${filterMode === 'failed' ? 'st-btn-danger' : 'st-btn-danger-ghost'}`}
          data-testid="dag-quick-failed-filter"
          onClick={() => onFilterModeChange(filterMode === 'failed' ? 'all' : 'failed')}
          title="筛选当前阻塞或失败节点"
        >
          <AlertTriangle size={12} /> 阻塞 ({failedCount})
        </button>
      )}

      {hasCustomPos && (
        <button
          type="button"
          className="st-btn st-btn-sm st-btn-ghost"
          onClick={onResetLayout}
          title="恢复自动排版位置与展开状态"
        >
          <RotateCcw size={12} /> 自动整理
        </button>
      )}

      <div className="dag-options-anchor" ref={popoverRef}>
        <button
          ref={triggerRef}
          type="button"
          className={`st-btn st-btn-sm dag-options-trigger ${optionsOpen || activeSecondaryCount > 0 ? 'st-btn-active' : 'st-btn-ghost'}`}
          data-testid="dag-more-options"
          aria-expanded={optionsOpen}
          aria-haspopup="dialog"
          onClick={() => setOptionsOpen(v => !v)}
          title="视角、筛选、编排方向与聚焦选项"
        >
          <SlidersHorizontal size={12} /> 视图选项
          {activeSecondaryCount > 0 && <span className="dag-options-dot">{activeSecondaryCount}</span>}
        </button>

        {optionsOpen && (
          <div className="dag-options-popover" role="dialog" aria-label="编排图视图选项">
            {hasTasks && (
              <div className="dag-opt-group">
                <span className="dag-opt-label">信息视角</span>
                <div className="st-segmented st-segmented-sm" role="group" aria-label="信息视角">
                  <button type="button" aria-selected={perspective === 'execution'} onClick={() => onPerspectiveChange('execution')}>
                    <Activity size={12} /> 实际执行
                  </button>
                  <button type="button" aria-selected={perspective === 'schedule'} onClick={() => onPerspectiveChange('schedule')}>
                    <Flame size={12} /> 关键路径
                  </button>
                </div>
              </div>
            )}

            {hasTasks && (
              <div className="dag-opt-group">
                <span className="dag-opt-label">节点筛选</span>
                <div className="st-segmented st-segmented-sm" role="group" aria-label="节点筛选">
                  <button type="button" aria-selected={filterMode === 'all'} onClick={() => onFilterModeChange('all')}>全部</button>
                  <button type="button" aria-selected={filterMode === 'tasks'} onClick={() => onFilterModeChange('tasks')}>仅开发</button>
                  <button type="button" aria-selected={filterMode === 'critical'} onClick={() => onFilterModeChange('critical')}>CP</button>
                  {failedCount > 0 && (
                    <button type="button" aria-selected={filterMode === 'failed'} onClick={() => onFilterModeChange('failed')}>
                      异常 ({failedCount})
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="dag-opt-group">
              <span className="dag-opt-label">编排方向与聚焦</span>
              <div className="dag-opt-row">
                <div className="st-segmented st-segmented-sm" role="group" aria-label="编排方向">
                  <button type="button" aria-selected={layoutMode !== 'horizontal'} onClick={() => onLayoutModeChange('vertical')} title="纵向阶段泳道">
                    <ArrowDownUp size={12} /> 纵向
                  </button>
                  <button type="button" aria-selected={layoutMode === 'horizontal'} onClick={() => onLayoutModeChange('horizontal')} title="横向全景展开">
                    <ArrowLeftRight size={12} /> 横向
                  </button>
                </div>

                <button
                  type="button"
                  className={`st-btn st-btn-sm ${focusLineage ? 'st-btn-active' : 'st-btn-ghost'}`}
                  onClick={onToggleFocusLineage}
                  title="选中节点时淡化无关节点和连线"
                >
                  <Focus size={13} /> 聚焦链路
                </button>
              </div>
            </div>

            {hasSchedule && onToggleScheduleEstimates && (
              <div className="dag-opt-group">
                <span className="dag-opt-label">排期与估算指标</span>
                <div className="dag-opt-row">
                  <button
                    type="button"
                    className={`st-btn st-btn-sm ${showScheduleEstimates ? 'st-btn-active' : 'st-btn-ghost'}`}
                    data-testid="dag-opt-toggle-estimates"
                    aria-pressed={Boolean(showScheduleEstimates)}
                    onClick={onToggleScheduleEstimates}
                    title="在摘要条展开或收起关键路径 (CP)、PERT 工期与故事点参考估算"
                  >
                    <Flame size={12} /> {showScheduleEstimates ? '隐藏关键路径与估算' : '显示关键路径与估算'}
                  </button>
                </div>
              </div>
            )}

            <div className="dag-opt-divider" />

            <div className="dag-opt-footer">
              <span className={`dag-exec-mode-pill${isParallelExecution ? ' is-parallel' : ''}`}>
                {executionModeBadge}
              </span>
              {onOpenWorkflowConfig && (
                <button
                  type="button"
                  className="st-link-btn"
                  data-testid="dag-goto-workflow-config"
                  onClick={() => { setOptionsOpen(false); onOpenWorkflowConfig(); }}
                >
                  编辑流程草稿 →
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function DagTaskListTable({
  items,
  onSelectTask,
}: {
  items: GraphItem[];
  onSelectTask: (id: string) => void;
}) {
  return (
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
            {items.map(item => (
              <tr key={item.id} onClick={() => onSelectTask(item.id)} className="st-row-click">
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
  );
}

function DagDocCard({ projectId, run, art }: { projectId: string; run: RunRecord | null; art: RunArtifact }) {
  const body = useArtifactContent(projectId, run?.id, art, Boolean(art));
  return (
    <section className="st-doc-card">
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
      {body.loading ? (
        <p className="st-mono-muted">正在按需加载文档正文…</p>
      ) : body.error ? (
        <p className="st-error-inline" role="alert">{body.error}</p>
      ) : (
        <article className="st-md" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(body.content) }} />
      )}
    </section>
  );
}

export function DagDocsGrid({
  projectId,
  run,
  artifacts,
}: {
  projectId: string;
  run: RunRecord | null;
  artifacts: RunArtifact[];
}) {
  return (
    <div className="st-scroll-pane">
      <div className="st-doc-grid">
        {artifacts.map(art => (
          <DagDocCard key={art.name} projectId={projectId} run={run} art={art} />
        ))}
        {artifacts.length === 0 && (
          <div className="st-empty-inline"><Clock size={18} /> 暂无架构与任务文档产物。</div>
        )}
      </div>
    </div>
  );
}
