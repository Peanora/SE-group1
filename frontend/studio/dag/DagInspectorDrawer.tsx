import { Activity, AlertCircle, FileCode2, X } from 'lucide-react';
import { formatTime } from '../api';
import type { AutomaticDeliveryStatus, RunEvent, RunRecord } from '../types';
import { KIND_LABELS, STAGE_LABELS, type GraphItem } from './types';

export function DagInspectorDrawer({
  selectedItem,
  inspectorTab,
  onlyIssueLogs,
  run,
  automatic,
  statusInfo,
  runEvents,
  downstreamOf,
  onSelect,
  onClose,
  onTabChange,
  onToggleOnlyIssueLogs,
}: {
  selectedItem: GraphItem;
  inspectorTab: 'detail' | 'logs';
  onlyIssueLogs: boolean;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  statusInfo: { httpSummary: string; browserSummary: string };
  runEvents: RunEvent[];
  downstreamOf: (id: string) => string[];
  onSelect: (id: string) => void;
  onClose: () => void;
  onTabChange: (tab: 'detail' | 'logs') => void;
  onToggleOnlyIssueLogs: (checked: boolean) => void;
}) {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const lastAttempt = ad?.attempts?.at(-1);
  const rv = ad?.releaseVerification;

  return (
    <aside className="dag-drawer" aria-label="节点检查器">
      <div className="dag-drawer-head">
        <div>
          <div className="dag-drawer-kicker">
            <code>{selectedItem.id}</code>
            <span className={`dag-kind-tag dag-kind-tag-${selectedItem.kind}`}>{KIND_LABELS[selectedItem.kind]}</span>
            <span className={`dag-pill dag-pill-${selectedItem.status}`}>{selectedItem.statusLabel}</span>
          </div>
          <h3>{selectedItem.title}</h3>
        </div>
        <button type="button" className="st-icon-btn" onClick={onClose} aria-label="关闭详情">
          <X size={16} />
        </button>
      </div>

      <div className="dag-drawer-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={inspectorTab === 'detail'} onClick={() => onTabChange('detail')}>
          节点详情
        </button>
        <button type="button" role="tab" aria-selected={inspectorTab === 'logs'} onClick={() => onTabChange('logs')}>
          <Activity size={12} /> 运行日志 ({run?.events?.length ?? 0})
        </button>
      </div>

      {inspectorTab === 'detail' ? (
        <div className="dag-drawer-body">
          {selectedItem.description && (
            <section className="dag-drawer-sec">
              <h4>节点说明</h4>
              <p>{selectedItem.description}</p>
            </section>
          )}

          <section className="dag-drawer-sec dag-drawer-deps">
            <div>
              <h4>前置依赖</h4>
              <div className="dag-chip-row">
                {selectedItem.dependsOn.length ? selectedItem.dependsOn.map(dep => (
                  <button key={dep} type="button" className="dag-chip-btn" onClick={() => onSelect(dep)}>{dep}</button>
                )) : <span className="dag-muted">起始节点</span>}
              </div>
            </div>
            <div>
              <h4>后续流向</h4>
              <div className="dag-chip-row">
                {downstreamOf(selectedItem.id).length ? downstreamOf(selectedItem.id).map(next => (
                  <button key={next} type="button" className="dag-chip-btn" onClick={() => onSelect(next)}>{next}</button>
                )) : <span className="dag-muted">交付终态</span>}
              </div>
            </div>
          </section>

          {selectedItem.kind === 'qa_audit' && lastAttempt && (
            <section className="dag-drawer-sec">
              <h4>独立验收结果</h4>
              <div className="dag-evidence-row">
                {lastAttempt.http && <span className={`dag-pill dag-pill-${lastAttempt.http.failed === 0 && lastAttempt.http.passed > 0 ? 'passed' : 'failed'}`}>HTTP {lastAttempt.http.passed}/{lastAttempt.http.passed + lastAttempt.http.failed}</span>}
                {lastAttempt.browser && <span className={`dag-pill dag-pill-${lastAttempt.browser.failed === 0 && lastAttempt.browser.passed > 0 ? 'passed' : 'failed'}`}>Edge {lastAttempt.browser.passed}/{lastAttempt.browser.passed + lastAttempt.browser.failed}</span>}
                {lastAttempt.review && <span className={`dag-pill dag-pill-${lastAttempt.review.verdict === 'pass' ? 'passed' : 'failed'}`}>Review {lastAttempt.review.verdict}</span>}
              </div>
              {lastAttempt.review?.summary && <p style={{ marginTop: 8 }}>{lastAttempt.review.summary}</p>}
            </section>
          )}

          {selectedItem.kind === 'checkpoint' && (
            <section className="dag-drawer-sec">
              <h4>空目录 ZIP 复验详情</h4>
              <p>
                {rv
                  ? rv.status === 'checks_passed'
                    ? `冷启动返回 HTTP ${rv.coldStart?.httpStatus ?? '未记录'}，HTTP ${rv.http?.passed ?? 0} 项与 Edge ${rv.browserSuite?.passed ?? 0} 项全部通过。`
                    : (ad?.error || '干净目录复验未通过。')
                  : '尚未进入封存复验。'}
              </p>
              {(rv?.browserSuite?.failures ?? []).length > 0 && (
                <div className="ef-fail-box">
                  {(rv?.browserSuite?.failures ?? []).map((f, idx) => (
                    <div key={idx}><b>{f.name}</b>：{String(f.message).split('\n')[0]}</div>
                  ))}
                </div>
              )}
            </section>
          )}

          {selectedItem.kind === 'task' && selectedItem.cpm && (
            <section className="dag-drawer-sec">
              <h4>PERT 估算与 CPM 调度参数</h4>
              <div className="dag-evidence-row">
                <span className="dag-pill dag-pill-planned">SP {selectedItem.estimate?.storyPoints ?? '—'}</span>
                <span className="dag-pill dag-pill-planned">
                  O/M/P {selectedItem.estimate?.optimisticHours}/{selectedItem.estimate?.mostLikelyHours}/{selectedItem.estimate?.pessimisticHours}h
                </span>
                <span className="dag-pill dag-pill-running">E {selectedItem.cpm.expectedHours}h (±{selectedItem.cpm.stdDevHours}h)</span>
                <span className={`dag-pill ${selectedItem.isCritical ? 'dag-pill-failed' : 'dag-pill-passed'}`}>
                  {selectedItem.isCritical ? '关键路径 TF=0' : `TF ${selectedItem.cpm.totalFloat}h · FF ${selectedItem.cpm.freeFloat}h`}
                </span>
              </div>
              <p style={{ marginTop: 6 }}>
                ES {selectedItem.cpm.es}h · EF {selectedItem.cpm.ef}h · LS {selectedItem.cpm.ls}h · LF {selectedItem.cpm.lf}h
              </p>
            </section>
          )}

          {(selectedItem.acceptance ?? []).length > 0 && (
            <section className="dag-drawer-sec">
              <h4>验收条件</h4>
              <ul className="dag-bullet-list">
                {(selectedItem.acceptance ?? []).map((item, idx) => <li key={idx}>{item}</li>)}
              </ul>
            </section>
          )}

          {(selectedItem.writePaths ?? []).length > 0 && (
            <section className="dag-drawer-sec">
              <h4>涉及文件</h4>
              <div className="dag-chip-row">
                {(selectedItem.writePaths ?? []).map(file => (
                  <span key={file} className="dag-file-pill"><FileCode2 size={12} /> {file}</span>
                ))}
              </div>
            </section>
          )}

          {(selectedItem.requirementIds ?? []).length > 0 && (
            <section className="dag-drawer-sec">
              <h4>关联需求条款</h4>
              <div className="dag-req-list">
                {(selectedItem.requirementIds ?? []).map(reqId => {
                  const req = run?.spec?.requirements?.find(r => r.id === reqId);
                  return (
                    <div key={reqId} className="dag-req-card">
                      <code>{reqId}</code>
                      <span>{req ? req.description : '设计规格条款'}</span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {selectedItem.kind === 'task' && selectedItem.commitSha && (
            <section className="dag-drawer-sec">
              <h4>增量集成 Git 提交证据</h4>
              <div className="dag-evidence-row">
                <span className="dag-pill dag-pill-passed">Commit {selectedItem.commitSha.slice(0, 8)}</span>
                <span className="dag-pill dag-pill-planned">实际落盘 {selectedItem.writtenFiles?.length ?? 0} 文件</span>
              </div>
            </section>
          )}

          {selectedItem.kind === 'task' && (statusInfo.httpSummary || statusInfo.browserSummary) && (
            <section className="dag-drawer-sec">
              <h4>当前运行验证证据</h4>
              <div className="dag-evidence-row">
                {statusInfo.httpSummary && <span className="dag-pill dag-pill-passed">{statusInfo.httpSummary}</span>}
                {statusInfo.browserSummary && <span className="dag-pill dag-pill-passed">{statusInfo.browserSummary}</span>}
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className="dag-drawer-body">
          <div className="dag-log-filter">
            <label className="st-inline-check">
              <input type="checkbox" checked={onlyIssueLogs} onChange={e => onToggleOnlyIssueLogs(e.target.checked)} />
              <span>仅看异常与警告</span>
            </label>
            <span className="dag-muted">{runEvents.length} 条记录</span>
          </div>
          {runEvents.length === 0 ? (
            <p className="dag-muted">暂无匹配的运行事件。</p>
          ) : (
            <ol className="dag-mini-timeline">
              {runEvents.map((ev, idx) => (
                <li key={`${ev.sequence ?? idx}-${ev.time}`} className={`dag-mini-tl-item st-lvl-${ev.level || 'info'}`}>
                  <div className="dag-mini-tl-meta">
                    {ev.level === 'error' && <AlertCircle size={11} className="text-fail" />}
                    <span>{formatTime(ev.time)}</span>
                    {ev.stageId && <code>{STAGE_LABELS[ev.stageId] || ev.stageId}</code>}
                  </div>
                  <div className="dag-mini-tl-msg">{ev.message}</div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </aside>
  );
}
