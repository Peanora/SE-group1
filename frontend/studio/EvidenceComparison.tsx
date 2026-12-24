import { AlertTriangle, FileText, Film, PencilLine, Scale, ShieldAlert } from 'lucide-react';
import type {
  EvidenceLevel,
  ExperienceEvidenceEntry,
  ExperienceScenarioVerdict,
  MeetingPrdItem,
  MilestoneGateRecord,
  RevisionImpactSummary,
} from './types';
import type { ResolvedItemEvidence } from './meeting-evidence';
import './meeting-evidence.css';
import './presentation-evidence.css';

const EVIDENCE_LEVEL_META: Record<string, { label: string; cls: string }> = {
  L0_STATIC: { label: 'L0 静态检查', cls: 'is-l0' },
  L1_PROGRAMMATIC: { label: 'L1 程序测试', cls: 'is-l1' },
  L2_RENDER_CAPTURE: { label: 'L2 离屏渲染', cls: 'is-l2' },
  L3_COMPOSITED_INTERACTIVE: { label: 'L3 合成实机', cls: 'is-l3' },
  L4_HUMAN_REVIEW: { label: 'L4 人工复核', cls: 'is-l4' },
};

const VERDICT_META: Record<string, { label: string; cls: string }> = {
  pass: { label: '通过', cls: 'is-pass' },
  fail: { label: '未通过', cls: 'is-fail' },
  inconclusive: { label: '待核验', cls: 'is-inconclusive' },
  invalidated: { label: '已失效', cls: 'is-invalidated' },
};

export function ExperienceEvidenceBadge({
  level,
  verdict,
}: {
  level?: EvidenceLevel | null;
  verdict?: string;
}) {
  const levelMeta = level ? (EVIDENCE_LEVEL_META[level] ?? { label: String(level), cls: 'is-l1' }) : null;
  const verdictMeta = verdict ? (VERDICT_META[verdict] ?? { label: verdict, cls: 'is-inconclusive' }) : null;
  return (
    <span className="tf-pres-pills" data-testid="experience-evidence-badge">
      {levelMeta && <span className={`tf-pres-pill ${levelMeta.cls}`}>{levelMeta.label}</span>}
      {verdictMeta && <span className={`tf-pres-pill ${verdictMeta.cls}`}>{verdictMeta.label}</span>}
    </span>
  );
}

export function ExperienceVerdictComparison({
  verdicts = [],
  entries = [],
  impact,
  milestone,
}: {
  verdicts?: ExperienceScenarioVerdict[];
  entries?: ExperienceEvidenceEntry[];
  impact?: RevisionImpactSummary | null;
  milestone?: MilestoneGateRecord | null;
}) {
  const invalidatedIds = impact?.invalidatedEvidenceIds ?? [];
  const hasMotion = entries.some(entry =>
    (entry.artifacts ?? []).some(a => a.type === 'motion_sequence' || Number(a.frameCount || 0) > 1),
  );
  if (!verdicts.length && !entries.length && !invalidatedIds.length && !milestone) return null;

  return (
    <section className="tf-exp-card" data-testid="experience-verdict-comparison">
      <div className="tf-pres-head">
        <h4>体验证据对照与有效性核验</h4>
        <div className="tf-pres-pills">
          {hasMotion && <span className="tf-pres-pill is-l3"><Film size={12} /> 含连续帧序列</span>}
          {milestone?.humanReviewStatus && (
            <span className={`tf-pres-pill is-${milestone.humanReviewStatus === 'approved' ? 'pass' : milestone.humanReviewStatus === 'rejected' ? 'fail' : 'warn'}`}>
              M1 人工复核：{milestone.humanReviewStatus === 'approved' ? '已批准' : milestone.humanReviewStatus === 'rejected' ? '已驳回' : '待确认'}
            </span>
          )}
          {invalidatedIds.length > 0 && (
            <span className="tf-pres-pill is-invalidated">
              <ShieldAlert size={12} /> {invalidatedIds.length} 项旧证据已失效
            </span>
          )}
        </div>
      </div>

      {invalidatedIds.length > 0 && (
        <div className="tf-pres-alert" data-testid="upstream-invalidation-warning" role="alert">
          <strong>上游设计或基础决策变更，旧体验证据已作废</strong>
          <span>失效证据：{invalidatedIds.join('、')}</span>
          {!!impact?.affectedTaskIds?.length && (
            <span>受影响下游任务：{impact.affectedTaskIds.join('、')}</span>
          )}
        </div>
      )}

      {!!verdicts.length && (
        <div className="tf-pres-grid">
          {verdicts.map(item => (
            <div key={item.scenarioId} className="tf-pres-box" data-testid={`exp-verdict-${item.scenarioId}`}>
              <div className="tf-ms-row-head">
                <strong><code>{item.scenarioId}</code>{item.milestone ? ` · ${item.milestone}` : ''}</strong>
                <ExperienceEvidenceBadge level={item.highestEvidenceLevel} verdict={item.verdict} />
              </div>
              {!!item.experienceIds?.length && <small>体验编号：{item.experienceIds.join('、')}</small>}
              {!!item.captureSources?.length && <small>采集来源：{item.captureSources.join('、')}</small>}
              {!!item.missingEvidence?.length && <small>缺失证据：{item.missingEvidence.join('、')}</small>}
              {!!item.reasons?.length && (
                <ul className="tf-pres-list">
                  {item.reasons.map((reason, idx) => <li key={idx}>{reason}</li>)}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function EvidenceStatusBadge({
  evidence,
  compact = false,
}: {
  evidence: ResolvedItemEvidence;
  compact?: boolean;
}) {
  return (
    <span
      className={`tf-ev-badge is-${evidence.tone}${compact ? ' is-compact' : ''}`}
      data-evidence-status={evidence.bucket}
      title={
        evidence.bucket === 'verified'
          ? '算法按引用原文完成文本匹配，不代表人工已确认'
          : evidence.legacyNote ?? undefined
      }
    >
      {evidence.isConflict && <AlertTriangle size={12} aria-hidden="true" />}
      {evidence.label}
    </span>
  );
}

export function EvidenceComparison({
  item,
  evidence,
  fromSource = false,
  canDraftDecision = false,
  onInsertDraft,
}: {
  item: MeetingPrdItem;
  evidence: ResolvedItemEvidence;
  fromSource?: boolean;
  canDraftDecision?: boolean;
  onInsertDraft?: (mode: 'revise' | 'adjudicate', item: MeetingPrdItem, evidence: ResolvedItemEvidence) => void;
}) {
  const showDirectQuotes = evidence.isIssue || fromSource;
  const showReasons = evidence.reasons.length > 0;

  return (
    <div className="tf-ev-compare" data-testid={`evidence-compare-${item.id}`}>
      {showReasons && (
        <div
          className={`tf-ev-reasons is-${evidence.tone}`}
          role="region"
          aria-label={`${item.id} 证据核验说明`}
        >
          <div className="tf-ev-section-head">
            <span>{evidence.isConflict ? '核验发现原文冲突' : '待人工核对原因'}</span>
            {evidence.basisLabel && <small>核验参照：{evidence.basisLabel}</small>}
          </div>
          <ul className="tf-ev-reason-list">
            {evidence.reasons.map((reason, idx) => (
              <li key={`${reason.kind}-${idx}`} className={reason.isConflict ? 'is-conflict' : ''}>
                <div className="tf-ev-reason-line">
                  <span className={`tf-ev-kind ${reason.isConflict ? 'is-conflict' : ''}`}>{reason.kindLabel}</span>
                  <span>{reason.message}</span>
                </div>
                {(reason.claimClause || reason.sourceClause) && (
                  <dl className="tf-ev-clause-diff">
                    {reason.claimClause && (
                      <>
                        <dt>需求条款</dt>
                        <dd>{reason.claimClause}</dd>
                      </>
                    )}
                    {reason.sourceClause && (
                      <>
                        <dt>原文依据</dt>
                        <dd>{reason.sourceClause}</dd>
                      </>
                    )}
                  </dl>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {evidence.legacyNote && (
        <p className="tf-ev-legacy-note">{evidence.legacyNote}</p>
      )}

      <div className="tf-ev-sources">
        <div className="tf-ev-section-head">
          <span>实际引用原文</span>
          <small>
            {evidence.citedSegments.length > 0
              ? `共引用 ${evidence.citedSegments.length} 段${evidence.bucket === 'verified' && !fromSource ? ' · 算法匹配，非人工确认' : ''}`
              : '未关联有效原文编号'}
          </small>
        </div>
        {evidence.citedSegments.length === 0 ? (
          <p className="tf-ev-empty-source">本条目未引用有效的原文分段（SRC），请对照下方完整原文核验。</p>
        ) : showDirectQuotes ? (
          <div className="tf-ev-quote-list">
            {evidence.citedSegments.map(seg => (
              <blockquote key={seg.id} className="tf-ev-quote">
                <header><code>{seg.id}</code></header>
                <span>{seg.text || '这轮记录未保存该段原文。'}</span>
              </blockquote>
            ))}
          </div>
        ) : (
          <div className="tf-source-links">
            {evidence.citedSegments.map(seg => (
              <details key={seg.id}>
                <summary><FileText size={13} aria-hidden="true" />{seg.id}　查看实际引用原文</summary>
                <blockquote>{seg.text || '这轮记录未保存该段原文。'}</blockquote>
              </details>
            ))}
          </div>
        )}
      </div>

      {evidence.modelExplanation && (
        <div className="tf-ev-model-basis">
          <span className="tf-ev-model-label">
            {fromSource ? '原文摘录' : '模型来源说明（仅参考，不作核验依据）'}
          </span>
          <p>{evidence.modelExplanation}</p>
        </div>
      )}

      {canDraftDecision && onInsertDraft && (
        <div className="tf-ev-actions" role="group" aria-label={`针对 ${item.id} 填入处理意见`}>
          <button
            type="button"
            className="tf-ev-action-btn"
            data-testid={`ev-draft-revise-${item.id}`}
            onClick={() => onInsertDraft('revise', item, evidence)}
          >
            <PencilLine size={13} aria-hidden="true" />填入修订意见
          </button>
          <button
            type="button"
            className="tf-ev-action-btn"
            data-testid={`ev-draft-adjudicate-${item.id}`}
            onClick={() => onInsertDraft('adjudicate', item, evidence)}
          >
            <Scale size={13} aria-hidden="true" />填入人工裁决
          </button>
        </div>
      )}
    </div>
  );
}
