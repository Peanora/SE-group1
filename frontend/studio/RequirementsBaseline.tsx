import { useState } from 'react';
import { ArrowRight, BookOpenCheck, ChevronRight, Download, GitCompareArrows } from 'lucide-react';
import { specJson, toRequirementsSpec } from '../../lib/agentic/spec/requirements.mjs';
import { DesignPreview, download } from './DesignPreview';
import { EvidenceComparison, EvidenceStatusBadge } from './EvidenceComparison';
import { baselineState } from './dag/flow-model';
import { formatEvidenceSummaryParts, sortScopeForReview, summarizeEvidenceAudit } from './meeting-evidence';
import type { AutomaticDeliveryStatus, MeetingPrd, RunRecord } from './types';

type Props = {
  run: RunRecord;
  ad: AutomaticDeliveryStatus | null;
  baseline: ReturnType<typeof baselineState>;
  select: (id: string) => void;
};

function readSource({ file, prd, round, hash, audit }: Props['baseline']) {
  if (file?.content) {
    try {
      const data = JSON.parse(file.content);
      if (data?.schema !== 'taskflow.srs.v1' || !Array.isArray(data.functional) ||
        (hash && data.source?.prdHash !== hash) || (prd && data.source?.round !== round)) return null;
      return data;
    } catch { return null; }
  }
  return prd ? toRequirementsSpec({ prd, round, prdHash: hash, mode: audit?.mode }) : null;
}

function QualityAndScope({ prd }: { prd: MeetingPrd }) {
  return <>
    <details className="tf-fold"><summary>验收标准（{prd.acceptanceCriteria?.length ?? 0}）</summary>
      {prd.acceptanceCriteria?.map(c => <section key={c.id}><b>{c.id}</b>
        <p>前提　{c.given}<br />操作　{c.when}<br />预期　{c.then}</p></section>)}
    </details>
    <details className="tf-fold"><summary>非功能需求（{prd.nonFunctionalRequirements?.length ?? 0}）</summary>
      {prd.nonFunctionalRequirements?.map(c => <section key={c.id}><b>{c.id}　{c.category}</b><p>{c.requirement}</p><small>{c.metric}</small></section>)}
    </details>
    <details className="tf-fold"><summary>用户场景（{prd.scenarios?.length ?? 0}）</summary>
      {prd.scenarios?.map(c => <section key={c.id}><b>{c.id}　{c.title}</b><p>{[c.context, ...c.steps, c.expectedOutcome].filter(Boolean).join(' → ')}</p>
        <small>{c.relatedPrdIds.join('、')}</small></section>)}
    </details>
    {!!prd.outOfScope?.length && <details className="tf-fold"><summary>不在本轮范围（{prd.outOfScope.length}）</summary>
      {prd.outOfScope.map((c, i) => <p key={i}>{c}</p>)}
    </details>}
    {!!prd.openIssues?.length && <details className="tf-fold"><summary>待澄清（{prd.openIssues.length}）</summary>
      {prd.openIssues.map(c => <section key={c.id}><b>{c.title}</b><p>{c.detail}</p></section>)}
    </details>}
  </>;
}

export function RequirementsBaseline({ run, ad, baseline, select }: Props) {
  const [preview, showPreview] = useState(false);
  const [unmapped, setUnmapped] = useState(false);
  const [onlyEvidenceIssues, setOnlyEvidenceIssues] = useState(false);
  const { status, label, file, hash, round, audit } = baseline;
  const source = readSource(baseline);
  const prd: MeetingPrd | null = baseline.prd ?? (source && {
    inScope: source.functional, executiveSummary: source.summary, scenarios: source.scenarios,
    nonFunctionalRequirements: source.quality, acceptanceCriteria: source.acceptance,
    outOfScope: source.exclusions, openIssues: source.openIssues,
  });
  const docLink = '/api/projects/' + encodeURIComponent(run.projectId) + '/runs/' + encodeURIComponent(run.id) + '/artifacts/prd.md?download=1';
  const recorded = run.artifacts?.find(f => f.name === 'design-base.json');
  const designInput = (ad?.nodeTraces ?? run.nodeTraces)?.spec?.inputContext;
  const spec = ad?.spec ?? run.spec;
  const sameRevision = (!file?.sha256 || !designInput?.srsHash || file.sha256 === designInput.srsHash)
    && (!hash || !designInput?.prdHash || designInput.prdHash === hash)
    && (!recorded?.sha256 || !spec?.designBasis?.sha256 || recorded.sha256 === spec.designBasis.sha256);
  const fromSource = audit?.mode === 'source';
  const scopeItems = prd?.inScope ?? [];
  const summary = summarizeEvidenceAudit(scopeItems, audit);
  const summaryParts = formatEvidenceSummaryParts(summary);
  const entries = sortScopeForReview(scopeItems, audit, audit?.consensusVotes ?? []).map(({ item, evidence }) => ({
    item,
    evidence,
    links: sameRevision ? spec?.requirements?.filter(r => r.prdId === item.id) ?? [] : [],
  }));
  const gaps = entries.filter(r => !r.links.length);
  const visibleEntries = entries.filter(entry => (
    (!unmapped || !entry.links.length)
    && (!onlyEvidenceIssues || entry.evidence.isIssue)
  ));
  const hasDesign = !!spec?.requirements?.length;
  const waiting = status === 'awaiting_approval';
  return <div className="tf-inspector-body tf-baseline" data-testid="requirements-baseline">
    <header className="tf-heading-line tf-node-title">
      <div><h2>需求规格</h2><span className={'tf-state is-' + status}>{label}</span>
        {source && <small title={hash ?? undefined}>第 {source.source?.round ?? round} 轮{hash && '　' + hash.slice(0, 12)}</small>}
      </div>
      <div><button type="button" className="tf-link" onClick={() => select('meeting')}>{waiting ? '回到会议确认或修订' : '追溯需求会议'}</button>
        {hasDesign && <button type="button" className="tf-link" onClick={() => select('spec')}>查看设计规格<ArrowRight size={14} /></button>}</div>
    </header>
    {!source || !prd || status === 'running' || status === 'skipped' ?
      <p className="tf-node-summary">{status === 'skipped' ? '本轮跳过了需求会议，设计直接读取原始需求。' :
        status === 'running' ? '本轮需求正在整理，完成后可以查看对应版本。' :
        file && !source ? '需求规格文件与本轮记录不匹配，请核对版本。' : '本轮尚无需求规格。原文登记或需求会议完成后可在这里查看。'}</p> :
      <>
        <section className="tf-derive-bar">
          <div><b><BookOpenCheck size={16} /> 需求规格 <ArrowRight size={13} /> 逻辑设计</b>
            <small>{!file ? '根据历史会议记录还原。' : waiting ? '待确认版本，仅供预览。' : '使用本轮 srs.json。'}本地转换，无需模型。</small>
          </div>
          <div className="st-btn-row">
            {run.artifacts?.some(f => f.name === 'prd.md') && <a className="tf-link" href={docLink} download="prd.md">PRD 原文</a>}
            <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => download('srs.json', file?.content ?? specJson(source))}><Download size={14} /> srs.json</button>
            <button type="button" className="st-btn st-btn-primary st-btn-sm" data-testid="derive-design" onClick={() => showPreview(!preview)} aria-expanded={preview}>
              <GitCompareArrows size={15} />{preview ? '返回需求规格' : '生成设计规格'}</button>
          </div>
        </section>
        {preview ? <DesignPreview source={source} recorded={recorded?.content} presentationSpec={spec?.presentationSpec} /> : <>
          <div className="tf-heading-line tf-srs-summary">
            <h3>功能需求（{entries.length}）</h3>
            <div className="tf-spec-filter-row">
              {summary.issueTotal > 0 && (
                <button type="button" className="tf-link" aria-pressed={onlyEvidenceIssues} onClick={() => setOnlyEvidenceIssues(v => !v)}>
                  {onlyEvidenceIssues ? '查看全部证据状态' : `仅看证据待核对 ${summary.issueTotal} 项`}
                </button>
              )}
              {hasDesign && <button type="button" className="tf-link" disabled={!unmapped && !gaps.length} aria-pressed={unmapped} onClick={() => setUnmapped(!unmapped)}>
                {unmapped ? '查看全部' : gaps.length ? '仅看未关联设计的 ' + gaps.length + ' 项' : '全部已关联设计条款'}</button>}
            </div>
          </div>
          {prd.executiveSummary && <p>{prd.executiveSummary}</p>}
          {summary.issueTotal > 0 ? (
            <div className={`tf-ev-banner${summary.conflicted > 0 ? ' is-conflict' : ''}`} data-testid="baseline-evidence-banner">
              <strong>{summary.conflicted > 0 ? '存在原文冲突条款（已优先排前）' : '存在待人工核对的原文证据'}</strong>
              <span>{summaryParts.join(' · ')}</span>
              <small>核验仅依据实际引用原文，算法匹配不等于人工已确认。</small>
            </div>
          ) : entries.length > 0 && summary.legacyTotal === entries.length && !fromSource ? (
            <div className="tf-ev-banner is-legacy" data-testid="baseline-evidence-banner">
              <strong>历史基线未保存语义核验字段</strong>
              <span>{summaryParts.join(' · ')}</span>
              <small>缺少字段或旧版编号检查不表示人工已确认。</small>
            </div>
          ) : null}
          {!sameRevision && <p role="alert" className="tf-gap-note">设计使用了其他版本的需求，本页不展示跨版本关联。</p>}
          <div className="tf-spec-list">{visibleEntries.map(({ item, evidence, links }) =>
            <details key={item.id} open={evidence.isConflict || onlyEvidenceIssues || undefined} className="tf-spec-row" data-prd-id={item.id} data-evidence-status={evidence.bucket}>
              <summary><ChevronRight size={14} /><code>{item.id}</code><strong>{item.title}</strong>
                <span className="tf-spec-meta">
                  {item.priority && <span className="tf-priority">{item.priority}</span>}
                  <EvidenceStatusBadge evidence={evidence} compact />
                </span>
                <small>{links.length ? links.map(r => r.id).join('、') : hasDesign ? '待核对' : '待设计'}</small>
              </summary>
              <article><p>{item.requirement}</p>
                <EvidenceComparison item={item} evidence={evidence} fromSource={fromSource} />
                {evidence.isIssue && waiting && (
                  <p><button type="button" className="tf-link" onClick={() => select('meeting')}>前往需求会议核对并裁决</button></p>
                )}
                {links.map(link => <p key={link.id}><b>{link.id}　{link.title}</b><br />{link.description}</p>)}
              </article>
            </details>)}</div>
          <QualityAndScope prd={prd} />
        </>}
      </>}
  </div>;
}
