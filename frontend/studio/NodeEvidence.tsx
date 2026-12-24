import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { useState } from 'react';
import { matchesCase, TestCases } from './TestCases';
import { CheckCircle2, CircleDashed, Eye, FileCode2, FileText, Search, ChevronRight, XCircle } from 'lucide-react';
import { executionDetail, resultLabel, summarizeCoverage, verifiedCount } from './coverage';
import { ExperienceEvidenceBadge, ExperienceVerdictComparison } from './EvidenceComparison';
import { routingLabel } from './failure-diagnosis';
import './failure-diagnosis.css';
import './presentation-evidence.css';
import type {
  AutomaticDeliveryStatus,
  ExperienceEvidenceManifest,
  ExperienceScenarioEvaluation,
  MilestoneGateRecord,
  NodeReviewSeats,
  NodeTestSuite,
  PresentationSpec,
  RevisionImpactSummary,
  RunRecord,
  SessionSwitchEvidence,
} from './types';

type ShowDocument = { openDocument: (name: string) => void };

function SessionSwitchCheck({ check }: { check: SessionSwitchEvidence }) {
  const viewport = check.viewport === 'mobile' ? '390 × 844' : check.viewport === 'desktop' ? '1280 × 800' : '';
  return <details className="tf-fold" data-testid="session-switch-evidence">
    <summary>保存后立即切换账号　<span className={'tf-state is-' + (check.ok ? 'passed' : 'failed')}>
      {check.ok ? '通过' : '待修复'}
    </span></summary>
    <p className="tf-note">真实浏览器 {viewport}。先核对登录身份，提交写入并立即退出，再核对第二个用户和页面反馈。</p>
    {check.replayed && <p className="tf-note">代码修改后，已用新数据库重新执行相同操作。</p>}
    {!!check.initialDelayMs && <p className="tf-note">首次会话响应延迟 {check.initialDelayMs} ms，
      {check.initialOverlap ? '登录发生在旧响应返回前。' : '首次查询完成后登录。'}</p>}
    {check.windows && <div className="tf-check-windows">{(['overlap', 'gap'] as const).map(key => {
      const sample = check.windows?.[key];
      return <div key={key}>
        <span className={'tf-state is-' + (!sample ? 'pending' : sample.ok ? 'passed' : 'failed')}>{!sample ? '未执行' : sample.ok ? '通过' : '失败'}</span>
        <span>{key === 'overlap' ? '退出后立即切换到新账号' : '先等待旧请求结束，再登录新账号'}
          {sample && <small>延迟 {Number(sample.delayedReads || 0) + Number(sample.returnDelayedReads || 0)} 次读取
            {sample.changedFilter && ' · 切换筛选'}{sample.roundTrip && ' · 切回原账号'}{sample.reload && ' · 刷新恢复'}</small>}</span>
      </div>;
    })}</div>}
    {!check.windows && check.delayedReads != null && <p className="tf-note">
      {check.delayedReads > 0 ? '共延迟 ' + check.delayedReads + ' 次旧会话读取，每次 ' + check.latencyMs + ' ms。' : '没有观察到需要延迟的后续读取。'}
      {check.sourceHash && '　源码 ' + check.sourceHash.slice(0, 12)}
    </p>}
    {check.windows && check.sourceHash && <small>源码 {check.sourceHash.slice(0, 12)}</small>}
    {check.error && <pre className="tf-failure">{safeTrace(check.error)}</pre>}
  </details>;
}

function verifiedArchiveTests(ad: AutomaticDeliveryStatus | null, kind: string) {
  const zip = ad?.delivery;
  const check = ad?.releaseVerification;
  if (!zip?.sha256 || !zip.candidateCommit || !zip.sourceHash || !check || zip.sha256 !== check.archiveHash
    || zip.candidateCommit !== check.candidateCommit || zip.sourceHash !== check.sourceHash) return null;
  const result = kind === 'api_http_sqlite' ? check.http : kind === 'e2e_browser_edge' ? check.browserSuite : null;
  if (!result?.cases?.length) return null;
  return { key: zip.sha256.slice(0, 12), data: { ...result, kind } };
}

type HistoricalNotice = { sourceRound?: number; running?: boolean };
type EvidenceProps = { suite: NodeTestSuite; script?: string; historicalNotice?: HistoricalNotice | null } & ShowDocument;

export function TestEvidence({ ad, archive, chooseArchive, ...props }: EvidenceProps & {
  ad: AutomaticDeliveryStatus | null; archive: boolean; chooseArchive: (value: boolean) => void;
}) {
  const zip = verifiedArchiveTests(ad, props.suite.kind);
  if (!zip) return <TestRun {...props} />;
  return <>
    <div className="tf-test-origin">
      <div role="group" aria-label="测试记录来源">
        <button type="button" aria-pressed={!archive} onClick={() => chooseArchive(false)}>独立验收</button>
        <button type="button" aria-pressed={archive} onClick={() => chooseArchive(true)}>交付包复验</button>
      </div>
      {archive && <small data-testid="archive-evidence-key">解包后重新执行 · ZIP {zip.key}</small>}
    </div>
    {archive ? <TestRun key="archive" suite={zip.data} openDocument={props.openDocument} /> : <TestRun key="original" {...props} />}
  </>;
}

function TestRun({ suite, openDocument, script, historicalNotice = null }: EvidenceProps) {
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const [query, setQuery] = useState('');
  const samples = suite.cases || [];
  const target = query.trim().toLocaleLowerCase();
  const omitted = suite.notRun ?? samples.filter(c => c.skipped || c.notRun).length;
  const durations = samples.flatMap(c => c.requestDurationsMs || []).sort((a, b) => a - b);
  const shown = samples.filter(c => (filter === 'all' || !c.passed || c.skipped || c.notRun)
    && matchesCase(c, target));
  const isHistorical = Boolean(historicalNotice);
  return <section className="tf-test" data-testid="test-results">
    <div className="tf-heading-line">
      <h3>
        {suite.kind === 'api_http_sqlite' ? 'HTTP 接口用例' : suite.kind === 'e2e_browser_edge' ? 'Playwright 浏览器用例' : '开发自测'}
        {isHistorical ? '（上轮历史记录）' : ''}
      </h3>
      <div className="st-btn-row">{suite.scriptArtifact && <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => openDocument(suite.scriptArtifact!)}>
        <FileCode2 size={15} />测试脚本
      </button>}
      {suite.logArtifact && <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => openDocument(suite.logArtifact!)}>
        <FileText size={14} />原始日志
      </button>}</div>
    </div>
    {historicalNotice && (
      <div className="tfd-stale-banner" data-testid="stale-test-evidence-notice" role="note">
        <strong>{historicalNotice.sourceRound ? `第 ${historicalNotice.sourceRound} 轮的测试记录` : '此前的测试记录'}</strong>
        <p>
          {historicalNotice.running ? '本轮正在执行，尚无新结果。' : '本轮在产出新测试结果前中断。'}
          以下用例和日志来自此前的执行。
        </p>
      </div>
    )}
    <div className={`tf-test-stats${isHistorical ? ' tfd-test-stats-historical' : ''}`}>
      <span><CheckCircle2 size={16} />{isHistorical ? `上轮 ${suite.passed} 通过` : `${suite.passed} 通过`}</span>
      {isHistorical ? (
        <>
          {!!suite.failed && <span>上轮 {suite.failed} 失败</span>}
          {!!omitted && <span>上轮 {omitted} 未执行</span>}
          <span><CircleDashed size={16} />{historicalNotice?.running ? '等待本轮结果' : '本轮中断无新结果'}</span>
        </>
      ) : (
        <>
          <span className={suite.failed ? 'is-bad' : ''}><XCircle size={16} />{suite.failed} 失败</span>
          <span><CircleDashed size={16} />{suite.skipped ? '已跳过' : omitted + ' 未执行'}</span>
        </>
      )}
      {!!durations.length && <span>{durations.length} 次请求　P95 {durations[Math.ceil(durations.length * .95) - 1].toFixed(1)} ms</span>}
      {!!(suite.failed || omitted) && samples.length > 0 && <button type="button" className="tf-link" onClick={() => setFilter(filter === 'all' ? 'attention' : 'all')}>{filter === 'all' ? '只看异常' : '全部用例'}</button>}
    </div>
    {suite.sessionSwitch && <SessionSwitchCheck check={suite.sessionSwitch} />}
    {suite.failures?.map((f, i) => <div key={i} className="tf-failure">
      <b>{f.name}</b><pre>{safeTrace(f.message)}</pre>{f.stack && <details><summary>错误堆栈</summary><pre>{safeTrace(f.stack)}</pre></details>}
    </div>)}
    {samples.length > 0 && <div className="tf-find-cases">
      <label><Search size={15} aria-hidden="true" />
        <input aria-label="搜索测试用例" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={samples.some(c => c.requestLog?.length) ? '按需求、用例、接口或状态码筛选' : '按需求编号或用例名称筛选'} />
      </label>
      <span role="status">{shown.length ? shown.length + ' / ' + samples.length + ' 条' : '没有匹配的用例'}</span>
    </div>}
    <TestCases cases={shown} script={script} isHistorical={isHistorical} running={historicalNotice?.running} />
    {!samples.length && !suite.skipped && <p className="tf-note">本轮没有逐条用例记录，请查看执行日志。</p>}
    {suite.rawLog && <details className="tf-fold"><summary>执行日志</summary><pre className="tf-code">{safeTrace(suite.rawLog)}</pre></details>}
  </section>;
}

export function ReviewEvidence({
  review,
  openDocument,
  isHistoricalPriorRound = false,
}: {
  review: NodeReviewSeats;
  isHistoricalPriorRound?: boolean;
} & ShowDocument) {
  const { metrics } = review;
  return <section className="tf-review" data-testid="review-results">
    <div className="tf-heading-line">
      <h3>{review.mode === 'multi_agent_parallel' ? review.seats.length + ' 席并行审查' : '单 Agent 独立审查'}</h3>
      {review.reportArtifact && <button type="button" data-testid="review-open-report" className="st-btn st-btn-ghost" onClick={() => openDocument(review.reportArtifact!)}>
        <FileText size={15} />查看审查报告
      </button>}
    </div>
    {review.routing && (
      <div className="tfd-review-context" data-testid="review-routing-context">
        <strong>{routingLabel(review.routing)}</strong>
        <span>
          {isHistoricalPriorRound
            ? '此为上一轮审查意见，已触发同候选补测；后续补测在下游中断。'
            : review.routing === 'reverify_same_candidate'
              ? '保留当前候选代码，仅需补充验证用例后重新复验。'
              : review.routing === 'rework_code'
                ? '存在需修改代码解决的阻塞缺陷。'
                : '审查已确认放行条件。'}
        </span>
      </div>
    )}
    {metrics && <dl className="tf-review-metrics" data-testid="review-metrics-strip">
      <div><dt>源代码行数</dt><dd>{metrics.sloc}</dd></div>
      <div><dt>问题总数</dt><dd>{metrics.errTotal}</dd></div>
      <div><dt>未解决阻塞</dt><dd>{review.openBlockingIssues ?? '—'}</dd></div>
      <div><dt>缺陷密度 DD</dt><dd>{metrics.defectDensity}<small> / KLOC</small></dd></div>
    </dl>}
    {(review.seats ?? []).map(seat => <article key={seat.seatId} className="st-ni-seat-card">
      <div className="tf-heading-line"><strong>{seat.title}</strong>
        <span className={'tf-state is-' + (seat.verdict === 'pass' ? 'passed' : 'failed')}>
          {seat.verdict === 'pass' ? '通过' : seat.verdict}　{seat.blockingCount ?? 0} 项阻塞
        </span></div>
      <p>{safeTrace(seat.summary)}</p>
      {seat.issues?.map((item, i) => <details key={i} className="tf-fold">
        <summary>{item.sev || item.severity}　{item.title}</summary>
        <p>{[item.target, item.symptom, item.rootCause, item.detail].filter(Boolean).join('　')}</p>
      </details>)}
      {!!seat.checklist?.length && <details className="tf-fold" data-testid={'seat-checklist-' + seat.seatId}>
        <summary>审查清单（{seat.checklist.length}）</summary>
        {seat.checklist.map((c, i) => <p key={i}>{c.status === 'pass' ? '通过' : c.status}　{c.item}</p>)}
      </details>}
    </article>)}
    {!!review.bugTracker?.length && <div className="tf-table-scroll" data-testid="review-bug-lifecycle">
      <table className="st-manifest-table"><caption>跨轮次缺陷记录</caption>
        <thead><tr><th>编号</th><th>严重度</th><th>问题</th><th>根因</th><th>状态</th></tr></thead>
        <tbody>{review.bugTracker.map(b => <tr key={b.key}>
          <td>{b.bugId}</td><td>{b.sev}</td><td>{b.title}</td><td>{b.rootCause}</td><td>{b.status}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>;
}

type VerificationLink = { id: string; hint: string };
const detailsByStep: Record<string, VerificationLink> = {
  开发自测: { id: 'coding', hint: '查看开发自测记录' },
  独立审查: { id: 'review', hint: '查看独立审查结论' },
  接口复验: { id: 'api_test', hint: '查看接口测试用例' },
  端到端复验: { id: 'e2e_test', hint: '查看端到端用例' },
};

export function ExperienceEvidenceSection({
  presentationSpec,
  manifest,
  evaluation,
  impact,
  milestone,
}: {
  presentationSpec?: PresentationSpec | null;
  manifest?: ExperienceEvidenceManifest | null;
  evaluation?: ExperienceScenarioEvaluation | null;
  impact?: RevisionImpactSummary | null;
  milestone?: MilestoneGateRecord | null;
}) {
  const entries = manifest?.entries ?? [];
  const verdicts = evaluation?.scenarioResults ?? [];
  const bindings = presentationSpec?.stateToViewBindings ?? [];
  if (!entries.length && !verdicts.length && !bindings.length && !impact?.invalidatedEvidenceIds?.length) return null;

  return (
    <section className="tf-exp-card" data-testid="experience-evidence-section">
      <div className="tf-pres-head">
        <h4><Eye size={15} /> 体验证据与界面绑定（EXP ↔ Surface ↔ L0–L4）</h4>
        <div className="tf-pres-pills">
          {manifest?.adapterId && <span className="tf-pres-pill">执行器：{manifest.adapterId}</span>}
          {manifest?.summary?.highestLevel && <ExperienceEvidenceBadge level={manifest.summary.highestLevel} />}
          {manifest?.summary?.hasCompositedVisual && <span className="tf-pres-pill is-l3">含合成画面证明</span>}
        </div>
      </div>

      {!!entries.length && (
        <div className="tf-table-scroll">
          <table className="st-manifest-table" data-testid="experience-manifest-table">
            <thead>
              <tr>
                <th>场景 / 体验</th>
                <th>界面表面</th>
                <th>证据层级与来源</th>
                <th>结论</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(entry => (
                <tr key={entry.id}>
                  <td>
                    <code>{entry.scenarioId || entry.id}</code>
                    {!!entry.experienceIds?.length && <><br /><small>{entry.experienceIds.join('、')}</small></>}
                  </td>
                  <td>{entry.surfaceIds?.join('、') || '—'}</td>
                  <td>
                    <ExperienceEvidenceBadge level={entry.evidenceLevel} />
                    {entry.captureSource && <small> · {entry.captureSource}</small>}
                    {entry.composited && <small>（合成帧）</small>}
                  </td>
                  <td>
                    <ExperienceEvidenceBadge verdict={entry.verdict} />
                    {entry.invalidationReason && <small> · {entry.invalidationReason}</small>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!!bindings.length && (
        <details className="tf-fold">
          <summary>状态到界面可观测绑定（{bindings.length}）</summary>
          <ul className="tf-pres-list">
            {bindings.map((binding, idx) => (
              <li key={`${binding.surfaceId}-${binding.stateRef}-${idx}`}>
                <code>{binding.stateRef}</code> → <code>{binding.surfaceId}</code>
                {binding.observableResult && <>：{binding.observableResult}</>}
                {!!binding.experienceIds?.length && <small>（{binding.experienceIds.join('、')}）</small>}
              </li>
            ))}
          </ul>
        </details>
      )}

      <ExperienceVerdictComparison verdicts={verdicts} entries={entries} impact={impact} milestone={milestone} />
    </section>
  );
}

export function ReleaseEvidence({ run, ad, openDocument, select }: {
  run: RunRecord; ad: AutomaticDeliveryStatus | null; select: (id: string) => void;
} & ShowDocument) {
  const v = ad?.releaseVerification;
  const report = run.integrationReport;
  const attempt = ad?.attempts?.at(-1);
  const unit = attempt?.selfCheck;
  const review = attempt?.review;
  const traces = ad?.nodeTraces ?? run.nodeTraces ?? {};
  const runStatus = ad?.status ?? run.status ?? 'idle';
  const haltedBeforeRelease = ['failed', 'stopped', 'interrupted'].includes(runStatus) && !v;
  const { functional: requirements, gaps } = summarizeCoverage(run.rtm ?? ad?.rtm);
  const p0 = requirements.filter(row => row.priority === 'P0');
  const core = p0.length ? p0 : requirements;
  const coverage = verifiedCount(core);
  const missing = haltedBeforeRelease ? '未到达封包' : '等待记录';
  const traceCodingSuite = traces.coding?.testSuite;
  const traceReviewSeats = traces.review?.reviewSeats;
  const unitDetail = unit
    ? `${unit.testsPassed} 条通过，${unit.testsFailed} 条失败`
    : traceCodingSuite
      ? `节点自测 ${traceCodingSuite.passed} 条通过（未归档）`
      : traces.coding?.status === 'passed'
        ? '开发节点已通过（未归档）'
        : missing;
  const reviewDetail = review
    ? `${review.openBlockingIssues} 项阻塞，${review.advisoryCount} 项建议`
    : traceReviewSeats
      ? `上轮审查 ${traceReviewSeats.openBlockingIssues} 项阻塞（${routingLabel(traceReviewSeats.routing)}）`
      : missing;
  const rows: [string, boolean | undefined, string][] = [
    ['开发自测', report?.exitCriteria?.unit_passed, unitDetail],
    ['核心需求', report?.exitCriteria?.p0_verified, core.length ? (p0.length ? 'P0　' : '') + coverage + ' / ' + core.length + ' 项' : missing],
    ['独立审查', report?.exitCriteria?.no_blocking_review, reviewDetail],
    ['冷启动', v?.coldStart?.passed, v?.coldStart?.httpStatus ? 'HTTP ' + v.coldStart.httpStatus : missing],
    ['接口复验', v?.http?.ok, v?.http ? v.http.passed + ' 条通过，' + v.http.failed + ' 条失败' : missing],
    ['端到端复验', v?.browserSuite?.ok, v?.browserSuite ? v.browserSuite.passed + ' 条通过，' + v.browserSuite.failed + ' 条失败' : missing],
    ['源码完整', v?.sourceUnchanged, v?.sourceUnchanged == null ? missing : v.sourceUnchanged ? '复验前后一致' : '内容变化'],
    ['环境清理', v?.terminationConfirmed, v?.terminationConfirmed == null ? missing : v.terminationConfirmed ? '进程已退出' : '退出未确认'],
  ];
  const file = run.artifacts?.find(a => a.name === 'integration-report.md' || a.name === 'integration-test-report.md');
  return <section data-testid="release-evidence">
    <div className="tf-heading-line"><h3>交付检查</h3>
      {file && <button type="button" className="st-btn st-btn-ghost" onClick={() => openDocument(file.name)}>查看集成报告</button>}
    </div>
    <ul className="tf-verification">{rows.map(([label, ok, detail]) => {
      const Icon = ok == null ? CircleDashed : ok ? CheckCircle2 : XCircle;
      const link = detailsByStep[label];
      const content = <>
        <Icon size={17} aria-label={ok == null ? '无结果' : ok ? '通过' : '未通过'} />
        <b>{label}</b><small>{detail}</small>
      </>;
      return <li className={ok == null ? 'is-idle' : ok ? 'is-ok' : 'is-bad'} key={label}>
        {link ? <button type="button" aria-label={link.hint} onClick={() => select(link.id)}>
          {content}<ChevronRight size={15} aria-hidden="true" />
        </button> : content}
      </li>;
    })}</ul>
    {unit?.sessionSwitch && <SessionSwitchCheck check={unit.sessionSwitch} />}
    {!!gaps.length && <details className="tf-fold tf-remaining" data-testid="release-open-requirements">
      <summary>仍有 {gaps.length} 条需求待核对，展开查看原因</summary>
      {gaps.map(row => <p key={row.reqId}>
        <strong>{row.reqId} · {resultLabel(row)}</strong>　{row.reqTitle}<br />{executionDetail(row)}
      </p>)}
    </details>}
    {report?.exitEvaluations?.filter(e => !e.passed).map((e, i) => <p className="tf-warning" key={i}>{e.criterion}</p>)}
    {v?.error && <pre className="tf-failure">{safeTrace(v.error)}</pre>}
    {ad?.delivery && <details className="tf-fold"><summary>候选提交与归档指纹</summary>
      <p>提交　{ad.delivery.candidateCommit}</p><p>源码哈希　{ad.delivery.sourceHash}</p>
      <p>ZIP 哈希　{ad.delivery.sha256}</p><p>复验对象　{v?.archiveHash || '暂无记录'}</p>
    </details>}
    <ExperienceEvidenceSection
      presentationSpec={(ad?.spec ?? run.spec)?.presentationSpec}
      manifest={ad?.evidenceManifest ?? run.evidenceManifest}
      evaluation={ad?.experienceEvaluation ?? run.experienceEvaluation}
      impact={ad?.impactAnalysis ?? run.impactAnalysis}
      milestone={ad?.blockedMilestone ?? run.blockedMilestone ?? ad?.milestones?.[0] ?? run.milestones?.[0] ?? null}
    />
  </section>;
}
