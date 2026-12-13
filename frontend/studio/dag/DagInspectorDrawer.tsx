import { useEffect, useMemo, useState } from 'react';
import { Activity, AlertCircle, ArrowUpRight, Clock, Cpu, FileCode2, FileText, GitCommitHorizontal, X } from 'lucide-react';
import { linkedChecks } from './flow-model';
import { formatDuration, formatTime } from '../api';
import type { AutomaticDeliveryStatus, RunEvent, RunRecord } from '../types';
import { KIND_LABELS, STAGE_LABELS, type GraphItem } from './types';

export function DagInspectorDrawer({
  selectedItem,
  inspectorTab,
  onlyIssueLogs,
  run,
  automatic,
  onStageSelect,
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
  onStageSelect: (id: string) => void;
  runEvents: RunEvent[];
  downstreamOf: (id: string) => string[];
  onSelect: (id: string) => void;
  onClose: () => void;
  onTabChange: (tab: 'detail' | 'logs') => void;
  onToggleOnlyIssueLogs: (checked: boolean) => void;
}) {
  const [onlyThisNodeLogs, setOnlyThisNodeLogs] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const checks = linkedChecks(selectedItem.requirementIds, ad?.nodeTraces ?? run?.nodeTraces ?? {});

  const displayedEvents = useMemo(() => {
    if (!onlyThisNodeLogs) return runEvents;
    const key = selectedItem.id.toLowerCase();
    return runEvents.filter(ev =>
      ev.stageId === selectedItem.stageId
      || ev.message.toLowerCase().includes(key)
      || (selectedItem.commitSha && ev.message.includes(selectedItem.commitSha.slice(0, 7))),
    );
  }, [runEvents, onlyThisNodeLogs, selectedItem.id, selectedItem.stageId, selectedItem.commitSha]);

  const hasExecutionEvidence = Boolean(
    selectedItem.commitSha
    || selectedItem.durationMs != null
    || selectedItem.modelCalls
    || selectedItem.codingRounds
    || selectedItem.changedLoc != null
    || (selectedItem.writtenFiles && selectedItem.writtenFiles.length > 0),
  );

  return (
    <aside className="dag-drawer" aria-label="节点检查器">
      <div className="dag-drawer-head">
        <div>
          <div className="dag-drawer-kicker">
            {selectedItem.commitSeq != null && <span className="dag-seq-badge">#{selectedItem.commitSeq}</span>}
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
          {/* Stage Quick Jump CTA */}
          {selectedItem.kind === 'stage' && selectedItem.stageId && run && (
            <section className="dag-drawer-sec dag-stage-cta-box">
              <div className="dag-stage-cta-meta">
                <span>{selectedItem.metricText || selectedItem.description}</span>
                {selectedItem.durationMs != null && (
                  <small><Clock size={11} /> 阶段耗时 {formatDuration(selectedItem.durationMs)}</small>
                )}
              </div>
              <button
                type="button"
                className="st-btn st-btn-primary st-btn-sm"
                data-testid="dag-open-stage-detail"
                onClick={() => onStageSelect(selectedItem.stageId!)}
              >
                查看完整阶段详情与证据 <ArrowUpRight size={13} />
              </button>
            </section>
          )}

          {selectedItem.kind === 'stage' && selectedItem.seats && selectedItem.seats.length > 0 && (
            <section className="dag-drawer-sec">
              <h4>三席并行提案统计</h4>
              <div className="dag-seat-row">
                {selectedItem.seats.map(s => (
                  <span key={s.seatId} className="dag-seat-chip">{s.label} <b>{s.count} 项提案</b></span>
                ))}
              </div>
            </section>
          )}

          {selectedItem.kind === 'stage' && (selectedItem.artifactNames ?? []).length > 0 && (
            <section className="dag-drawer-sec">
              <h4>阶段产出文件</h4>
              <div className="dag-chip-row">
                {(selectedItem.artifactNames ?? []).map(name => (
                  <span key={name} className="dag-file-pill"><FileText size={11} /> {name}</span>
                ))}
              </div>
            </section>
          )}

          {selectedItem.kind === 'task' && hasExecutionEvidence && (
            <section className="dag-drawer-sec dag-exec-evidence-box">
              <h4>实际执行记录</h4>
              <div className="dag-exec-metrics">
                {selectedItem.commitSeq != null && (
                  <div className="dag-exec-kv">
                    <span>执行顺序</span>
                    <strong>#{selectedItem.commitSeq}{selectedItem.isBatchedCommit ? '（整包）' : ''}</strong>
                  </div>
                )}
                {selectedItem.durationMs != null && (
                  <div className="dag-exec-kv">
                    <span><Clock size={11} /> 实际耗时</span>
                    <strong>{formatDuration(selectedItem.durationMs)}</strong>
                  </div>
                )}
                {selectedItem.modelCalls != null && selectedItem.modelCalls > 0 && (
                  <div className="dag-exec-kv">
                    <span><Cpu size={11} /> 模型调用</span>
                    <strong>{selectedItem.modelCalls} 次</strong>
                  </div>
                )}
                {selectedItem.codingRounds != null && selectedItem.codingRounds > 0 && (
                  <div className="dag-exec-kv">
                    <span>编码轮次</span>
                    <strong>{selectedItem.codingRounds} 轮</strong>
                  </div>
                )}
                {selectedItem.changedLoc != null && (
                  <div className="dag-exec-kv">
                    <span>改动行数</span>
                    <strong>{selectedItem.changedLoc} 行</strong>
                  </div>
                )}
                {selectedItem.commitSha && (
                  <div className="dag-exec-kv">
                    <span><GitCommitHorizontal size={11} /> Commit</span>
                    <strong><code>{selectedItem.commitSha.slice(0, 8)}</code></strong>
                  </div>
                )}
              </div>
              {(selectedItem.writtenFiles ?? []).length > 0 && (
                <div className="dag-chip-row" style={{ marginTop: 8 }}>
                  {(selectedItem.writtenFiles ?? []).map(file => (
                    <span key={file} className="dag-file-pill is-written"><FileCode2 size={11} /> {file}</span>
                  ))}
                </div>
              )}
            </section>
          )}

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
                )) : <span className="dag-muted">流程起点</span>}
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

          {selectedItem.kind === 'task' && selectedItem.cpm && (
            <section className="dag-drawer-sec">
              <h4>
                排期估算（PERT / CPM）
                {selectedItem.isFallbackEstimate && <span className="dag-ref-note"> · 引擎参考估算</span>}
              </h4>
              <div className="dag-evidence-row">
                {selectedItem.estimate?.storyPoints ? (
                  <span className="dag-pill dag-pill-planned">SP {selectedItem.estimate.storyPoints}</span>
                ) : null}
                <span className="dag-pill dag-pill-planned">
                  O/M/P {selectedItem.estimate?.optimisticHours}/{selectedItem.estimate?.mostLikelyHours}/{selectedItem.estimate?.pessimisticHours}h
                </span>
                <span className="dag-pill dag-pill-running">E {selectedItem.cpm.expectedHours}h (±{selectedItem.cpm.stdDevHours}h)</span>
                <span className={`dag-pill ${selectedItem.isCritical ? 'dag-pill-failed' : 'dag-pill-passed'}`}>
                  {selectedItem.isCritical ? '关键路径 TF=0' : `TF ${selectedItem.cpm.totalFloat}h · FF ${selectedItem.cpm.freeFloat}h`}
                </span>
              </div>
              <p className="dag-cpm-meta-line">
                ES {selectedItem.cpm.es}h · EF {selectedItem.cpm.ef}h · LS {selectedItem.cpm.ls}h · LF {selectedItem.cpm.lf}h · Layer {selectedItem.layerIndex ?? selectedItem.cpm.layer}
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
              <h4>计划写入路径</h4>
              <div className="dag-chip-row">
                {(selectedItem.writePaths ?? []).map(file => (
                  <span key={file} className="dag-file-pill"><FileCode2 size={11} /> {file}</span>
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

          {selectedItem.kind === 'task' && (
            <section className="dag-drawer-sec" data-testid="task-test-links">
              <h4>按需求编号关联的用例</h4>
              {!checks.length && <p className="dag-muted">当前测试记录没有直接引用本任务的需求编号。</p>}
              {checks.map(suite => <details key={suite.id} className="dag-linked-suite">
                <summary>{suite.id === 'api_test' ? 'HTTP 接口' : 'Playwright 端到端'} · {suite.passed} 通过 · {suite.failed} 失败 · {suite.notRun} 未执行</summary>
                <ul>{suite.cases.map((c, i) => <li key={i}>{c.name}</li>)}</ul>
                <button type="button" className="tf-link" onClick={() => onStageSelect(suite.id)}>查看测试脚本与日志</button>
              </details>)}
            </section>
          )}
        </div>
      ) : (
        <div className="dag-drawer-body">
          <div className="dag-log-filter">
            <div className="dag-log-filter-checks">
              <label className="st-inline-check">
                <input type="checkbox" checked={onlyThisNodeLogs} onChange={e => setOnlyThisNodeLogs(e.target.checked)} />
                <span>仅本节点</span>
              </label>
              <label className="st-inline-check">
                <input type="checkbox" checked={onlyIssueLogs} onChange={e => onToggleOnlyIssueLogs(e.target.checked)} />
                <span>仅异常</span>
              </label>
            </div>
            <span className="dag-muted">{displayedEvents.length} 条</span>
          </div>
          {displayedEvents.length === 0 ? (
            <p className="dag-muted">暂无匹配的运行事件。</p>
          ) : (
            <ol className="dag-mini-timeline">
              {displayedEvents.map((ev, idx) => (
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
