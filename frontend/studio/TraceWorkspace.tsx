import { useMemo, useState } from 'react';
import { Activity, AlertCircle, Flag } from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { formatDuration, formatTime } from './api';
import { executionDetail, resultLabel, summarizeCoverage, verifiedCount } from './coverage';
import { deriveDiagnostics } from './DiagnosticActionCard';
import { ContextGovernanceCard, DeliverySummaryPanel } from './DeliverySummaryPanel';
import { ExperienceVerdictComparison } from './EvidenceComparison';
import { analyzeRunDiagnosis, stagePhrase } from './failure-diagnosis';
import './failure-diagnosis.css';
import './presentation-evidence.css';
import type {
  AutomaticDeliveryStatus,
  ExperienceEvidenceManifest,
  ExperienceScenarioEvaluation,
  MilestoneGateRecord,
  PspMetricsReport,
  RevisionImpactSummary,
  RtmReport,
  RtmRow,
  RunArtifact,
  RunEvent,
  RunRecord,
} from './types';

const STAGE_LABELS: Record<string, string> = {
  intake: '需求录入',
  meeting: '需求会议',
  spec: '设计规格',
  plan: '任务编排',
  architecture: '架构设计',
  tasks: '任务编排',
  coding: '编码自测',
  verification: '独立验收',
  testing: '测试审查',
  review: '代码审查',
  delivery: '交付复验',
  export: '编码与交付',
};

function PspMetricsCard({ psp }: { psp: PspMetricsReport }) {
  return (
    <section className="st-card" data-testid="psp-metrics-card" aria-label="PSP 过程度量摘要">
      <header className="st-card-head">
        <h3>阶段用时与质量（PSP）</h3>
        <span className="st-mono-muted">
          {psp.size.totalSloc} SLOC · 测试比 {psp.size.testToCodeRatio} · 缺陷 {psp.quality.closedDefects}/{psp.quality.totalDefects} 关闭 · DD {psp.quality.defectDensity}/KLOC
        </span>
      </header>
      <div className="st-psp-effort-wrap">
        <small className="tf-timing-label">
          本轮节点净耗时（各节点最近一次记录）：{formatDuration(psp.effort.tracedTotalMs)}；此前重试与等待计入「运行总历时」。
        </small>
        <div className="st-psp-bar" aria-label="阶段耗时占比条">
          <div className="st-psp-seg is-design" style={{ width: `${psp.effort.analysisDesignPct}%` }}>
            {psp.effort.analysisDesignPct >= 14 ? `分析设计 ${psp.effort.analysisDesignPct}%` : ''}
          </div>
          <div className="st-psp-seg is-coding" style={{ width: `${psp.effort.codingPct}%` }}>
            {psp.effort.codingPct >= 14 ? `编码 ${psp.effort.codingPct}%` : ''}
          </div>
          <div className="st-psp-seg is-verify" style={{ width: `${psp.effort.verificationReviewPct}%` }}>
            {psp.effort.verificationReviewPct >= 14 ? `测试审查 ${psp.effort.verificationReviewPct}%` : ''}
          </div>
        </div>
        <div className="st-psp-legend">
          <span><i className="is-design" /> 需求/设计/评审：{psp.effort.analysisDesignPct}% ({formatDuration(psp.effort.analysisDesignMs)})</span>
          <span><i className="is-coding" /> 编码与自检：{psp.effort.codingPct}% ({formatDuration(psp.effort.codingMs)})</span>
          <span><i className="is-verify" /> 接口/E2E/审查/交付：{psp.effort.verificationReviewPct}% ({formatDuration(psp.effort.verificationReviewMs)})</span>
        </div>
      </div>
      {psp.pipRecommendations.length > 0 && (
        <ul className="st-psp-pip-list">
          {psp.pipRecommendations.map((rec, idx) => <li key={idx}>{rec}</li>)}
        </ul>
      )}
    </section>
  );
}

function rowChannelLabel(row: RtmRow): string {
  const detail = executionDetail(row);
  if (row.channels?.length) return `${row.channels.join(' + ')} · ${detail}`;
  return detail;
}

function RtmMatrixCard({ rtm }: { rtm: RtmReport }) {
  const [scope, setScope] = useState<'all' | 'functional' | 'nfr' | 'gaps'>('all');
  const coverage = summarizeCoverage(rtm);
  const { nfr, functional } = coverage;
  const scopes = [['all', '全部'], ['functional', '功能'], ['nfr', '非功能'], ['gaps', '待核对']] as const;
  const filter = scope === 'nfr' && !nfr.length ? 'all' : scope;

  return (
    <section className="st-card" data-testid="rtm-matrix-card" aria-label="RTM 全链路需求追踪矩阵">
      <header className="st-card-head">
        <h3>需求追踪矩阵（RTM）</h3>
        <div className="st-flow-badges">
          <span className="st-flow-pill">功能设计 {rtm.summary.designCoveragePct}%</span>
          <span className="st-flow-pill">功能实现 {rtm.summary.implCoveragePct}%</span>
          <span className={`st-flow-pill ${verifiedCount(functional) === functional.length ? 'st-pill-ok' : 'st-pill-warn'}`}>
            功能验证 {verifiedCount(functional)} / {functional.length}
          </span>
          {!!nfr.length && (
            <span className={`st-flow-pill ${verifiedCount(nfr) === nfr.length ? 'st-pill-ok' : 'st-pill-warn'}`}>
              非功能验证 {verifiedCount(nfr)} / {nfr.length}
            </span>
          )}
        </div>
      </header>
      {rtm.suiteSummary && (
        <div className="tf-rtm-suite-banner" data-testid="rtm-suite-summary">
          <strong>整套测试基线</strong>
          <span>{rtm.suiteSummary}</span>
        </div>
      )}
      <div className="tf-rtm-filters" role="group" aria-label="按需求类型或验证结果筛选">
        {scopes.map(([key, label]) => (key === 'nfr' && !nfr.length ? null : (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setScope(key)}>
            {label} <span>{coverage[key].length}</span>
          </button>
        )))}
      </div>
      <div className="st-manifest-table-wrap">
        <table className="st-manifest-table tf-trace-table" data-testid="rtm-matrix-table">
          <thead>
            <tr>
              <th>需求与实现</th>
              <th>优先级</th>
              <th>专属实测证据</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {!coverage[filter].length && (
              <tr><td colSpan={4}>{filter === 'gaps' ? '全部需求已验证' : '暂无此类需求'}</td></tr>
            )}
            {coverage[filter].map(row => (
              <tr key={row.reqId}>
                <td>
                  <details>
                    <summary><strong>{row.reqTitle}</strong> <small>{row.reqId}</small></summary>
                    <dl>
                      <dt>需求文档</dt><dd>{row.prdId || '尚未关联'}</dd>
                      <dt>关联任务</dt><dd>{row.taskIds.join('、') || '尚未关联'}</dd>
                      <dt>对应源码</dt><dd>{row.sourceFiles.join('、') || '尚未关联'}</dd>
                      <dt>测试矩阵</dt><dd>{row.testMatrixIds.join('、') || '尚未关联'}</dd>
                      {!!row.caseNames?.length && <><dt>匹配用例</dt><dd>{row.caseNames.join('、')}</dd></>}
                    </dl>
                  </details>
                </td>
                <td>{row.priority}</td>
                <td>{rowChannelLabel(row)}</td>
                <td>
                  <span className={`st-ni-badge st-st-${row.status === 'verified' ? 'passed' : row.status === 'failed' ? 'failed' : 'pending'}`}>
                    {resultLabel(row)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function RunEventsCard({ events }: { events: RunEvent[] }) {
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const filteredEvents = useMemo(
    () => (onlyIssues ? events.filter(e => e.level === 'error' || e.level === 'warn') : events),
    [events, onlyIssues],
  );
  const recentEvents = showAllEvents ? filteredEvents : filteredEvents.slice(-12);

  return (
    <section className="st-card">
      <header className="st-card-head">
        <h3>运行记录（{filteredEvents.length}）</h3>
        <div className="st-btn-row">
          {filteredEvents.length > 12 && (
            <button className="tf-link" type="button" onClick={() => setShowAllEvents(v => !v)}>
              {showAllEvents ? '只看最近 12 条' : '展开全部记录'}
            </button>
          )}
          <label className="st-inline-check">
            <input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} />
            <span>仅看异常与警告</span>
          </label>
        </div>
      </header>
      {filteredEvents.length === 0 ? (
        <p className="st-muted-empty">暂无匹配的观测事件。</p>
      ) : (
        <ol className="st-timeline">
          {recentEvents.map((ev, idx) => (
            <li key={`${ev.sequence ?? idx}-${ev.time}`} className={`st-timeline-item st-lvl-${ev.level || 'info'}`}>
              <span className="st-tl-dot" aria-hidden="true">{ev.level === 'error' ? <AlertCircle size={12} /> : null}</span>
              <span className="st-tl-time">{formatTime(ev.time)}</span>
              {ev.stageId && <span className="st-tl-stage">{STAGE_LABELS[ev.stageId] || ev.stageId}</span>}
              <span className="st-tl-msg">{safeTrace(ev.message)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function countArtifactsByTier(records: RunArtifact[]) {
  let summaryCount = 0;
  let appendixCount = 0;
  let evidenceCount = 0;
  for (const item of records) {
    if (item.tier === 'summary' || item.name === 'DELIVERY-SUMMARY.md') summaryCount += 1;
    else if (item.tier === 'appendix' || item.name.startsWith('appendix-')) appendixCount += 1;
    else evidenceCount += 1;
  }
  return { summaryCount, appendixCount, evidenceCount };
}

function traceStatusSummary(
  status: string,
  stageText: string,
  reasonBadge: string,
  tone: 'halt' | 'blocking',
): { value: string; sub: string } {
  if (status === 'completed' || status === 'succeeded') return { value: '验收通过', sub: '全部门禁与复验已结束' };
  if (status === 'paused' || status === 'interrupted_recoverable') return { value: '已暂停', sub: `停留在${stageText}检查点` };
  if (status === 'awaiting_prd_approval' || status === 'awaiting_human') return { value: '等待确认', sub: `当前门禁：${stageText}` };
  if (['running', 'queued', 'stop_requested'].includes(status)) return { value: '执行中', sub: `当前阶段：${stageText}` };
  if (status === 'stopped') return { value: '已停止', sub: `${stageText}已由人工停止` };
  if (status === 'failed' || status === 'interrupted') {
    return {
      value: tone === 'halt' ? `${stageText}已中断` : `${stageText}未通过`,
      sub: reasonBadge || (tone === 'halt' ? '运行受限中止' : '存在未达标门禁项'),
    };
  }
  return { value: '待执行', sub: '尚未开始运行' };
}

function milestoneReasons(item: MilestoneGateRecord): string[] {
  return [...(item.blockingReasons ?? []), ...(item.reasons ?? []), ...(item.reason ? [item.reason] : [])].filter(Boolean);
}

function MilestoneGatesCard({
  planningStrategy,
  milestones,
  blockedMilestone,
  evaluation,
  manifest,
  impact,
}: {
  planningStrategy?: string | null;
  milestones?: MilestoneGateRecord[] | null;
  blockedMilestone?: MilestoneGateRecord | null;
  evaluation?: ExperienceScenarioEvaluation | null;
  manifest?: ExperienceEvidenceManifest | null;
  impact?: RevisionImpactSummary | null;
}) {
  const list = useMemo(() => {
    const base = [...(milestones ?? [])];
    if (blockedMilestone) {
      const blockedId = blockedMilestone.milestoneId ?? blockedMilestone.id ?? blockedMilestone.milestone;
      const exists = base.some(m => (m.milestoneId ?? m.id ?? m.milestone) === blockedId);
      if (!exists) base.unshift({ ...blockedMilestone, status: blockedMilestone.status || 'blocked' });
    }
    return base;
  }, [milestones, blockedMilestone]);

  if (!planningStrategy && !list.length && !evaluation?.scenarioResults?.length && !impact?.invalidatedEvidenceIds?.length) {
    return null;
  }

  return (
    <section className="st-card tf-ms-card" data-testid="milestone-gates-card" aria-label="里程碑门禁与竖切片状态">
      <div className="tf-pres-head">
        <h3><Flag size={15} /> 里程碑门禁（M1 竖切片与体验关卡）</h3>
        <div className="tf-pres-pills">
          {planningStrategy && (
            <span className={`tf-pres-pill ${planningStrategy === 'vertical_first' ? 'is-rich' : 'is-minimal'}`}>
              编排策略：{planningStrategy}
            </span>
          )}
          {evaluation?.summary && (
            <span className={`tf-pres-pill ${evaluation.ok ? 'is-pass' : 'is-fail'}`}>
              体验场景：{evaluation.summary.passed ?? 0}/{evaluation.summary.total ?? 0} 通过
            </span>
          )}
          {blockedMilestone && <span className="tf-pres-pill is-blocked">已阻断后续里程碑</span>}
        </div>
      </div>

      {!!list.length && (
        <div className="tf-ms-list">
          {list.map((item, idx) => {
            const id = item.milestoneId ?? item.id ?? item.milestone ?? `M${idx + 1}`;
            const status = item.status || 'pending';
            const isBlocked = status === 'blocked' || status === 'failed';
            const reasons = milestoneReasons(item);
            return (
              <div key={id} className={`tf-ms-row${isBlocked ? ' is-blocked' : status === 'passed' ? ' is-passed' : ''}`} data-testid={`milestone-row-${id}`}>
                <div className="tf-ms-row-head">
                  <strong>{id}{item.title ? ` · ${item.title}` : ''}</strong>
                  <span className={`tf-pres-pill ${isBlocked ? 'is-blocked' : status === 'passed' ? 'is-pass' : 'is-warn'}`}>
                    {isBlocked ? '门禁阻断' : status === 'passed' ? '已通过' : status === 'awaiting_human' ? '待人工确认' : status}
                  </span>
                </div>
                {!!reasons.length && (
                  <ul className="tf-pres-list">
                    {reasons.map((reason, rIdx) => <li key={rIdx}>{reason}</li>)}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}

      <ExperienceVerdictComparison
        verdicts={evaluation?.scenarioResults}
        entries={manifest?.entries}
        impact={impact}
        milestone={blockedMilestone ?? list[0] ?? null}
      />
    </section>
  );
}

export function TraceView({
  run,
  automatic,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
}) {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const rtm = run?.rtm ?? ad?.rtm ?? null;
  const psp = run?.psp ?? ad?.psp ?? null;
  const coverage = summarizeCoverage(rtm);
  const records = (run?.artifacts ?? []).filter(artifact => !artifact.versionOf);

  if (!run) {
    return (
      <div className="st-empty">
        <Activity size={28} strokeWidth={1.5} />
        <h3>暂无运行观测记录</h3>
        <p>每次运行的阶段耗时、模型调用、RTM 需求追踪矩阵、PSP 度量与返工轨迹都会沉淀在这里，支持事后复盘。</p>
      </div>
    );
  }

  const diagnostics = deriveDiagnostics(run, ad);
  const diagnosis = analyzeRunDiagnosis(run, ad, diagnostics);
  const { rounds } = diagnosis;
  const statusInfo = traceStatusSummary(
    diagnosis.status,
    stagePhrase(diagnosis.primaryStageId),
    diagnosis.reason.badge,
    diagnosis.reason.tone,
  );
  const { summaryCount, appendixCount, evidenceCount } = countArtifactsByTier(records);
  const summaryBadge = [
    coverage.functional.length && `功能 ${verifiedCount(coverage.functional)}/${coverage.functional.length}`,
    coverage.nfr.length && `非功能 ${verifiedCount(coverage.nfr)}/${coverage.nfr.length}`,
  ].filter(Boolean).join('　·　');

  return (
    <div id="studio-trace-host" className="st-scroll-pane tf-history-pane">
      <div className="tf-heading-line">
        <h2>需求追踪与过程度量</h2>
        {rtm && (
          <span className={`tf-state is-${coverage.gaps.length ? 'awaiting_approval' : 'passed'}`}>
            {summaryBadge || '暂无需求'}{coverage.gaps.length ? `　·　${coverage.gaps.length} 条待核对` : ''}
          </span>
        )}
      </div>

      <div className="st-metrics-grid" data-testid="trace-overview-metrics">
        <div className="st-metric-card">
          <div className="st-metric-label">运行状态</div>
          <div className="st-metric-value tfd-metric-value-sm">{statusInfo.value}</div>
          <div className="st-metric-sub">{statusInfo.sub}</div>
        </div>
        <div className="st-metric-card" data-testid="trace-rounds-metric">
          <div className="st-metric-label">验收轮次</div>
          <div className="st-metric-value tfd-metric-value-sm">{rounds.headline}</div>
          <div className="st-metric-sub">{rounds.detail}</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">需求验证覆盖</div>
          <div className="st-metric-value tfd-metric-value-sm">
            {rtm ? `${verifiedCount(coverage.functional)} / ${coverage.functional.length}` : '未生成 RTM'}
          </div>
          <div className="st-metric-sub">
            {rtm
              ? (coverage.gaps.length ? `仍有 ${coverage.gaps.length} 条待核对` : '功能需求全部通过验证')
              : '流程尚未生成 RTM 汇总'}
          </div>
        </div>
        <div className="st-metric-card" data-testid="trace-artifacts-metric">
          <div className="st-metric-label">过程产物</div>
          <div className="st-metric-value tfd-metric-value-sm">{records.length} 份</div>
          <div className="st-metric-sub">总览 {summaryCount} · 附录 {appendixCount} · 证据 {evidenceCount}</div>
        </div>
      </div>

      <ContextGovernanceCard
        summary={run.deliverySummary ?? ad?.deliverySummary ?? null}
        telemetry={run.contextTelemetry ?? ad?.contextTelemetry ?? null}
        durationMs={ad?.durationMs}
        tracedTotalMs={psp?.effort?.tracedTotalMs}
        calls={ad?.usage?.calls}
        unknownCalls={ad?.usage?.unknownUsageCalls}
        inputTokens={ad?.usage?.inputTokens}
        outputTokens={ad?.usage?.outputTokens}
      />

      {!!ad?.usage?.byStage?.length && (
        <section className="st-card" aria-label="各阶段模型用量" data-testid="stage-usage">
          <h3>各阶段模型用量</h3>
          <p>占比只计算输入和输出均已知的 Token。另有 {ad.usage.unknownUsageCalls ?? 0} 次调用用量不完整。</p>
          {ad.usage.byStage.map(row => (
            <div className="st-kv-row" key={row.stage}>
              <span>{row.label} · {row.calls} 次{row.unknownUsageCalls ? '（未知 ' + row.unknownUsageCalls + ' 次）' : ''}</span>
              <span>输入 {row.inputTokens?.toLocaleString() ?? '—'}　输出 {row.outputTokens?.toLocaleString() ?? '—'}　<strong>{row.sharePct == null ? '—' : row.sharePct + '%'}</strong></span>
            </div>
          ))}
        </section>
      )}

      {psp && <PspMetricsCard psp={psp} />}
      <MilestoneGatesCard
        planningStrategy={ad?.planningStrategy ?? run.planningStrategy}
        milestones={ad?.milestones ?? run.milestones}
        blockedMilestone={ad?.blockedMilestone ?? run.blockedMilestone}
        evaluation={ad?.experienceEvaluation ?? run.experienceEvaluation}
        manifest={ad?.evidenceManifest ?? run.evidenceManifest}
        impact={ad?.impactAnalysis ?? run.impactAnalysis}
      />
      {rtm && rtm.rows.length > 0 && <RtmMatrixCard rtm={rtm} />}
      <DeliverySummaryPanel run={run} automatic={ad} showSummary={false} showGovernance={false} />
      <RunEventsCard events={run.events ?? []} />
    </div>
  );
}
