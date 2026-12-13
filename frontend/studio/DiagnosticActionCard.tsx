import { useState } from 'react';
import { AlertOctagon, ChevronDown, ChevronRight, RefreshCw, ShieldAlert } from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { stageName } from './ExecutionFlowChart';
import type { AutomaticDeliveryStatus, DiagnosticItem, RunRecord } from './types';

export function deriveDiagnostics(run: RunRecord, ad: AutomaticDeliveryStatus | null): DiagnosticItem[] {
  const fromSummary = run.deliverySummary?.diagnostics ?? ad?.deliverySummary?.diagnostics;
  if (Array.isArray(fromSummary) && fromSummary.length > 0) return fromSummary;

  const status = ad?.status ?? run.automaticDelivery?.status ?? run.status;
  if (!['failed', 'stopped', 'interrupted'].includes(status)) return [];

  const traces = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {});
  const failedTraces = traces.filter(t => t.status === 'failed');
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

function DiagnosticRow({
  item,
  canRetry,
  busy,
  onRetryNode,
  onInspectStage,
}: {
  item: DiagnosticItem;
  canRetry: boolean;
  busy: boolean;
  onRetryNode?: (nodeId: string, feedback: string) => Promise<void>;
  onInspectStage?: (stageId: string) => void;
}) {
  const [retryOpen, setRetryOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const isWarning = item.severity === 'warning';
  const retryLabel = stageName(item.recommendedRetryNode);
  const archiveOnly = item.recommendedRetryNode === 'release';

  return (
    <article className={`tf-diag-item${isWarning ? ' is-warn' : ''}`} data-testid={`diagnostic-item-${item.id}`}>
      <div className="tf-diag-item-head">
        <span className={`tf-diag-sev${isWarning ? ' is-warn' : ''}`}>
          {isWarning ? '提示' : '阻塞'}
        </span>
        <code className="tf-diag-id">{item.id}</code>
        <span className="tf-diag-stage">{stageName(item.stageId)}</span>
        <strong className="tf-diag-title">{safeTrace(item.title)}</strong>
        <div className="tf-diag-actions">
          {onInspectStage && (
            <button type="button" className="tf-link" onClick={() => onInspectStage(item.stageId)}>
              定位节点
            </button>
          )}
          {canRetry && onRetryNode && (
            <button
              type="button"
              className="st-btn st-btn-sm st-btn-ghost"
              disabled={busy}
              onClick={() => setRetryOpen(v => !v)}
            >
              <RefreshCw size={13} /> 从「{retryLabel}」重试
            </button>
          )}
        </div>
      </div>

      <div className="tf-diag-compare">
        <div className="tf-diag-cell">
          <span>预期结果</span>
          <p>{safeTrace(item.expected)}</p>
        </div>
        <div className="tf-diag-cell is-actual">
          <span>实际观测</span>
          <p>{safeTrace(item.actual)}</p>
        </div>
      </div>

      {item.evidenceSnippet && (
        <details className="tf-diag-evidence">
          <summary>
            <ChevronRight size={13} className="tf-diag-chev-closed" />
            <ChevronDown size={13} className="tf-diag-chev-open" />
            查看原始失败片段
          </summary>
          <pre>{safeTrace(item.evidenceSnippet)}</pre>
        </details>
      )}

      {retryOpen && onRetryNode && (
        <form
          className="tf-diag-retry-box"
          onSubmit={e => {
            e.preventDefault();
            void onRetryNode(item.recommendedRetryNode, feedback.trim()).then(() => {
              setRetryOpen(false);
              setFeedback('');
            }).catch(() => {});
          }}
        >
          <div className="tf-diag-blast">
            <span>重跑起点：<strong>{retryLabel}</strong></span>
            {item.blastRadius.length > 0 && (
              <span>影响下游：{item.blastRadius.map(stageName).join(' → ')}</span>
            )}
          </div>
          {!archiveOnly && (
            <textarea
              rows={2}
              maxLength={4000}
              value={feedback}
              onChange={e => setFeedback(e.target.value)}
              placeholder={`补充给「${retryLabel}」的修复说明（可选）`}
            />
          )}
          <div className="st-btn-row">
            <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => setRetryOpen(false)}>取消</button>
            <button type="submit" className="st-btn st-btn-sm st-btn-primary" disabled={busy}>
              {archiveOnly ? '重新打包并复验' : '确认重跑并授权用量'}
            </button>
          </div>
        </form>
      )}
    </article>
  );
}

export function DiagnosticActionCard({
  run,
  automatic,
  busy,
  onRetryNode,
  onInspectStage,
}: {
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  onRetryNode?: (nodeId: string, feedback: string) => Promise<void>;
  onInspectStage?: (stageId: string) => void;
}) {
  const ad = automatic ?? run.automaticDelivery ?? null;
  const diagnostics = deriveDiagnostics(run, ad);
  if (!diagnostics.length) return null;

  const status = ad?.status ?? run.status;
  const isStopped = status === 'stopped';
  const canRetry = ['failed', 'paused', 'interrupted', 'interrupted_recoverable', 'stopped'].includes(status)
    && (ad?.engine === 'agentic' || run.executionMode === 'brownfield');

  return (
    <section
      className={`tf-diag-card${isStopped ? ' is-warn' : ''}`}
      data-testid="diagnostic-action-card"
      aria-label="阻塞诊断与修复建议"
    >
      <header className="tf-diag-head">
        <div className="tf-diag-head-left">
          {isStopped ? <ShieldAlert size={18} /> : <AlertOctagon size={18} />}
          <div>
            <h3>{isStopped ? '运行已停止 · 可从检查点恢复或重试' : `阻塞诊断（${diagnostics.length} 项）`}</h3>
            <p>{safeTrace(run.deliverySummary?.headline || ad?.error || '请查看下方预期与实测差异，定位问题并选择语义重跑起点。')}</p>
          </div>
        </div>
      </header>
      <div className="tf-diag-list">
        {diagnostics.map(item => (
          <DiagnosticRow
            key={item.id}
            item={item}
            canRetry={canRetry}
            busy={busy}
            onRetryNode={onRetryNode}
            onInspectStage={onInspectStage}
          />
        ))}
      </div>
    </section>
  );
}
