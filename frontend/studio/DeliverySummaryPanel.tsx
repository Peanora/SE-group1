import { useMemo, useState } from 'react';
import { CheckCircle2, Clock, Cpu, Download, FileStack, FileText, FolderArchive, Layers, ShieldCheck, XCircle } from 'lucide-react';
import { formatDuration, renderMarkdownHtml } from './api';
import { deriveDiagnostics } from './DiagnosticActionCard';
import { analyzeRunDiagnosis } from './failure-diagnosis';
import { useArtifactContent } from './useArtifactContent';
import { SelfImprovingMemoryPanel } from './panels/SelfImprovingMemoryPanel';
import './failure-diagnosis.css';
import type { AutomaticDeliveryStatus, ContextTelemetry, DeliverySummary, RunArtifact, RunRecord } from './types';

const APPENDIX_ORDER = [
  { name: 'appendix-requirements-design.md', label: '附录 A · 需求与设计', legacy: 'spec.md' },
  { name: 'appendix-verification-rtm.md', label: '附录 B · 测试与追踪', legacy: 'rtm-matrix.md' },
  { name: 'appendix-review-metrics.md', label: '附录 C · 审查与复盘', legacy: 'psp-postmortem.md' },
] as const;

function classifyTier(artifact: RunArtifact): 'summary' | 'appendix' | 'evidence' {
  if (artifact.tier === 'summary' || artifact.tier === 'appendix' || artifact.tier === 'evidence') {
    return artifact.tier;
  }
  if (artifact.name === 'DELIVERY-SUMMARY.md') return 'summary';
  if (artifact.name.startsWith('appendix-')) return 'appendix';
  return 'evidence';
}

function gateStatusLabel(status: string) {
  if (status === 'passed') return '通过';
  if (status === 'failed') return '未通过';
  if (status === 'skipped') return '跳过';
  return '待执行';
}

function formatNum(val: number | null | undefined) {
  if (val == null || !Number.isFinite(val)) return '未知';
  return val.toLocaleString();
}

export function ContextGovernanceCard({
  summary,
  telemetry,
  durationMs,
  tracedTotalMs,
  calls,
  unknownCalls,
  inputTokens,
  outputTokens,
}: {
  summary: DeliverySummary | null;
  telemetry: ContextTelemetry | null;
  durationMs?: number | null;
  tracedTotalMs?: number | null;
  calls?: number;
  unknownCalls?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
}) {
  const gov = summary?.governance;
  const totalDur = gov?.durationMs ?? durationMs;
  const llmCalls = gov?.llmCalls ?? calls ?? 0;
  const unknownUsage = gov?.unknownUsageCalls ?? unknownCalls ?? 0;
  const inTok = gov?.inputTokens ?? inputTokens ?? telemetry?.totalActualInputTokens ?? null;
  const cachedTok = gov?.cachedInputTokens ?? telemetry?.totalCachedInputTokens ?? null;
  const cacheHitRatio = gov?.cacheHitRatio ?? telemetry?.cacheHitRatio ?? null;
  const outTok = gov?.outputTokens ?? outputTokens ?? null;
  const peakTok = gov?.peakCallTokens ?? telemetry?.peakCallTokens ?? null;
  const compacted = gov?.compactedCalls ?? telemetry?.compactedCount ?? 0;
  const sharded = gov?.shardedCalls ?? telemetry?.shardedCalls ?? 0;
  const dupRatio = gov?.duplicatePrefixRatio ?? telemetry?.duplicatePrefixRatio ?? null;

  return (
    <section className="st-card tf-gov-card" data-testid="context-governance-card" aria-label="成本与上下文治理">
      <header className="st-card-head">
        <h3><Cpu size={15} /> 成本与上下文治理</h3>
        <span className="st-mono-muted">
          {llmCalls} 次调用{unknownUsage > 0 ? `（${unknownUsage} 次用量未知）` : ''}
        </span>
      </header>
      <div className="tf-gov-grid">
        <div className="tf-gov-metric">
          <span>运行总历时（含重试）</span>
          <strong>{formatDuration(totalDur)}</strong>
          {tracedTotalMs != null && <small>本轮节点净耗时 {formatDuration(tracedTotalMs)}</small>}
        </div>
        <div className="tf-gov-metric">
          <span>Token 消耗（入 / 出）</span>
          <strong>{formatNum(inTok)} / {formatNum(outTok)}</strong>
          <small>
            单次峰值 {formatNum(peakTok)} tokens
            {cachedTok != null ? ` · 缓存命中 ${formatNum(cachedTok)}${cacheHitRatio != null ? ` (${Math.round(cacheHitRatio * 100)}%)` : ''}` : ''}
          </small>
        </div>
        <div className="tf-gov-metric">
          <span>上下文压缩与分片</span>
          <strong>压缩 {compacted} 次 · 分片 {sharded} 次</strong>
          <small>前缀复用比 {dupRatio != null ? `${Math.round(dupRatio * 100)}%` : '—'}</small>
        </div>
      </div>
    </section>
  );
}

export function DeliverySummaryPanel({
  run,
  automatic,
  showSummary = true,
  showGovernance = true,
}: {
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  showSummary?: boolean;
  showGovernance?: boolean;
}) {
  const ad = automatic ?? run.automaticDelivery ?? null;
  const status = ad?.status ?? run.status ?? 'idle';
  const summary = run.deliverySummary ?? ad?.deliverySummary ?? null;
  const telemetry = run.contextTelemetry ?? ad?.contextTelemetry ?? null;
  const diagnostics = useMemo(() => deriveDiagnostics(run, ad), [run, ad]);
  const diagnosis = useMemo(() => analyzeRunDiagnosis(run, ad, diagnostics), [run, ad, diagnostics]);
  const artifacts = useMemo(() => (run.artifacts ?? []).filter(a => !a.versionOf), [run.artifacts]);

  const summaryDoc = useMemo(() => artifacts.find(a => a.name === 'DELIVERY-SUMMARY.md') ?? null, [artifacts]);
  const appendixTabs = useMemo(() => {
    const modern = APPENDIX_ORDER
      .map(spec => ({ ...spec, artifact: artifacts.find(a => a.name === spec.name) ?? null }))
      .filter((item): item is (typeof APPENDIX_ORDER)[number] & { artifact: RunArtifact } => Boolean(item.artifact));
    if (modern.length > 0) return modern;
    const legacyNames = [
      { name: 'rtm-matrix.md', label: '需求追踪矩阵' },
      { name: 'integration-test-report.md', label: '集成测试报告' },
      { name: 'psp-postmortem.md', label: 'PSP 过程复盘' },
    ];
    return legacyNames
      .map(spec => ({ ...spec, artifact: artifacts.find(a => a.name === spec.name) ?? null }))
      .filter((item): item is { name: string; label: string; artifact: RunArtifact } => Boolean(item.artifact));
  }, [artifacts]);

  const evidenceFiles = useMemo(
    () => artifacts.filter(a => classifyTier(a) === 'evidence'),
    [artifacts],
  );

  const [activeAppendix, setActiveAppendix] = useState<string>('');
  const [showAppendixBody, setShowAppendixBody] = useState(false);
  const [showSummaryMd, setShowSummaryMd] = useState(false);
  const [evidenceFilter, setEvidenceFilter] = useState('');
  const [previewEvidence, setPreviewEvidence] = useState<string>('');

  const selectedAppendix = appendixTabs.find(t => t.name === activeAppendix) ?? appendixTabs[0] ?? null;
  const filteredEvidence = useMemo(() => {
    const q = evidenceFilter.trim().toLowerCase();
    return q ? evidenceFiles.filter(f => `${f.name} ${f.title || ''}`.toLowerCase().includes(q)) : evidenceFiles;
  }, [evidenceFiles, evidenceFilter]);
  const activeEvidenceFile = evidenceFiles.find(f => f.name === previewEvidence) ?? null;
  const summaryBody = useArtifactContent(run.projectId, run.id, summaryDoc, showSummaryMd);
  const appendixBody = useArtifactContent(run.projectId, run.id, selectedAppendix?.artifact, showAppendixBody);
  const evidenceBody = useArtifactContent(run.projectId, run.id, activeEvidenceFile, Boolean(activeEvidenceFile));

  const artifactHref = (name: string) =>
    `/api/projects/${encodeURIComponent(run.projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(name)}?download=1`;

  const isTerminalIssue = ['failed', 'stopped', 'interrupted'].includes(status);
  const summaryVerdictLabel = summary?.verdict === 'passed'
    ? 'PASS'
    : summary?.verdict === 'stopped'
      ? 'STOPPED'
      : summary?.verdict === 'failed'
        ? (diagnosis.reason.tone === 'halt' ? 'HALTED' : 'FAIL')
        : (summary?.verdict?.toUpperCase() ?? '');
  const summaryHeadlineText = summary
    ? (summary.verdict === 'failed' && diagnosis.reason.rawError && summary.headline.includes(diagnosis.reason.rawError)
      ? diagnosis.reason.headline
      : summary.headline)
    : '';

  return (
    <div className="tf-pyramid-stack" data-testid="delivery-pyramid">
      {showSummary && summary && (
        <section className="st-card tf-summary-card" data-testid="delivery-summary-card" aria-label="交付总览结论">
          <header className="st-card-head">
            <div className="tf-summary-head-left">
              <ShieldCheck size={16} />
              <h3>交付总览（DELIVERY SUMMARY）</h3>
              <span className={`tf-state is-${summary.verdict === 'passed' ? 'passed' : summary.verdict === 'failed' && diagnosis.reason.tone === 'blocking' ? 'failed' : 'waiting'}`}>
                {summaryVerdictLabel}
              </span>
            </div>
            <div className="st-btn-row">
              {summaryDoc && (
                <>
                  <button type="button" className="tf-link" onClick={() => setShowSummaryMd(v => !v)}>
                    {showSummaryMd ? '收起总览全文' : '查看 Markdown 原文'}
                  </button>
                  <a className="st-btn st-btn-sm st-btn-ghost" href={artifactHref(summaryDoc.name)} download={summaryDoc.name}>
                    <Download size={13} /> DELIVERY-SUMMARY.md
                  </a>
                </>
              )}
            </div>
          </header>

          <p className="tf-summary-headline">{summaryHeadlineText}</p>

          {summary.gates.length > 0 && (
            <div className="st-manifest-table-wrap">
              <table className="st-manifest-table tf-gate-table" data-testid="unified-gate-table">
                <thead>
                  <tr><th>门禁维度</th><th>状态</th><th>实测摘要</th></tr>
                </thead>
                <tbody>
                  {summary.gates.map(gate => (
                    <tr key={gate.id}>
                      <td><strong>{gate.label}</strong></td>
                      <td>
                        <span className={`tf-gate-pill is-${gate.status}`}>
                          {gate.status === 'passed' ? <CheckCircle2 size={12} /> : gate.status === 'failed' ? <XCircle size={12} /> : <Clock size={12} />}
                          {gateStatusLabel(gate.status)}
                        </span>
                      </td>
                      <td>{gate.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {showSummaryMd && summaryDoc && (
            summaryBody.loading ? <p className="st-mono-muted">正在加载总览原文…</p> :
            summaryBody.error ? <p className="st-error-inline" role="alert">{summaryBody.error}</p> :
            <article
              className="st-md st-ni-md tf-summary-md"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(summaryBody.content) }}
            />
          )}
        </section>
      )}

      {showGovernance && (
        <ContextGovernanceCard
          summary={summary}
          telemetry={telemetry}
          durationMs={ad?.durationMs}
          tracedTotalMs={run.psp?.effort?.tracedTotalMs ?? ad?.psp?.effort?.tracedTotalMs}
          calls={ad?.usage?.calls}
          unknownCalls={ad?.usage?.unknownUsageCalls}
          inputTokens={ad?.usage?.inputTokens}
          outputTokens={ad?.usage?.outputTokens}
        />
      )}

      {appendixTabs.length > 0 && selectedAppendix ? (
        <section className="st-card" data-testid="se-formal-reports-card" aria-label="专题附录报告">
          <header className="st-card-head">
            <h3><Layers size={15} /> 三份专题附录</h3>
            <div className="st-segmented st-segmented-sm" role="tablist" aria-label="选择专题附录">
              {appendixTabs.map(tab => (
                <button
                  key={tab.name}
                  type="button"
                  role="tab"
                  aria-selected={selectedAppendix.name === tab.name}
                  onClick={() => { setActiveAppendix(tab.name); setShowAppendixBody(true); }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div className="st-btn-row">
              <button
                type="button"
                className="tf-link"
                aria-expanded={showAppendixBody}
                onClick={() => setShowAppendixBody(v => !v)}
              >
                {showAppendixBody ? '收起正文' : '展开阅读'}
              </button>
              <a
                className="st-btn st-btn-sm st-btn-ghost"
                href={artifactHref(selectedAppendix.artifact.name)}
                download={selectedAppendix.artifact.name}
              >
                <Download size={13} /> 下载附录
              </a>
            </div>
          </header>
          {showAppendixBody && (
            appendixBody.loading ? <p className="st-mono-muted">正在按需加载附录正文…</p> :
            appendixBody.error ? <p className="st-error-inline" role="alert">{appendixBody.error}</p> :
            <article
              className="st-md st-ni-md"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(appendixBody.content) }}
            />
          )}
        </section>
      ) : isTerminalIssue ? (
        <section className="tfd-missing-appendices" data-testid="missing-appendices-notice" aria-label="专题附录未生成说明">
          <div className="tfd-missing-appendices-head">
            <Layers size={15} aria-hidden="true" />
            <span>三份专题附录未生成（本轮在封包前中止）</span>
          </div>
          <p>
            运行在「{diagnosis.primaryStageLabel}」阶段结束，尚未进入最终封包汇总，因此附录 A（需求与设计）、附录 B（测试与追踪）、附录 C（审查与复盘）缺失。
            {evidenceFiles.length > 0
              ? `已保留 ${evidenceFiles.length} 份原始过程证据（含测试脚本与日志），可在下方展开查看或下载。`
              : '请查看上方各节点的执行日志与节点文件。'}
          </p>
        </section>
      ) : status !== 'completed' && status !== 'succeeded' ? (
        <section className="tfd-missing-appendices" data-testid="pending-appendices-notice" aria-label="专题附录生成说明">
          <div className="tfd-missing-appendices-head">
            <Layers size={15} aria-hidden="true" />
            <span>专题附录尚未汇总</span>
          </div>
          <p>三份专题附录将在验收通过并进入交付封包阶段后自动生成。</p>
        </section>
      ) : null}

      {showGovernance && (
        <SelfImprovingMemoryPanel projectId={run.projectId} runId={run.id} />
      )}

      {evidenceFiles.length > 0 && (
        <details className="tf-run-archive tf-evidence-drawer" data-testid="raw-evidence-drawer">
          <summary>
            <FolderArchive size={14} /> 原始过程证据（按需展开）
            <span>{evidenceFiles.length} 份底层文件</span>
          </summary>
          <div className="tf-evidence-controls">
            <input
              type="search"
              value={evidenceFilter}
              onChange={e => setEvidenceFilter(e.target.value)}
              placeholder="按文件名筛选原始证据（如 review、log、plan）…"
              aria-label="筛选原始过程证据"
            />
            <span className="st-mono-muted">{filteredEvidence.length} / {evidenceFiles.length}</span>
          </div>
          <div className="tf-evidence-chips">
            {filteredEvidence.map(file => (
              <div key={file.name} className={`tf-evidence-chip${previewEvidence === file.name ? ' is-active' : ''}`}>
                <button type="button" onClick={() => setPreviewEvidence(previewEvidence === file.name ? '' : file.name)}>
                  <FileText size={12} /> <code>{file.name}</code>
                </button>
                <a href={artifactHref(file.name)} download={file.name} title={`下载 ${file.name}`} aria-label={`下载 ${file.name}`}>
                  <Download size={12} />
                </a>
              </div>
            ))}
          </div>
          {activeEvidenceFile && (
            <div className="st-file-viewer tf-evidence-preview">
              <div className="st-file-viewer-head">
                <span><FileStack size={13} /> <code>{activeEvidenceFile.name}</code></span>
                <button type="button" className="st-btn st-btn-sm st-btn-ghost" onClick={() => setPreviewEvidence('')}>收起</button>
              </div>
              {evidenceBody.loading ? (
                <p className="st-mono-muted">正在按需加载证据文件…</p>
              ) : evidenceBody.error ? (
                <p className="st-error-inline" role="alert">{evidenceBody.error}</p>
              ) : activeEvidenceFile.name.endsWith('.md') ? (
                <article
                  className="st-md st-ni-md"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(evidenceBody.content) }}
                />
              ) : (
                <pre className="st-file-code">{evidenceBody.content}</pre>
              )}
            </div>
          )}
        </details>
      )}
    </div>
  );
}
