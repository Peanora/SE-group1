import { useState } from 'react';
import { ArrowRight, Check, ChevronRight, CircleAlert, FileText, History, MessagesSquare, RotateCcw } from 'lucide-react';
import { formatTime, renderMarkdownHtml } from './api';
import type { ConsensusVote, MeetingAuditInfo, PrdApprovalState, SeatProposal } from './types';

const people = { product_manager: '产品经理', architect: '架构师', qa_engineer: '测试负责人' } as Record<string, string>;
const voteText: Record<string, string> = { agree: '同意', reserve: '有保留', oppose: '反对', not_provided: '未投票' };
const nameOf = (id?: string) => id ? (people[id] || id) : '未记录';
type Props = {
  audit: MeetingAuditInfo;
  prdContent?: string;
  comment: string;
  setComment: (value: string) => void;
  approval?: PrdApprovalState | null;
  waiting: boolean;
  busy: boolean;
  openDocument: (name: string) => void;
  onDecision?: (action: 'approve' | 'revise', text?: string) => Promise<void>;
};

function SourceLinks({ audit, ids }: { audit: MeetingAuditInfo; ids?: string[] }) {
  if (!ids?.length) return null;
  return <div className="tf-source-links">
    {ids.map(id => <details key={id}>
      <summary><FileText size={13} />{id}</summary>
      <blockquote>{audit.sourceSegments?.find(s => s.id === id)?.text || '这轮记录未保存该段原文。'}</blockquote>
    </details>)}
  </div>;
}

function Ballots({ vote }: { vote: ConsensusVote }) {
  return <ul className="tf-ballots">
    {Object.keys(people).map(id => <li key={id}>
      <b>{nameOf(id)}</b>
      <span className={'tf-vote is-' + vote.votes?.[id]}>{voteText[vote.votes?.[id]] ?? '未投票'}</span>
      <span>{vote.reasons?.[id]}</span>
    </li>)}
  </ul>;
}

function Seat({ seat, audit }: { seat: SeatProposal; audit: MeetingAuditInfo }) {
  return <details className="tf-seat" tabIndex={-1} id={'meeting-seat-' + seat.seatId} data-testid={'meeting-seat-' + seat.seatId}>
    <summary>
      <span className={'tf-avatar is-' + seat.seatId}>{nameOf(seat.seatId).slice(0, 1)}</span>
      <span><b>{nameOf(seat.seatId)}</b><small>{seat.proposals?.length || 0} 项提案</small></span>
      <span className="tf-position">{seat.stanceSummary || seat.title}</span><ChevronRight size={16} />
    </summary>
    <div className="tf-inset">
      {seat.stanceSummary && <p>{seat.stanceSummary}</p>}
      {seat.proposals?.map((p, i) => <section key={i}>
        <b>{p.topic}</b><p>{p.detail}</p>
        {p.sourceBasis && <small>{p.sourceBasis}</small>}<SourceLinks audit={audit} ids={p.sourceIds} />
      </section>)}
      {seat.risksAndQuestions?.map((r, i) => <p key={i}><b>风险</b>　{r.issue} {r.recommendation}</p>)}
      {!!seat.nonGoals?.length && <p>建议排除的范围　{seat.nonGoals.join('、')}</p>}
    </div>
  </details>;
}

function Decision({ approval, audit, onDecision, busy, waiting, openDocument, comment, setComment }: Props) {
  const [error, setError] = useState('');
  const round = approval?.round ?? audit.round ?? 1;
  const canRevise = !approval || approval.revisionCount < approval.maxRevisions;
  const opposed = audit.consensusVotes?.some(v => v.hasOpposition);
  const decide = async (action: 'approve' | 'revise') => {
    const text = comment.trim();
    if (action === 'revise' && !text) return setError('请写明本轮需要修改的内容。');
    if (action === 'approve' && opposed && !text) return setError('仍有反对票，请说明如何处理分歧。');
    try {
      await onDecision?.(action, text);
      setComment('');
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '未提交，请检查本轮状态。');
    }
  };
  return <aside className="tf-decision" id="meeting-resolution" tabIndex={-1}>
    {waiting && onDecision ? <div data-testid="prd-approval-gate" aria-label="确认需求范围">
      <div className="tf-heading-line"><h3>确认本轮需求</h3><span className="tf-state is-waiting">第 {round} 轮</span></div>
      <p>确认后，设计规格将以这份 PRD 为依据。</p>
      {audit.blockers?.map(reason => <p key={reason} className="tf-warning">{reason}</p>)}
      <label htmlFor="tf-decision-note">{opposed ? '分歧处理意见' : '备注或修订意见'}</label>
      <textarea id="tf-decision-note" data-testid="prd-approval-feedback" rows={4} maxLength={4000}
        value={comment} disabled={busy} onChange={e => { setComment(e.target.value); setError(''); }}
        placeholder={opposed ? '请写明采纳或拒绝的理由' : '需要修订时，请说明要改哪一条'} />
      {error && <p className="st-error-inline" role="alert" data-testid="prd-approval-error">{error}</p>}
      <button type="button" className="st-btn st-btn-primary" data-testid="prd-approve-btn" disabled={busy || !audit.prd?.inScope?.length}
        onClick={() => void decide('approve')}><Check size={16} />批准，进入设计</button>
      <button type="button" className="st-btn st-btn-ghost" data-testid="prd-revise-btn" disabled={busy || !canRevise}
        onClick={() => void decide('revise')}><RotateCcw size={14} />重新讨论</button>
      {approval && <small>已修订 {approval.revisionCount} / {approval.maxRevisions} 轮{!canRevise && '，本次修订次数已用完'}</small>}
    </div> : <div>
      {approval?.status === 'approved' ? <div data-testid="prd-approved-badge">
        <h3><Check size={17} />第 {round} 轮已批准</h3>
        <p>{approval.approvedBy || '需求负责人'}　{approval.approvedAt && formatTime(approval.approvedAt)}</p>
        {approval.note && <blockquote>{approval.note}</blockquote>}
      </div> : <h3>{audit.mode === 'source' ? '原文基线' : '本轮材料'}</h3>}
      <p>{audit.prd?.acceptanceCriteria?.length ?? 0} 条验收标准，{audit.prd?.nonFunctionalRequirements?.length ?? 0} 条非功能要求</p>
    </div>}
    <div className="tf-decision-links">
      <button type="button" onClick={() => openDocument('prd.md')}><FileText size={15} />完整需求文档（PRD）</button>
      <button type="button" onClick={() => openDocument('meeting-minutes.md')}><MessagesSquare size={15} />{audit.mode === 'source' ? '来源记录' : '会议纪要'}</button>
      {(approval?.prdHash || audit.baseline?.sha256) && <small title={approval?.prdHash || audit.baseline?.sha256}>基线指纹　{(approval?.prdHash || audit.baseline?.sha256)?.slice(0, 12)}</small>}
    </div>
    {!!approval?.history?.length && <details className="tf-history">
      <summary><History size={15} />修订与批准记录（{approval.history.length}）</summary>
      {[...approval.history].reverse().map((h, i) => <p key={i}>
        <b>第 {h.round} 轮　{h.action === 'approve' ? '批准' : '修订'}</b>
        <small>{formatTime(h.at)}　{h.prdHash?.slice(0, 10)}</small>{h.feedback || h.note}
      </p>)}
    </details>}
  </aside>;
}

function jump(id: string) {
  const target = document.getElementById(id);
  if (!target) return;
  if (target instanceof HTMLDetailsElement) target.open = true;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start', inline: 'nearest' });
}

export function MeetingRoom(props: Props) {
  const { audit } = props;
  const { prd, proposals = [], sourceSegments = [], consensusVotes = [], critiques = [], evidenceAudit } = audit;
  const scope = prd?.inScope ?? [];
  const [focus, setFocus] = useState(false);
  const disputed = new Set(consensusVotes.filter(v => v.hasOpposition || v.reserveCount > 0).map(v => v.prdId));
  const hasNotes = scope.some(item => disputed.has(item.id));
  const visibleScope = focus && hasNotes ? scope.filter(item => disputed.has(item.id)) : scope;
  const objections = consensusVotes.filter(v => v.hasOpposition).length;
  const unanimous = consensusVotes.filter(v => v.agreeCount === 3).length;
  const fromSource = audit.mode === 'source';
  return <div className="tf-meeting-grid" data-testid="meeting-room">
    <div className="tf-debate" id="meeting-conclusions" tabIndex={-1}>
      <nav className="tf-discussion-links" aria-label="会议导览">
        {!fromSource && <>
          {proposals.length > 0 && <span className="tf-people">
            {proposals.map(seat => <button type="button" key={seat.seatId}
              aria-label={'查看' + nameOf(seat.seatId) + '的提案'}
              title={nameOf(seat.seatId) + ' · ' + seat.proposals.length + ' 项提案'}
              onClick={() => jump('meeting-seat-' + seat.seatId)}>
              <span aria-hidden="true" className={'tf-avatar is-' + seat.seatId}>{nameOf(seat.seatId).slice(0, 1)}</span>
              {nameOf(seat.seatId)}
            </button>)}
          </span>}
          {audit.enableCrossCritique !== false && <button type="button" onClick={() => jump('meeting-discussion')}>{critiques.length} 条质疑</button>}
        </>}
        {!!prd?.decisions?.length && <button type="button" onClick={() => jump('meeting-decisions')}>{prd.decisions.length} 项决策</button>}
        {props.waiting && <button type="button" className="tf-jump-approval" onClick={() => jump('meeting-resolution')}>去确认<ArrowRight size={13} /></button>}
      </nav>
      <div className="tf-heading-line"><h3>{fromSource ? '原文范围' : '会议结论'}</h3>
        <small>{scope.length} 条需求，{scope.filter(s => s.priority === 'P0').length} 条 P0</small></div>
      {prd?.executiveSummary && <p className="tf-summary">{prd.executiveSummary}</p>}
      {objections > 0 && <p className="tf-warning"><CircleAlert size={16} />{objections} 条需求仍有反对意见。请展开对应条款查看理由。</p>}
      {!fromSource && hasNotes && <div className="tf-vote-filter" role="group" aria-label="按表决意见筛选">
        <button type="button" aria-pressed={!focus} onClick={() => setFocus(false)}>全部需求 {scope.length}</button>
        <button type="button" aria-pressed={focus} onClick={() => setFocus(true)}>有保留或反对 {disputed.size}</button>
      </div>}
      {scope.length > 0 && <div className="tf-scope" data-testid="meeting-scope">
        {visibleScope.map(item => {
          const vote = consensusVotes.find(v => v.prdId === item.id);
          return <details key={item.id} open={focus || vote?.hasOpposition || undefined} className="tf-scope-row">
            <summary><ChevronRight size={15} /><span className="tf-priority">{item.priority || '—'}</span>
              <span><b>{item.title}</b><small>{item.id}</small></span>
              {!fromSource && <span className={'tf-vote ' + (vote?.hasOpposition ? 'is-oppose' : vote?.reserveCount ? 'is-reserve' : vote?.agreeCount === 3 ? 'is-agree' : '')}>
                {vote?.hasOpposition ? vote.opposeCount + ' 票反对' : vote?.reserveCount ? vote.reserveCount + ' 票保留' :
                  vote && vote.agreeCount ? vote.agreeCount + '/3 同意' : '未投票'}</span>}
            </summary>
            <div className="tf-inset"><p>{item.requirement}</p>
              {vote && <Ballots vote={vote} />}
              <small>{item.sourceBasis}{item.evidenceVerified === false && '（来源未核实）'}</small>
              <SourceLinks audit={audit} ids={item.sourceIds} />
            </div>
          </details>;
        })}
      </div>}
      {!fromSource && <section id="meeting-discussion" tabIndex={-1} data-testid="meeting-critique-audit-card" className="tf-discussion">
        <div className="tf-heading-line"><h3>三席交叉质疑</h3>
          <small>{audit.enableCrossCritique === false ? '本次未启用' : critiques.length + ' 条质疑'}{consensusVotes.length > 0 && '，' + unanimous + ' 项全票同意'}</small>
        </div>
        {critiques.map((c, i) => <details key={i} className="tf-critique">
          <summary>
            <span><b>{nameOf(c.fromRole || c.fromSeat)}</b><ArrowRight size={14} />{nameOf(c.targetRole || c.targetSeat)}</span>
            <span>{c.issue || c.challenge || c.topic || '未记录质疑内容'}</span>
            <ChevronRight size={15} />
          </summary>
          <div className="tf-inset"><b>建议处理方式</b><p>{c.resolution || '尚未记录处理结果。'}</p>
            <SourceLinks audit={audit} ids={c.sourceIds} /></div>
        </details>)}
        {!critiques.length && <p>没有记录到交叉质疑。</p>}
        <div className="tf-heading-line"><h3 id="meeting-proposals" tabIndex={-1}>各方提案</h3><small>{proposals.length} 席发言</small></div>
        {proposals.map(s => <Seat key={s.seatId} seat={s} audit={audit} />)}
        {!proposals.length && <p>本轮没有保存分席提案，可查看会议纪要。</p>}
        <details className="tf-fold"><summary>原文分段 {evidenceAudit?.totalSegments ?? sourceSegments.length}　有效引用 {evidenceAudit?.validCitations ?? 0}　已移除 {evidenceAudit?.invalidCitationsRemoved ?? 0}</summary>
          {evidenceAudit?.warnings?.map((w, i) => <p key={i}>{w}</p>)}
          {sourceSegments.map(s => <blockquote key={s.id}><b>{s.id}</b>　{s.text}</blockquote>)}
        </details>
      </section>}
      {!!prd?.openIssues?.length && <details className="tf-fold"><summary>待解决问题（{prd.openIssues.length}）</summary>
        {prd.openIssues.map(o => <p key={o.id}><b>{o.title}</b>　{o.detail}</p>)}
      </details>}
      {!!prd?.decisions?.length && <details id="meeting-decisions" tabIndex={-1} className="tf-fold"><summary>决策与理由（{prd.decisions.length}）</summary>
        {prd.decisions.map((d, i) => <section key={i}><b>{d.topic}</b><p>{d.resolution}</p><small>{d.rationale}</small></section>)}
      </details>}
      {!!prd?.acceptanceCriteria?.length && <details className="tf-fold"><summary>验收标准（{prd.acceptanceCriteria.length}）</summary>
        {prd.acceptanceCriteria.map(c => <p key={c.id}><b>{c.id}</b>　{[c.given, c.when, c.then].filter(Boolean).join('，')}</p>)}
      </details>}
      {!!prd?.outOfScope?.length && <details className="tf-fold"><summary>排除范围（{prd.outOfScope.length}）</summary>
        {prd.outOfScope.map((text, i) => <p key={i}>{text}</p>)}
      </details>}
      {props.prdContent ? <details className="tf-fold" data-testid="inspector-artifacts-pane">
        <summary>本轮 PRD 全文</summary>
        <article className="st-md tf-document" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(props.prdContent) }} />
      </details> : prd?.nabcd && <details className="tf-fold"><summary>NABCD 分析</summary>
        {Object.entries({ need: '需求', approach: '方案', benefit: '收益', competitors: '替代方案', delivery: '交付' } as const)
          .map(([key, label]) => <p key={key}><b>{label}</b>　{prd.nabcd?.[key as keyof typeof prd.nabcd] || '未提供'}</p>)}
      </details>}
      <button type="button" className="tf-link tf-back-top" onClick={() => jump('meeting-conclusions')}>回到会议结论 ↑</button>
    </div>
    <Decision {...props} />
  </div>;
}
