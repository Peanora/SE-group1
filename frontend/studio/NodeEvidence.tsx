import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { useState } from 'react';
import { CheckCircle2, CircleDashed, FileCode2, FileText, XCircle } from 'lucide-react';
import type { AutomaticDeliveryStatus, NodeReviewSeats, NodeTestSuite, RunRecord } from './types';

type ShowDocument = { openDocument: (name: string) => void };

export function TestEvidence({ suite, openDocument }: { suite: NodeTestSuite } & ShowDocument) {
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const samples = suite.cases || [];
  const omitted = suite.notRun ?? samples.filter(c => c.skipped || c.notRun).length;
  const durations = samples.flatMap(c => c.requestDurationsMs || []).sort((a, b) => a - b);
  const shown = filter === 'all' ? samples : samples.filter(c => !c.passed || c.skipped || c.notRun);
  return <section className="tf-test" data-testid="test-results">
    <div className="tf-heading-line">
      <h3>{suite.kind === 'api_http_sqlite' ? 'HTTP 接口用例' : suite.kind === 'e2e_browser_edge' ? 'Playwright 浏览器用例' : '开发自测'}</h3>
      <div className="st-btn-row">{suite.scriptArtifact && <button className="st-btn st-btn-sm st-btn-ghost" onClick={() => openDocument(suite.scriptArtifact!)}>
        <FileCode2 size={15} />测试脚本
      </button>}
      {suite.logArtifact && <button className="st-btn st-btn-sm st-btn-ghost" onClick={() => openDocument(suite.logArtifact!)}>
        <FileText size={14} />原始日志
      </button>}</div>
    </div>
    <div className="tf-test-stats">
      <span><CheckCircle2 size={16} />{suite.passed} 通过</span>
      <span className={suite.failed ? 'is-bad' : ''}><XCircle size={16} />{suite.failed} 失败</span>
      <span><CircleDashed size={16} />{suite.skipped ? '已跳过' : omitted + ' 未执行'}</span>
      {!!durations.length && <span>{durations.length} 次请求　P95 {durations[Math.ceil(durations.length * .95) - 1].toFixed(1)} ms</span>}
      {!!(suite.failed || omitted) && samples.length > 0 && <button className="tf-link" onClick={() => setFilter(filter === 'all' ? 'attention' : 'all')}>{filter === 'all' ? '只看异常' : '全部用例'}</button>}
    </div>
    {suite.failures?.map((f, i) => <div key={i} className="tf-failure">
      <b>{f.name}</b><pre>{safeTrace(f.message)}</pre>{f.stack && <details><summary>错误堆栈</summary><pre>{safeTrace(f.stack)}</pre></details>}
    </div>)}
    <ul className="tf-samples">
      {shown.map((sample, i) => {
        const skip = sample.skipped || sample.notRun;
        const Icon = skip ? CircleDashed : sample.passed ? CheckCircle2 : XCircle;
        return <li key={i} className={skip ? 'is-idle' : sample.passed ? 'is-ok' : 'is-bad'}>
          <Icon size={16} aria-label={skip ? '未执行' : sample.passed ? '通过' : '失败'} />
          <div>{sample.name}
            {!!sample.requestDurationsMs?.length && <details>
              <summary>{sample.requestDurationsMs.length} 次请求</summary>
              <small>{sample.requestDurationsMs.map((ms, j) => '#' + (j + 1) + '　' + ms.toFixed(1) + ' ms').join('　')}</small>
            </details>}
          </div>
          <small>{sample.durationMs != null && Math.round(sample.durationMs) + ' ms'}</small>
        </li>;
      })}
    </ul>
    {!samples.length && !suite.skipped && <p className="tf-note">本轮没有逐条用例记录，请查看执行日志。</p>}
    {suite.rawLog && <details className="tf-fold"><summary>执行日志</summary><pre className="tf-code">{safeTrace(suite.rawLog)}</pre></details>}
  </section>;
}

export function ReviewEvidence({ review, openDocument }: { review: NodeReviewSeats } & ShowDocument) {
  const { metrics } = review;
  return <section className="tf-review" data-testid="review-results">
    <div className="tf-heading-line">
      <h3>{review.mode === 'multi_agent_parallel' ? review.seats.length + ' 席并行审查' : '单 Agent 独立审查'}</h3>
      {review.reportArtifact && <button type="button" data-testid="review-open-report" className="st-btn st-btn-ghost" onClick={() => openDocument(review.reportArtifact!)}>
        <FileText size={15} />查看审查报告
      </button>}
    </div>
    {metrics && <dl className="tf-review-metrics" data-testid="review-metrics-strip">
      <div><dt>源代码行数</dt><dd>{metrics.sloc}</dd></div>
      <div><dt>主要缺陷</dt><dd>{metrics.errMajor}</dd></div>
      <div><dt>轻微问题</dt><dd>{metrics.errMinor}</dd></div>
      <div><dt>缺陷密度 DD</dt><dd>{metrics.defectDensity}<small> / KLOC</small></dd></div>
    </dl>}
    {review.seats.map(seat => <article key={seat.seatId} className="st-ni-seat-card">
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

export function ReleaseEvidence({ run, ad, openDocument }: { run: RunRecord; ad: AutomaticDeliveryStatus | null } & ShowDocument) {
  const v = ad?.releaseVerification;
  const report = run.integrationReport;
  const rows: [string, boolean | undefined, string][] = [
    ['开发自测', report?.exitCriteria?.unit_passed, '单元测试'],
    ['核心需求', report?.exitCriteria?.p0_verified, 'P0 覆盖'],
    ['独立审查', report?.exitCriteria?.no_blocking_review, '无阻塞项'],
    ['冷启动', v?.coldStart?.passed, v?.coldStart?.httpStatus ? 'HTTP ' + v.coldStart.httpStatus : '等待记录'],
    ['接口复验', v?.http?.ok, v?.http ? v.http.passed + ' 条通过，' + v.http.failed + ' 条失败' : '等待记录'],
    ['端到端复验', v?.browserSuite?.ok, v?.browserSuite ? v.browserSuite.passed + ' 条通过，' + v.browserSuite.failed + ' 条失败' : '等待记录'],
    ['源码完整', v?.sourceUnchanged, '复验前后比对'],
    ['环境清理', v?.terminationConfirmed, '进程退出'],
  ];
  const file = run.artifacts?.find(a => a.name === 'integration-report.md' || a.name === 'integration-test-report.md');
  return <section data-testid="release-evidence">
    <div className="tf-heading-line"><h3>交付检查</h3>
      {file && <button type="button" className="st-btn st-btn-ghost" onClick={() => openDocument(file.name)}>查看集成报告</button>}
    </div>
    <ul className="tf-verification">{rows.map(([label, ok, detail]) => {
      const Icon = ok == null ? CircleDashed : ok ? CheckCircle2 : XCircle;
      return <li className={ok == null ? 'is-idle' : ok ? 'is-ok' : 'is-bad'} key={label}>
        <Icon size={17} aria-label={ok == null ? '无结果' : ok ? '通过' : '未通过'} />
        <b>{label}</b><small>{detail}</small>
      </li>;
    })}</ul>
    {report?.exitEvaluations?.filter(e => !e.passed).map((e, i) => <p className="tf-warning" key={i}>{e.criterion}</p>)}
    {v?.error && <pre className="tf-failure">{v.error}</pre>}
    {ad?.delivery && <details className="tf-fold"><summary>候选提交与归档指纹</summary>
      <p>提交　{ad.delivery.candidateCommit}</p><p>源码哈希　{ad.delivery.sourceHash}</p>
      <p>ZIP 哈希　{ad.delivery.sha256}</p><p>复验对象　{v?.archiveHash || '暂无记录'}</p>
    </details>}
  </section>;
}
