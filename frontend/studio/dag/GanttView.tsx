import { Download, Flame } from 'lucide-react';
import type { PlanSchedule, RunArtifact, RunRecord } from '../types';

export function CpmSummaryBar({ schedule }: { schedule: PlanSchedule }) {
  return (
    <div className="dag-cpm-summary" data-testid="cpm-summary-bar" aria-label="PERT 与 CPM 进度摘要">
      <div className="dag-cpm-stat">
        <span>总期望工期 (PERT E)</span>
        <strong>{schedule.totalExpectedHours} h</strong>
      </div>
      <div className="dag-cpm-stat is-critical">
        <span><Flame size={12} /> 关键路径 (CP · TF=0)</span>
        <strong>{schedule.criticalPaths[0]?.join(' → ') || '—'}</strong>
      </div>
      <div className="dag-cpm-stat">
        <span>关键路径标准差 (σ)</span>
        <strong>±{schedule.criticalPathStdDev} h</strong>
      </div>
      <div className="dag-cpm-stat">
        <span>总工作量</span>
        <strong>{schedule.totalStoryPoints ? schedule.totalStoryPoints + ' SP' : '未估点'}</strong>
      </div>
    </div>
  );
}

export function GanttView({
  projectId,
  run,
  schedule,
  scheduleArtifact,
  onSelectTask,
}: {
  projectId: string;
  run: RunRecord | null;
  schedule: PlanSchedule;
  scheduleArtifact?: RunArtifact;
  onSelectTask: (taskId: string) => void;
}) {
  return (
    <div className="st-scroll-pane" data-testid="dag-gantt-view">
      <div className="st-card dag-gantt-card">
        <header className="st-card-head">
          <div>
            <h3>项目进度甘特图（PERT 三点估算 + CPM 关键路径）</h3>
            <p className="st-flow-sub">
              红橙色条代表关键路径（TF = 0），浅色虚影段表示总浮动时间区间（[EF, LF]）。点击任务可跳转网络图查看详情。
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
              <div className="dag-gantt-col-num">TF</div>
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
              return (
                <div
                  key={t.id}
                  className={`dag-gantt-row${t.isCritical ? ' is-critical' : ''}`}
                  data-gantt-task={t.id}
                  onClick={() => onSelectTask(t.id)}
                >
                  <div className="dag-gantt-col-task">
                    <code>{t.id}</code>
                    <span>{t.title}</span>
                    {t.isCritical && <em className="dag-gantt-cp-tag">CP</em>}
                  </div>
                  <div className="dag-gantt-col-num">{t.expectedHours}h</div>
                  <div className="dag-gantt-col-num">{t.totalFloat}h</div>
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
                        className={`dag-gantt-bar${t.isCritical ? ' is-critical' : ''}`}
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
