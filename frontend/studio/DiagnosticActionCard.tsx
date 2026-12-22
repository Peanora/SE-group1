import { useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
} from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { stageName } from './ExecutionFlowChart';
import { analyzeRunDiagnosis } from './failure-diagnosis';
import './failure-diagnosis.css';
import type { AutomaticDeliveryStatus, DiagnosticItem, RunRecord } from './types';

export function deriveDiagnostics(run: RunRecord, ad: AutomaticDeliveryStatus | null): DiagnosticItem[] {
  const fromSummary = run.deliverySummary?.diagnostics ?? ad?.deliverySummary?.diagnostics;
  if (Array.isArray(fromSummary) && fromSummary.length > 0) return fromSummary;

  const status = ad?.status ?? run.automaticDelivery?.status ?? run.status;
  if (!['failed', 'stopped', 'interrupted'].includes(status)) return [];

  const failedTraces = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {}).filter(t => t.status === 'failed');
  if (failedTraces.length > 0) {
    return failedTraces.map((trace, i) => ({
      id: `DIAG-${String(i + 1).padStart(2, '0')}`,
      severity: 'blocking',
      stageId: trace.nodeId,
      attribution: 'stage_failure',
      title: `${stageName(trace.nodeId)}未通过`,
      expected: `节点「${stageName(trace.nodeId)}」通过验证并满足准出条件`,
      actual: safeTrace(trace.summary || ad?.error || '执行失败'),
      evidenceSnippet: safeTrace(trace.logs?.filter(l => l.level === 'error').slice(-2).map(l => l.message).join('\n') || ''),
      recommendedRetryNode: trace.nodeId,
      blastRadius: [],
    }));
  }

  return [{
    id: 'DIAG-01',
    severity: status === 'stopped' ? 'warning' : 'blocking',
    stageId: ad?.phase || run.currentNodeId || 'coding',
    attribution: status === 'stopped' ? 'operator_cancelled' : 'runtime_error',
    title: status === 'stopped' ? '交付运行已由人工停止' : '交付流程中断未通过',
    expected: '全部验收门禁通过并封存交付产物',
    actual: safeTrace(ad?.error || `运行终止状态：${status}`),
    recommendedRetryNode: 'coding',
    blastRadius: ['api_test', 'e2e_test', 'review', 'release'],
  }];
}

function FoldSummary({ label }: { label: string }) {
  return (
    <summary>
      <ChevronRight size={13} className="tfd-chev-closed" aria-hidden="true" />
      <ChevronDown size={13} className="tfd-chev-open" aria-hidden="true" />
      {label}
    </summary>
  );
}

export function DiagnosticActionCard({
  run,
  automatic,
  busy,
  onRetryNode,
  onRetryArchive,
  onInspectStage,
}: {
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  onRetryNode?: (nodeId: string, feedback: string) => Promise<void>;
  onRetryArchive?: () => void;
  onInspectStage?: (stageId: string) => void;
}) {
  const [retryOpen, setRetryOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [copied, setCopied] = useState(false);

  const ad = automatic ?? run.automaticDelivery ?? null;
  const diagnostics = deriveDiagnostics(run, ad);
  const diagnosis = analyzeRunDiagnosis(run, ad, diagnostics);

  if (!diagnosis.isTerminalIssue) return null;

  const { reason, passedEvidence, reviewStep, missingEvidence, extraDiagnostics, primaryAction } = diagnosis;
  const primaryTrace = (ad?.nodeTraces ?? run.nodeTraces ?? {})[diagnosis.primaryStageId];
  const primarySnippet = safeTrace(
    diagnostics.find(d => d.stageId === diagnosis.primaryStageId)?.evidenceSnippet
    || primaryTrace?.logs?.filter(l => l.level === 'error').slice(-2).map(l => l.message).join('\n')
    || '',
  ).trim();
  const showSnippet = Boolean(primarySnippet && primarySnippet !== reason.rawError);
  const unknownUsageCalls = ad?.usage?.unknownUsageCalls ?? 0;
  const currentStepTitle = reason.kind === 'operator_cancelled'
    ? '停止说明'
    : reason.tone === 'halt'
      ? '中断说明'
      : '未通过原因';
  const hasDisclosures = Boolean(
    (reason.hasExpandableRaw && reason.rawError)
    || showSnippet
    || missingEvidence.length > 0
    || extraDiagnostics.length > 0,
  );

  const handleCopyDiagnosis = async () => {
    const lines = [
      `[Taskflow 诊断摘要] Run ${run.id}`,
      `阶段：${diagnosis.primaryStageLabel}${diagnosis.primaryRound && diagnosis.primaryRound > 1 ? `（第 ${diagnosis.primaryRound} 轮）` : ''}`,
      `状态：${reason.badge} · ${reason.headline}`,
      reason.rawError ? `原始报错：${reason.rawError}` : '',
      primarySnippet ? `日志片段：${primarySnippet}` : '',
      missingEvidence.length ? `缺失证据：${missingEvidence.join('；')}` : '',
    ].filter(Boolean).join('\n');
    try {
      await navigator.clipboard?.writeText(lines);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section
      className="tfd-panel"
      data-testid="diagnostic-action-card"
      aria-label="失败诊断与处理路径"
    >
      <header className="tfd-hero">
        <div className="tfd-hero-main">
          <div className="tfd-eyebrow">
            <span className={`tfd-badge is-${reason.tone}`}>{reason.badge}</span>
            <span className="tfd-stage-tag">
              {diagnosis.primaryStageLabel}
              {diagnosis.primaryRound && diagnosis.primaryRound > 1 ? ` · 第 ${diagnosis.primaryRound} 轮` : ''}
            </span>
          </div>
          <h3 className="tfd-title">{reason.headline}</h3>
          {primaryAction.caution ? (
            <p className="tfd-caution" data-testid="primary-action-caution" role="note">
              {primaryAction.caution}
            </p>
          ) : primaryAction.disabledReason ? (
            <p className="tfd-caution" role="note">{primaryAction.disabledReason}</p>
          ) : null}
        </div>

        <div className="tfd-hero-actions" data-testid="primary-next-action">
          {primaryAction.kind === 'retry_archive' && onRetryArchive && (
            <button
              type="button"
              className="st-btn st-btn-primary"
              data-testid="primary-retry-archive"
              disabled={busy}
              onClick={onRetryArchive}
            >
              <RefreshCw size={14} aria-hidden="true" /> {primaryAction.label}
            </button>
          )}
          {primaryAction.kind === 'retry_node' && primaryAction.nodeId && onRetryNode && (
            <button
              type="button"
              className="st-btn st-btn-primary"
              data-testid="primary-retry-open"
              aria-expanded={retryOpen}
              aria-controls="tfd-primary-retry-form"
              disabled={busy}
              onClick={() => setRetryOpen(v => !v)}
            >
              <RefreshCw size={14} aria-hidden="true" /> {primaryAction.label}
            </button>
          )}
          {onInspectStage && (
            <button
              type="button"
              className="tf-link tfd-jump"
              onClick={() => onInspectStage(diagnosis.primaryStageId)}
            >
              定位到「{diagnosis.primaryStageLabel}」 <ArrowRight size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="st-btn st-btn-sm st-btn-ghost"
            data-testid="copy-diagnosis-summary"
            onClick={() => void handleCopyDiagnosis()}
            title="复制精简故障诊断摘要，便于发群排查或提交 Issue"
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            {copied ? '已复制' : '复制诊断'}
          </button>
        </div>
      </header>

      {retryOpen && primaryAction.kind === 'retry_node' && primaryAction.nodeId && onRetryNode && (
        <form
          id="tfd-primary-retry-form"
          className="tfd-retry-form"
          data-testid="primary-retry-form"
          onKeyDown={e => { if (e.key === 'Escape') setRetryOpen(false); }}
          onSubmit={e => {
            e.preventDefault();
            if (!primaryAction.nodeId) return;
            void onRetryNode(primaryAction.nodeId, feedback.trim()).then(() => {
              setRetryOpen(false);
              setFeedback('');
            }).catch(() => {});
          }}
        >
          <div className="tfd-retry-scope">
            <span>{primaryAction.scopeHint}</span>
            {primaryAction.blastRadius.length > 0 && (
              <span>后续重算：{primaryAction.blastRadius.map(stageName).join(' → ')}</span>
            )}
          </div>
          {!primaryAction.archiveOnly && (
            <textarea
              rows={2}
              maxLength={4000}
              aria-label={`给「${stageName(primaryAction.nodeId)}」的补充说明`}
              value={feedback}
              onChange={e => setFeedback(e.target.value)}
              placeholder={`可选：补充给「${stageName(primaryAction.nodeId)}」的说明或修复要求`}
            />
          )}
          <div className="st-btn-row">
            <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => setRetryOpen(false)}>
              取消
            </button>
            <button
              type="submit"
              className="st-btn st-btn-sm st-btn-primary"
              data-testid="primary-retry-confirm"
              disabled={busy}
            >
              {primaryAction.archiveOnly ? '重新打包并复验' : '确认重跑并授权用量'}
            </button>
          </div>
        </form>
      )}

      <ol className="tfd-timeline" aria-label="本轮失败时间线">
        {passedEvidence.length > 0 && (
          <li className="tfd-step is-passed is-compact" data-testid="timeline-passed-evidence">
            <span className="tfd-dot" aria-hidden="true" />
            <div className="tfd-passed-row">
              <span className="tfd-step-label">已通过</span>
              <ul className="tfd-evidence-list">
                {passedEvidence.map(item => (
                  <li key={item.stageId}>
                    {onInspectStage ? (
                      <button
                        type="button"
                        className="tfd-evidence-chip"
                        onClick={() => onInspectStage(item.stageId)}
                      >
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>
                          <strong>{item.label}</strong>
                          {item.isHistoricalRound ? '（上轮）' : ''}
                          {' '}
                          <span className="tfd-mono-num">{item.summary}</span>
                        </span>
                      </button>
                    ) : (
                      <span className="tfd-evidence-chip">
                        <CheckCircle2 size={13} aria-hidden="true" />
                        <span>
                          <strong>{item.label}</strong>
                          {item.isHistoricalRound ? '（上轮）' : ''}
                          {' '}
                          <span className="tfd-mono-num">{item.summary}</span>
                        </span>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </li>
        )}

        {reviewStep && (
          <li className="tfd-step is-review" data-testid="timeline-review-opinion">
            <span className="tfd-dot" aria-hidden="true" />
            <div className="tfd-step-head">
              <span className="tfd-step-label">审查结论</span>
              <span className="tfd-step-sub">
                {reviewStep.isPriorRound ? `上轮 · ${reviewStep.routingLabel}` : reviewStep.routingLabel}
              </span>
              {onInspectStage && (
                <button type="button" className="tf-link" onClick={() => onInspectStage('review')}>
                  查看审查记录
                </button>
              )}
            </div>
            <div className="tfd-step-body">
              <p>{reviewStep.summary}</p>
              {reviewStep.topIssues.length > 0 && (
                <ul className="tfd-issue-list" data-testid="review-blocking-issues">
                  {reviewStep.topIssues.map((issue, idx) => (
                    <li key={idx}>{issue}</li>
                  ))}
                </ul>
              )}
              {reviewStep.advisoryIssues.length > 0 && (
                <details className="tfd-fold" data-testid="review-advisory-details">
                  <FoldSummary label={`非阻塞建议（${reviewStep.advisoryIssues.length}）`} />
                  <ul className="tfd-issue-list tfd-fold-list">
                    {reviewStep.advisoryIssues.map((issue, idx) => (
                      <li key={idx}>{issue}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          </li>
        )}

        <li
          className={`tfd-step is-current-${reason.tone}`}
          data-testid="timeline-current-interruption"
        >
          <span className="tfd-dot" aria-hidden="true" />
          <div className="tfd-step-head">
            <span className="tfd-step-label">{currentStepTitle}</span>
            <span className="tfd-step-sub">
              {diagnosis.primaryStageLabel}
              {reviewStep?.isPriorRound ? ' · 补测' : diagnosis.primaryRound ? ` · 第 ${diagnosis.primaryRound} 轮` : ''}
            </span>
          </div>
          <div className="tfd-step-body">
            <p>{reason.detail}</p>

            {reason.budgetMetrics && (
              <div className="tfd-budget-strip" data-testid="diagnosis-budget-metrics">
                {reason.budgetMetrics.unit === 'tokens' ? (
                  <>
                    <span>触发校验 <strong>{reason.budgetMetrics.used.toLocaleString()}</strong> / 上限 <strong>{reason.budgetMetrics.limit.toLocaleString()}</strong> tokens</span>
                    <span>超出 <strong>{reason.budgetMetrics.overage.toLocaleString()}</strong></span>
                    {unknownUsageCalls > 0 && (
                      <span>另有 <strong>{unknownUsageCalls}</strong> 次未知用量</span>
                    )}
                  </>
                ) : (
                  <span>模型调用上限 <strong>{reason.budgetMetrics.limit.toLocaleString()}</strong> 次</span>
                )}
              </div>
            )}

            {hasDisclosures && (
              <div className="tfd-disclosures">
                {reason.hasExpandableRaw && reason.rawError && (
                  <details className="tfd-fold" data-testid="raw-error-details">
                    <FoldSummary label="原始报错" />
                    <pre>{reason.rawError}</pre>
                  </details>
                )}

                {showSnippet && (
                  <details className="tfd-fold" data-testid="raw-snippet-details">
                    <FoldSummary label="失败日志片段" />
                    <pre>{primarySnippet}</pre>
                  </details>
                )}

                {missingEvidence.length > 0 && (
                  <details className="tfd-fold" data-testid="missing-evidence-summary">
                    <FoldSummary label={`缺失证据（${missingEvidence.length}）`} />
                    <ul className="tfd-issue-list tfd-fold-list">
                      {missingEvidence.map(item => (
                        <li key={item.id}>{item.label}</li>
                      ))}
                    </ul>
                  </details>
                )}

                {extraDiagnostics.length > 0 && (
                  <details className="tfd-fold" data-testid="extra-diagnostics-details">
                    <FoldSummary label={`诊断细节（${extraDiagnostics.length}）`} />
                    <ul className="tfd-extra-list">
                      {extraDiagnostics.map(item => (
                        <li key={item.id} className="tfd-extra-item" data-testid={`diagnostic-item-${item.id}`}>
                          <div className="tfd-extra-item-head">
                            <code className="tfd-mono-num">{item.id}</code>
                            <span className="tfd-stage-tag">{stageName(item.stageId)}</span>
                            <strong>{safeTrace(item.title)}</strong>
                            {onInspectStage && (
                              <button type="button" className="tf-link" onClick={() => onInspectStage(item.stageId)}>
                                定位节点
                              </button>
                            )}
                          </div>
                          <p>预期：{safeTrace(item.expected)}</p>
                          <p>实际：{safeTrace(item.actual)}</p>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </div>
        </li>
      </ol>
    </section>
  );
}
