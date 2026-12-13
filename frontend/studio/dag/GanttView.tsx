import { CheckCircle2, Clock, Download, Flame, Loader2, XCircle } from 'lucide-react';
import { formatDuration } from '../api';
import type { PlanSchedule, RunArtifact, RunRecord, TaskExecutionStatus } from '../types';

export function CpmSummaryBar({
  schedule,
  passedCount,
  totalCount,
  commitCount,
  actualDurationMs,
}: {
  schedule: PlanSchedule;
  passedCount?: number;
  totalCount?: number;
  commitCount?: number;
  actualDurationMs?: number | null;
}) {
  const allFallback = schedule.tasks.length > 0 && schedule.tasks.every(t => t.estimate?.hoursSource === 'fallback');
  return (
    <div className="dag-cpm-summary" data-testid="cpm-summary-bar" aria-label="执行进度与 CPM 摘要">
      {totalCount != null && totalCount > 0 && (
        <div className="dag-cpm-stat is-progress">
          <span>实际进度</span>
          <strong>{passedCount ?? 0} / {totalCount} 已通过</strong>
          {commitCount ? <em className="dag-cpm-sub">{commitCount} 次提交</em> : null}
        </div>
      )}
      {actualDurationMs != null && actualDurationMs > 0 && (
        <div className="dag-cpm-stat">
          <span><Clock size={12} /> 编码实测耗时</span>
          <strong>{formatDuration(actualDurationMs)}</strong>
        </div>
      )}
      <div className="dag-cpm-stat is-critical">
        <span><Flame size={12} /> 关键路径 (CP)</span>
        <strong>{schedule.criticalPaths[0]?.join(' → ') || '—'}</strong>
      </div>
      <div className="dag-cpm-stat">
        <span>{allFallback ? '参考工期 (PERT E)' : '期望工期 (PERT E)'}</span>
        <strong>{schedule.totalExpectedHours} h</strong>
        <em className="dag-cpm-sub">±{schedule.criticalPathStdDev}h</em>
      </div>
      {schedule.totalStoryPoints > 0 && (
        <div className="dag-cpm-stat">
          <span>故事点</span>
          <strong>{schedule.totalStoryPoints} SP</strong>
        </div>
      )}
    </div>
  );
}

export function GanttView({
  projectId,
  run,
  schedule,
  taskStatuses,
  scheduleArtifact,
  onSelectTask,
}: {
  projectId: string;
  run: RunRecord | null;
  schedule: PlanSchedule;
  taskStatuses?: Record<string, TaskExecutionStatus>;
  scheduleArtifact?: RunArtifact;
  onSelectTask: (taskId: string) => void;
}) {
  return (
    <div className="st-scroll-pane" data-testid="dag-gantt-view">
      <div className="st-card dag-gantt-card">
        <header className="st-card-head">
          <div>
            <h3>任务进度甘特图（CPM 排期与实际状态对照）</h3>
            <p className="st-flow-sub">
              琥珀橙条表示关键路径（TF = 0），浅色虚线为总浮动窗口（[EF, LF]），左侧状态图标反映实际编码结果。点击行跳转到依赖图。
            </p>
          </div>
          {scheduleArtifact && run && (
            <a
              className="st-btn st-btn-sm st-btn-ghost"
              href={`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/schedule-plan.md?download=1`}
              download="schedule-plan.md"
            >
              <Download size={13} /> schedule-plan.md
            </a>
          )}
        </header>
        <div className="dag-gantt-scroll">
          <div className="dag-gantt-grid">
            <div className="dag-gantt-header">
              <div className="dag-gantt-col-task">任务</div>
              <div className="dag-gantt-col-num">PERT E</div>
              <div className="dag-gantt-col-num">浮动 TF</div>
              <div className="dag-gantt-col-num">实测</div>
              <div className="dag-gantt-col-track">
                <span>0h</span>
                <span>{Number((schedule.totalExpectedHours * 0.25).toFixed(1))}h</span>
                <span>{Number((schedule.totalExpectedHours * 0.5).toFixed(1))}h</span>
                <span>{Number((schedule.totalExpectedHours * 0.75).toFixed(1))}h</span>
                <span>{schedule.totalExpectedHours}h</span>
              </div>
            </div>
            {schedule.tasks.map(t => {
              const total = Math.max(0.01, schedule.totalExpectedHours);
              const leftPct = (t.es / total) * 100;
              const widthPct = Math.max(2, ((t.ef - t.es) / total) * 100);
              const floatPct = Math.max(0, ((t.lf - t.ef) / total) * 100);
              const live = taskStatuses?.[t.id];
              const st = live?.status ?? 'planned';
              return (
                <div
                  key={t.id}
                  className={`dag-gantt-row${t.isCritical ? ' is-critical' : ''} is-st-${st}`}
                  data-gantt-task={t.id}
                  onClick={() => onSelectTask(t.id)}
                >
                  <div className="dag-gantt-col-task">
                    <span className={`dag-gantt-dot is-${st}`} aria-hidden="true">
                      {st === 'passed' && <CheckCircle2 size={13} />}
                      {st === 'running' && <Loader2 size={13} className="st-spin" />}
                      {st === 'failed' && <XCircle size={13} />}
                    </span>
                    <code>{t.id}</code>
                    <span title={t.title}>{t.title}</span>
                    {t.isCritical && <em className="dag-gantt-cp-tag">CP</em>}
                  </div>
                  <div className="dag-gantt-col-num">{t.expectedHours}h</div>
                  <div className="dag-gantt-col-num">{t.totalFloat}h</div>
                  <div className="dag-gantt-col-num dag-gantt-actual">
                    {live?.durationMs != null ? formatDuration(live.durationMs) : (live?.commitSha ? live.commitSha.slice(0, 7) : '—')}
                  </div>
                  <div className="dag-gantt-col-track">
                    <div className="dag-gantt-track-bg">
                      {floatPct > 0.2 && (
                        <div
                          className="dag-gantt-float"
                          style={{ left: `${leftPct + widthPct}%`, width: `${Math.min(100 - leftPct - widthPct, floatPct)}%` }}
                          title={`总浮动区间：${t.ef}h → ${t.lf}h (TF ${t.totalFloat}h)`}
                        />
                      )}
                      <div
                        className={`dag-gantt-bar${t.isCritical ? ' is-critical' : ''}${st === 'passed' ? ' is-passed' : ''}`}
                        style={{ left: `${leftPct}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                        title={`${t.id} ${t.title}：ES ${t.es}h → EF ${t.ef}h (PERT E=${t.expectedHours}h, σ=${t.stdDevHours}h)`}
                      >
                        <span>{t.es}–{t.ef}h</span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
