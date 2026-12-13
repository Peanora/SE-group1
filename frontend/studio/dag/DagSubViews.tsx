import {
  Activity,
  ArrowDownUp,
  ArrowLeftRight,
  Clock,
  Download,
  Flame,
  Focus,
  Layers,
  RotateCcw,
} from 'lucide-react';
import { formatDuration, renderMarkdownHtml } from '../api';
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
}) {
  return (
    <div className="dag-topbar-right dag-graph-controls">
      <span className="dag-count-meta" data-testid="dag-count-meta">
        {stageNodeCount} 主阶段{taskNodeCount > 0 ? ` · ${taskNodeCount} 开发任务` : ''} · {edgeCount} 连线
      </span>
      <span className={`dag-exec-mode-pill${isParallelExecution ? ' is-parallel' : ''}`}>
        {executionModeBadge}
      </span>

      <div className="dag-controls-spacer" />

      {hasTasks && (
        <button
          type="button"
          className={`st-btn st-btn-sm ${expandTasks ? 'st-btn-active' : 'st-btn-ghost'}`}
          data-testid="toggle-coding-tasks"
          onClick={onToggleExpandTasks}
          title="在全流程 DAG 中展开或收起开发子任务"
        >
          <Layers size={12} /> {expandTasks ? `展开开发任务 (${taskNodeCount})` : `收起开发任务`}
        </button>
      )}

      {hasTasks && (
        <div className="st-segmented st-segmented-sm" role="group" aria-label="信息视角">
          <button type="button" aria-selected={perspective === 'execution'} onClick={() => onPerspectiveChange('execution')}>
            <Activity size={12} /> 实际执行
          </button>
          <button type="button" aria-selected={perspective === 'schedule'} onClick={() => onPerspectiveChange('schedule')}>
            <Flame size={12} /> 关键路径
          </button>
        </div>
      )}

      {hasTasks && (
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
      )}

      <div className="st-segmented st-segmented-sm" role="group" aria-label="编排方向">
        <button type="button" aria-selected={layoutMode !== 'horizontal'} onClick={() => onLayoutModeChange('vertical')} title="纵向阶段泳道">
          <ArrowDownUp size={12} /> 纵向
        </button>
        <button type="button" aria-selected={layoutMode === 'horizontal'} onClick={() => onLayoutModeChange('horizontal')} title="横向全景展开">
          <ArrowLeftRight size={12} /> 横向
        </button>
      </div>

      {hasCustomPos && (
        <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={onResetLayout} title="恢复自动排版位置与展开状态">
          <RotateCcw size={12} /> 自动整理
        </button>
      )}

      <button
        type="button"
        className={`st-btn st-btn-sm ${focusLineage ? 'st-btn-active' : 'st-btn-ghost'}`}
        onClick={onToggleFocusLineage}
        title="选中节点时淡化无关节点和连线"
      >
        <Focus size={13} /> 聚焦链路
      </button>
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
        {artifacts.length === 0 && (
          <div className="st-empty-inline"><Clock size={18} /> 暂无架构与任务文档产物。</div>
        )}
      </div>
    </div>
  );
}
