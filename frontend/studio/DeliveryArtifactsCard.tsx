import { useState } from 'react';
import { Copy, FileArchive, GitBranch, Sparkles, Square } from 'lucide-react';
import { formatDuration, formatTime, studioApi } from './api';
import { stageName } from './ExecutionFlowChart';
import { summarizeRunRounds } from './failure-diagnosis';
import './failure-diagnosis.css';
import type { ArchiveManifest, AutomaticDeliveryStatus, RunRecord, SseEventFrame } from './types';

const ROLE_LABELS: Record<string, string> = {
  spec: '需求规格 Agent',
  engineering: 'PM 架构编排 Agent',
  coding: '编码自检 Agent',
  verification: '独立测试 Agent',
  review: '代码审查 Agent',
};

export function BrownfieldDiffCard({
  run,
  busy,
  onMergeBranch,
}: {
  run: RunRecord;
  busy: boolean;
  onMergeBranch?: () => Promise<void>;
}) {
  if (!run.brownfieldDiff) return null;
  return (
    <section className="st-card" data-testid="brownfield-diff-card">
      <header className="st-card-head">
        <div className="tf-inline-row">
          <h3><GitBranch size={15} /> 存量仓库隔离 Worktree 增量 Diff</h3>
          {run.brownfieldTechStack && <span className="st-ni-badge">{run.brownfieldTechStack}</span>}
          {run.parallelIntegration?.enabled && (
            <span className="st-ni-badge st-st-passed">多 Worktree 并行 · {run.parallelIntegration.workerCount} 路</span>
          )}
        </div>
        <div className="tf-inline-row">
          <span className="st-mono-muted">
            分支 <code>{run.gitBranch || '—'}</code> · {run.brownfieldDiff.changedFiles.length} 个文件变更
          </span>
          {run.mergedBranchInfo?.mergeCommitSha ? (
            <span className="st-ni-badge st-st-passed" data-testid="brownfield-merged-badge">
              已合并至 {run.mergedBranchInfo.targetBranch} ({run.mergedBranchInfo.mergeCommitSha.slice(0, 8)})
            </span>
          ) : run.status === 'completed' && onMergeBranch && (
            <button
              type="button"
              className="st-btn st-btn-emerald st-btn-sm"
              data-testid="brownfield-merge-btn"
              disabled={busy}
              onClick={() => void onMergeBranch()}
            >
              <GitBranch size={13} /> 合并候选分支到主仓库
            </button>
          )}
        </div>
      </header>
      <div className="st-diff-meta">
        <span>基线 <code>{run.brownfieldDiff.baseCommitSha.slice(0, 10)}</code> → 候选 <code>{run.brownfieldDiff.headCommitSha.slice(0, 10)}</code></span>
        <span>{run.brownfieldDiff.statSummary}</span>
      </div>
      {run.parallelIntegration?.enabled && (
        <div className="st-parallel-summary" data-testid="parallel-integration-summary">
          <div className="st-parallel-head">
            <strong>多 Worktree 真并行集成摘要</strong>
            <span>集成分支：<code>{run.parallelIntegration.integrationBranch}</code></span>
            <span className={`st-ni-badge ${run.parallelIntegration.conflicts.length > 0 ? 'st-st-failed' : 'st-st-passed'}`}>
              {run.parallelIntegration.conflicts.length > 0 ? `冲突：${run.parallelIntegration.conflicts.join(', ')}` : '无冲突自动合并'}
            </span>
          </div>
          <div className="st-parallel-workers">
            {run.parallelIntegration.workers.map(w => (
              <div key={w.taskId} className="st-parallel-worker-chip">
                <code>{w.taskId}</code>
                <span>{w.title}</span>
                <code>{w.branchName}</code>
                <span className={`st-ni-badge st-st-${w.status === 'passed' || w.status === 'merged' ? 'passed' : 'failed'}`}>{w.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <pre className="st-diff-pre"><code>{run.brownfieldDiff.patch || '# No changes'}</code></pre>
    </section>
  );
}

export function PreviewBanner({
  previewUrl,
  busy,
  onStop,
}: {
  previewUrl: string;
  busy: boolean;
  onStop: () => void;
}) {
  return (
    <section className="st-preview-banner" data-testid="agentic-preview-banner" aria-label="受控在线预览">
      <div className="st-preview-banner-info">
        <strong>受控在线预览运行中</strong>
        <span>已解包并在隔离沙盒中启动：</span>
        <a href={previewUrl} target="_blank" rel="noopener noreferrer"><code>{previewUrl}</code></a>
      </div>
      <button type="button" className="st-btn st-btn-ghost" onClick={onStop} disabled={busy}>
        <Square size={13} /> 停止预览
      </button>
    </section>
  );
}

export function IterateCard({
  busy,
  onIterate,
}: {
  busy: boolean;
  onIterate: (feedback: string) => void;
}) {
  const [feedback, setFeedback] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  return (
    <section className="st-card st-iterate-card" data-testid="agentic-iterate-section" aria-label="基于当前版本继续修改">
      <header className="st-card-head">
        <h3><Sparkles size={15} /> 从当前版本继续开发</h3>
        <span className="st-mono-muted">保留原版本与 ZIP，基于已有源码定点增量修改并重新验收</span>
      </header>
      <form
        className="st-iterate-form"
        onSubmit={event => {
          event.preventDefault();
          const text = feedback.trim();
          if (!text || !confirmed || busy) return;
          onIterate(text);
          setFeedback('');
          setConfirmed(false);
        }}
      >
        <textarea
          className="st-iterate-input"
          data-testid="agentic-iterate-input"
          rows={3}
          maxLength={8000}
          value={feedback}
          onChange={e => setFeedback(e.target.value)}
          placeholder="例如：优化整体配色与留白层次、增加导出 CSV 功能，或在顶部新增统计筛选栏…"
          disabled={busy}
        />
        <div className="st-iterate-foot">
          <label className="st-iterate-consent">
            <input
              type="checkbox"
              data-testid="agentic-iterate-consent"
              checked={confirmed}
              onChange={e => setConfirmed(e.target.checked)}
              disabled={busy}
            />
            <span>确认调用模型并创建新的增量迭代运行</span>
          </label>
          <button
            type="submit"
            className="st-btn st-btn-primary"
            data-testid="agentic-iterate-submit"
            disabled={busy || !confirmed || !feedback.trim()}
          >
            <Sparkles size={14} /> 启动增量修改
          </button>
        </div>
      </form>
    </section>
  );
}

export function ArchiveManifestCard({
  projectId,
  runId,
  busy,
}: {
  projectId: string;
  runId: string;
  busy: boolean;
}) {
  const [manifestState, setManifestState] = useState<{
    runId: string;
    loading: boolean;
    error: string;
    manifest: ArchiveManifest | null;
  }>({ runId: '', loading: false, error: '', manifest: null });
  const [fileCategory, setFileCategory] = useState<'all' | 'source' | 'runtime' | 'delivery'>('all');
  const [fileViewer, setFileViewer] = useState<{ path: string; loading: boolean; error: string; content: string }>({
    path: '', loading: false, error: '', content: '',
  });
  const activeManifest = manifestState.runId === runId ? manifestState.manifest : null;

  const loadManifest = async () => {
    if (manifestState.loading) return;
    setManifestState({ runId, loading: true, error: '', manifest: null });
    setFileViewer({ path: '', loading: false, error: '', content: '' });
    try {
      const { manifest } = await studioApi.getManifest(projectId, runId);
      setManifestState({ runId, loading: false, error: '', manifest });
    } catch (err) {
      setManifestState({ runId, loading: false, error: err instanceof Error ? err.message : '读取交付清单失败', manifest: null });
    }
  };

  const inspectFile = async (filePath: string) => {
    setFileViewer({ path: filePath, loading: true, error: '', content: '' });
    try {
      const res = await studioApi.readArchiveFile(projectId, runId, filePath);
      setFileViewer({ path: res.path, loading: false, error: '', content: res.content });
    } catch (err) {
      setFileViewer({ path: filePath, loading: false, error: err instanceof Error ? err.message : '读取源码失败', content: '' });
    }
  };

  const catLabel = (cat: 'all' | 'source' | 'runtime' | 'delivery') => {
    if (!activeManifest) return '';
    if (cat === 'all') return `全部 (${activeManifest.totalFiles})`;
    if (cat === 'source') return `业务源码 (${activeManifest.counts.source})`;
    if (cat === 'runtime') return `受控运行时 (${activeManifest.counts.runtime})`;
    return `交付元数据 (${activeManifest.counts.delivery})`;
  };

  return (
    <section className="st-card st-manifest-card" aria-label="交付源码清单与在线看码">
      <header className="st-card-head">
        <h3><FileArchive size={15} /> 交付文件与在线看码</h3>
        <button
          type="button"
          className="st-btn st-btn-ghost"
          data-testid="delivery-load-manifest"
          onClick={() => void loadManifest()}
          disabled={manifestState.loading || busy}
        >
          {manifestState.loading ? '核验中…' : activeManifest ? '刷新清单' : '查看交付源码与 SHA-256 清单'}
        </button>
      </header>
      {manifestState.error && <p className="st-error-inline" role="alert">{manifestState.error}</p>}
      {activeManifest ? (
        <div className="st-manifest-body">
          <div className="st-manifest-pills">
            {(['all', 'source', 'runtime', 'delivery'] as const).map(cat => (
              <button key={cat} type="button" className={`st-pill-btn${fileCategory === cat ? ' is-active' : ''}`} onClick={() => setFileCategory(cat)}>
                {catLabel(cat)}
              </button>
            ))}
          </div>
          <div className="st-manifest-table-wrap">
            <table className="st-manifest-table">
              <thead>
                <tr><th>文件路径（点击查看内容）</th><th>分类</th><th>大小</th><th>SHA-256</th></tr>
              </thead>
              <tbody>
                {activeManifest.files
                  .filter(f => fileCategory === 'all' || f.category === fileCategory)
                  .map(file => (
                    <tr key={file.path}>
                      <td>
                        <button type="button" className="st-file-link" data-archive-file={file.path} onClick={() => void inspectFile(file.path)}>
                          <code>{file.path}</code>
                        </button>
                      </td>
                      <td>{file.category === 'source' ? '业务源码' : file.category === 'runtime' ? '受控运行时' : '交付元数据'}</td>
                      <td>{file.bytes < 1024 ? `${file.bytes} B` : `${(file.bytes / 1024).toFixed(1)} KB`}</td>
                      <td><code title={file.sha256}>{file.sha256.slice(0, 14)}…</code></td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          {fileViewer.path && (
            <div className="st-file-viewer" data-testid="delivery-file-viewer">
              <div className="st-file-viewer-head">
                <code>{fileViewer.path}</code>
                <button type="button" className="st-btn st-btn-ghost" onClick={() => setFileViewer({ path: '', loading: false, error: '', content: '' })}>收起</button>
              </div>
              {fileViewer.loading && <p className="st-mono-muted">正在读取文件…</p>}
              {fileViewer.error && <p className="st-error-inline" role="alert">{fileViewer.error}</p>}
              {!fileViewer.loading && !fileViewer.error && <pre className="st-file-code">{fileViewer.content}</pre>}
            </div>
          )}
        </div>
      ) : (
        <p className="st-mono-muted">加载清单会先核对 ZIP 指纹，再显示源码与独立测试脚本。</p>
      )}
    </section>
  );
}

export function RunUsageArchive({
  run,
  ad,
  sseEvents,
  onToast,
}: {
  run: RunRecord;
  ad: AutomaticDeliveryStatus | null;
  sseEvents: SseEventFrame[];
  onToast: (msg: string) => void;
}) {
  const usage = ad?.usage;
  const attempts = ad?.attempts ?? [];
  const rounds = summarizeRunRounds(run, ad);
  const lastAttempt = attempts.at(-1);
  const copyText = (val: string) => {
    if (!navigator.clipboard) return onToast('浏览器不支持剪贴板，请手动复制');
    void navigator.clipboard.writeText(val).then(() => onToast('已复制到剪贴板'), () => onToast('复制失败，请检查浏览器权限'));
  };
  const fingerprints: [string, string | null | undefined][] = [
    ['需求快照', run.sourceRevision],
    ['设计规格', run.specRevision ?? ad?.specRevision],
    ['任务编排', run.planRevision ?? ad?.planRevision],
    ['候选提交', ad?.delivery?.candidateCommit ?? lastAttempt?.candidateCommit],
    ['交付 ZIP', ad?.delivery?.sha256],
  ];

  return (
    <>
      <details className="tf-run-archive">
        <summary>模型用量与版本指纹<span>{usage?.calls ?? 0} 次调用</span></summary>
        <div className="tf-usage">
          <div>
            <h3>按角色用量</h3>
            <p>已记录输入 {usage?.inputTokens?.toLocaleString() ?? '—'}、输出 {usage?.outputTokens?.toLocaleString() ?? '—'} tokens，{usage?.unknownUsageCalls ?? 0} 次用量未知。</p>
            {Object.entries(usage?.byRole || {}).map(([id, row]) => (
              <div key={id} className="st-kv-row">
                <span>{ROLE_LABELS[id] || id}</span>
                <span>{row.calls} 次　{row.durationMs ? formatDuration(row.durationMs) : ''}</span>
              </div>
            ))}
          </div>
          <div>
            <h3>版本指纹</h3>
            {fingerprints.map(([label, value]) => value && (
              <div key={label} className="st-kv-row">
                <span>{label}</span>
                <button type="button" className="tf-link" title={value} onClick={() => copyText(value)}>
                  {String(value).slice(0, 12)}<Copy size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>
        {attempts.length === 0 && rounds.observedVerificationRound > 0 && (
          <p className="tfd-round-note" data-testid="unarchived-rounds-note">
            已执行到第 <span className="tfd-mono-num">{rounds.observedVerificationRound}</span> 轮，尚未归档。用例、脚本和日志可在对应节点查看。
          </p>
        )}
        {attempts.map((att, i) => (
          <p key={att.attemptId}>
            第 {i + 1} 轮　{att.candidateCommit?.slice(0, 9)}　{att.routing === 'accepted' ? '通过' : att.routing || att.status}
            {att.http && `　接口通过 ${att.http.passed} 条`}
            {att.browser && `　浏览器通过 ${att.browser.passed} 条`}
          </p>
        ))}
      </details>
      {sseEvents.length > 0 && (
        <details className="tf-run-archive" data-testid="sse-event-feed">
          <summary>实时事件<span>最近 {sseEvents.length} 条</span></summary>
          {[...sseEvents].reverse().map((ev, i) => (
            <div key={i} className="st-sse-row">
              <span>{formatTime(ev.timestamp, true)}</span>
              <span>{ev.eventType}</span>
              <span>{ev.nodeId && stageName(ev.nodeId)}</span>
            </div>
          ))}
        </details>
      )}
    </>
  );
}
