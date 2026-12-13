import { AlertTriangle, FileText, PencilLine, Scale } from 'lucide-react';
import type { MeetingPrdItem } from './types';
import type { ResolvedItemEvidence } from './meeting-evidence';
import './meeting-evidence.css';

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
