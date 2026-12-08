import { useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  FileDiff,
  FileText,
  Loader2,
  PackageCheck,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { formatDuration, formatTime, renderMarkdownHtml } from './api';
import { ExecutionFlowChart } from './ExecutionFlowChart';
import type { AutomaticDeliveryStatus, ProjectDetail, RunRecord } from './types';

const ROLE_LABELS: Record<string, string> = {
  spec: '需求规格 Agent',
  engineering: 'PM 架构编排 Agent',
  coding: '编码自检 Agent',
  verification: '独立测试 Agent',
  review: '代码审查 Agent',
};

const STAGE_LABELS: Record<string, string> = {
  intake: '需求录入',
  spec: '设计规格',
  architecture: '架构设计',
  tasks: '任务编排',
  review: '计划核对',
  export: '编码与交付',
};

function computeLineDiff(beforeText: string, afterText: string): { kind: 'same' | 'add' | 'del'; text: string }[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  const m = a.length;
  const n = b.length;
  // Simple LCS line diff (fast for requirement documents <= 500 lines)
  if (m * n > 120_000) {
    return [
      ...a.map(text => ({ kind: 'del' as const, text })),
      ...b.map(text => ({ kind: 'add' as const, text })),
    ];
  }
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: { kind: 'same' | 'add' | 'del'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { rows.push({ kind: 'same', text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { rows.push({ kind: 'del', text: a[i] }); i += 1; }
    else { rows.push({ kind: 'add', text: b[j] }); j += 1; }
  }
  while (i < m) { rows.push({ kind: 'del', text: a[i] }); i += 1; }
  while (j < n) { rows.push({ kind: 'add', text: b[j] }); j += 1; }
  return rows;
}

function parseSourceBlocks(text: string): { heading: string; lines: string[] }[] {
  const rawLines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } = { heading: '', lines: [] };
  const flush = () => {
    if (current.heading || current.lines.length) blocks.push(current);
  };
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line) continue;
    const mdHeading = /^#{1,4}\s+(.+)$/.exec(line);
    const shortSection = !mdHeading && line.length <= 16 && !/[。！？，,.；;:：]$/.test(line) && current.lines.length >= 0 && /^(功能需求|界面要求|工程要求|非功能要求|验收标准|补充需求|核心功能|数据要求|业务规则)/.test(line);
    if (mdHeading || shortSection) {
      flush();
      current = { heading: mdHeading ? mdHeading[1].trim() : line, lines: [] };
    } else {
      current.lines.push(line.replace(/^[-*]\s+/, ''));
    }
  }
  flush();
  return blocks;
}

export function RequirementsSpecView({
  project,
  run,
  busy,
  onSaveSource,
  onStartDelivery,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  busy: boolean;
  onSaveSource: (content: string) => Promise<void>;
  onStartDelivery: () => void;
}) {
  const sourceText = project.source?.content ?? project.source?.text ?? '';
  const sourceName = project.source?.filename || 'requirements.md';
  const versionNum = (project.sourceVersion?.generation ?? project.sourceGeneration ?? 0) + 1;

  const [addOpen, setAddOpen] = useState(false);
  const [addTitle, setAddTitle] = useState('');
  const [addDetail, setAddDetail] = useState('');

  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [draft, setDraft] = useState(sourceText);
  const [saving, setSaving] = useState(false);
  const [specTab, setSpecTab] = useState<'doc' | 'clauses'>('doc');

  const specArtifact = run?.artifacts?.find(a => a.name === 'spec.md');
  const clauses = run?.spec?.requirements ?? [];
  const sourceBlocks = useMemo(() => parseSourceBlocks(sourceText), [sourceText]);

  const diffRows = useMemo(() => (diffModalOpen ? computeLineDiff(sourceText, draft) : []), [diffModalOpen, sourceText, draft]);
  const addedCount = diffRows.filter(r => r.kind === 'add').length;
  const removedCount = diffRows.filter(r => r.kind === 'del').length;
  const [onlyChanges, setOnlyChanges] = useState(true);
  const visibleDiffRows = useMemo(() => {
    if (!onlyChanges) return diffRows;
    const keep = new Set<number>();
    diffRows.forEach((row, idx) => {
      if (row.kind !== 'same') {
        for (let k = Math.max(0, idx - 2); k <= Math.min(diffRows.length - 1, idx + 2); k += 1) keep.add(k);
      }
    });
    return diffRows.filter((_r, idx) => keep.has(idx));
  }, [diffRows, onlyChanges]);

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!addTitle.trim() && !addDetail.trim()) return;
    setSaving(true);
    try {
      const snippet = [
        '',
        `## 补充需求：${addTitle.trim() || '新增功能'}`,
        addDetail.trim() || addTitle.trim(),
      ].join('\n');
      const next = `${sourceText.trimEnd()}\n${snippet}\n`;
      await onSaveSource(next);
      setAddTitle('');
      setAddDetail('');
      setAddOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDiff = async () => {
    if (!draft.trim() || draft === sourceText) return;
    setSaving(true);
    try {
      await onSaveSource(draft);
      setDiffModalOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="st-split-view">
      <section className="st-pane">
        <header className="st-pane-head">
          <div className="st-pane-title">
            <FileText size={15} />
            <h2>需求内容</h2>
            <span className="st-version-pill">v{versionNum}</span>
            <span className="st-meta-pill">{sourceName} · {sourceText.length} 字</span>
          </div>
          <div className="st-btn-row">
            <button
              type="button"
              className={`st-btn st-btn-sm ${addOpen ? 'st-btn-active' : 'st-btn-ghost'}`}
              disabled={busy}
              onClick={() => setAddOpen(v => !v)}
            >
              <Plus size={13} /> 补充需求
            </button>
            <button
              type="button"
              className="st-btn st-btn-sm st-btn-ghost"
              disabled={busy}
              onClick={() => { setDraft(sourceText); setDiffModalOpen(true); }}
            >
              <Edit3 size={13} /> 修订全文
            </button>
          </div>
        </header>

        <div className="st-pane-body">
          {addOpen && (
            <form className="st-quick-add" onSubmit={handleQuickAdd}>
              <div className="st-quick-add-head">
                <strong>补充一条新需求</strong>
                <button type="button" className="st-icon-btn" onClick={() => setAddOpen(false)} aria-label="关闭"><X size={14} /></button>
              </div>
              <input
                type="text"
                value={addTitle}
                onChange={e => setAddTitle(e.target.value)}
                placeholder="需求标题（例如：支持按标签筛选任务）"
                maxLength={80}
              />
              <textarea
                rows={3}
                value={addDetail}
                onChange={e => setAddDetail(e.target.value)}
                placeholder="描述具体交互与验收要求（系统会自动追加并发布为新版本 v…）"
              />
              {(addTitle.trim() || addDetail.trim()) && (
                <div className="st-diff-preview-mini">
                  <div className="st-diff-line is-add">+ ## 补充需求：{addTitle.trim() || '新增功能'}</div>
                  {addDetail.trim() && <div className="st-diff-line is-add">+ {addDetail.trim()}</div>}
                </div>
              )}
              <div className="st-quick-add-foot">
                <span>保存后生成 v{versionNum + 1}，旧运行记录只读保留</span>
                <button type="submit" className="st-btn st-btn-sm st-btn-primary" disabled={saving || (!addTitle.trim() && !addDetail.trim())}>
                  {saving ? '发布中…' : `发布 v${versionNum + 1}`}
                </button>
              </div>
            </form>
          )}

          {sourceBlocks.length > 0 ? (
            <div className="st-req-sections">
              {sourceBlocks.map((block, idx) => (
                <div key={idx} className="st-req-block">
                  {block.heading && <h3 className="st-req-block-title">{block.heading}</h3>}
                  <ul className="st-req-block-list">
                    {block.lines.map((line, lIdx) => <li key={lIdx}>{line}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          ) : (
            <div className="st-empty-pane"><p>暂无需求正文。</p></div>
          )}
        </div>
      </section>

      <section className="st-pane">
        <header className="st-pane-head">
          <div className="st-pane-title">
            <ShieldCheck size={15} />
            <h2>设计规格</h2>
            {clauses.length > 0 && <span className="st-meta-pill">{clauses.length} 条需求</span>}
          </div>
          <div className="st-btn-row">
            {clauses.length > 0 && (
              <div className="st-segmented st-segmented-sm">
                <button type="button" aria-selected={specTab === 'doc'} onClick={() => setSpecTab('doc')}>文档</button>
                <button type="button" aria-selected={specTab === 'clauses'} onClick={() => setSpecTab('clauses')}>条款</button>
              </div>
            )}
            {specArtifact && run && (
              <a
                className="st-btn st-btn-sm st-btn-ghost"
                data-artifact="spec.md"
                href={`/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(run.id)}/artifacts/spec.md?download=1`}
                download="spec.md"
              >
                <Download size={13} /> spec.md
              </a>
            )}
          </div>
        </header>
        <div className="st-pane-body">
          {!specArtifact && !clauses.length ? (
            <div className="st-empty-pane">
              <p>当前运行还没有设计规格。</p>
              <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery} disabled={busy}>
                生成规格并启动交付
              </button>
            </div>
          ) : specTab === 'clauses' && clauses.length > 0 ? (
            <div className="st-clause-list">
              {clauses.map(req => (
                <div key={req.id} className="st-clause-card">
                  <div className="st-clause-head">
                    <code>{req.id}</code>
                    <strong>{req.title}</strong>
                  </div>
                  <p>{req.description}</p>
                </div>
              ))}
            </div>
          ) : (
            <article
              className="st-md artifact-content"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(specArtifact?.content || '') }}
            />
          )}
        </div>
      </section>

      {/* Side-by-side Revision & Live Diff Modal */}
      {diffModalOpen && (
        <div className="st-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget && !saving) setDiffModalOpen(false); }}>
          <div className="st-modal st-modal-xl" role="dialog" aria-modal="true" aria-labelledby="diff-modal-title">
            <div className="st-modal-head">
              <div className="st-modal-title">
                <FileDiff size={17} />
                <h2 id="diff-modal-title">修订需求并核对改动（v{versionNum} → v{versionNum + 1}）</h2>
              </div>
              <button type="button" className="st-icon-btn" onClick={() => setDiffModalOpen(false)} disabled={saving} aria-label="关闭"><X size={16} /></button>
            </div>
            <div className="st-diff-modal-grid">
              <div className="st-diff-col">
                <div className="st-diff-col-head">编辑需求正文</div>
                <textarea
                  className="st-diff-editor"
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                />
              </div>
              <div className="st-diff-col">
                <div className="st-diff-col-head">
                  <span>实时变更对比</span>
                  <div className="st-btn-row">
                    <label className="st-inline-check">
                      <input type="checkbox" checked={onlyChanges} onChange={e => setOnlyChanges(e.target.checked)} />
                      <span>仅看改动</span>
                    </label>
                    <span className="st-diff-counts">
                      <em className="is-add">+{addedCount}</em>
                      <em className="is-del">-{removedCount}</em>
                    </span>
                  </div>
                </div>
                <div className="st-diff-viewer">
                  {addedCount === 0 && removedCount === 0 ? (
                    <div className="st-diff-empty">尚未修改任何内容</div>
                  ) : (
                    visibleDiffRows.map((row, idx) => (
                      <div key={idx} className={`st-diff-line is-${row.kind}`}>
                        <span className="st-diff-sign">{row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}</span>
                        <span>{row.text || ' '}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
            <div className="st-modal-foot st-diff-foot">
              <span className="st-diff-hint">发布后将生成需求 v{versionNum + 1}；旧运行记录保持只读，重新点击「自动开发并交付」即可按新版运行。</span>
              <div className="st-btn-row">
                <button type="button" className="st-btn st-btn-ghost" onClick={() => setDiffModalOpen(false)} disabled={saving}>取消</button>
                <button
                  type="button"
                  className="st-btn st-btn-primary"
                  disabled={saving || (addedCount === 0 && removedCount === 0) || !draft.trim()}
                  onClick={() => void handleSaveDiff()}
                >
                  {saving ? '发布中…' : `确认并发布 v${versionNum + 1}`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function ExecutionView({
  project,
  run,
  automatic,
  busy,
  onStartDelivery,
  onStopDelivery,
  onRetryArchive,
  onLaunchPreview,
  onToast,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  onStartDelivery: () => void;
  onStopDelivery: () => void;
  onRetryArchive: () => void;
  onLaunchPreview?: () => void;
  onToast: (msg: string) => void;
}) {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const status = ad?.status ?? run?.status ?? 'idle';
  const attempts = ad?.attempts ?? [];
  const lastAttempt = attempts.at(-1);
  const usage = ad?.usage;
  const downloadReady = Boolean(ad?.downloadReady || (status === 'completed' && ad?.delivery?.sha256));
  const downloadUrl = downloadReady && run
    ? `/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(run.id)}/automatic-delivery/download`
    : null;
  const canStop = Boolean(ad?.canRequestStop);
  const canRetryZip = Boolean(ad?.canRetryArchiveVerification);

  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isPassed = status === 'completed' || status === 'succeeded';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(status);
  const reviewInfo = lastAttempt?.review;

  const copyText = (val: string) => {
    void navigator.clipboard?.writeText(val);
    onToast('已复制到剪贴板');
  };

  if (!run) {
    return (
      <div className="st-empty">
        <PackageCheck size={28} strokeWidth={1.5} />
        <h3>尚未开始交付运行</h3>
        <p>确认一次模型用量后，系统将自动完成设计规格、PM 任务编排、编码自检、独立验收与源码 ZIP 复验。</p>
        <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动自动交付</button>
      </div>
    );
  }

  return (
    <div className="st-scroll-pane">
      <section className={`st-hero-banner st-hero-${isPassed ? 'passed' : isFailed ? 'failed' : isRunning ? 'running' : 'idle'}`}>
        <div className="st-hero-left">
          <div className="st-hero-icon">
            {isPassed && <CheckCircle2 size={22} />}
            {isFailed && <XCircle size={22} />}
            {isRunning && <Loader2 size={22} className="st-spin" />}
            {!isPassed && !isFailed && !isRunning && <Clock size={22} />}
          </div>
          <div>
            <div className="st-hero-kicker">
              <span>{ad?.workflowTemplate === 'fast' ? '轻量快速工作流' : '完整 SE 工作流'}</span>
              {ad?.durationMs ? <span>· 耗时 {formatDuration(ad.durationMs)}</span> : null}
              {usage?.calls ? <span>· 模型调用 {usage.calls} 次</span> : null}
            </div>
            <h3>
              {isPassed ? '全部独立验收与冷启复验已通过'
                : isRunning ? (ad?.message || '正在推进自动交付…')
                  : isFailed ? (ad?.phase === 'verifying_archive' ? '干净目录 ZIP 复验未通过' : '自动交付未通过')
                    : '等待执行'}
            </h3>
            {(ad?.error || (!isRunning && ad?.message)) && (
              <p className="st-hero-desc">{ad?.error || ad?.message}</p>
            )}
          </div>
        </div>
        <div className="st-hero-actions">
          {canStop && (
            <button type="button" className="st-btn st-btn-danger-ghost" onClick={onStopDelivery} disabled={busy}>
              <Square size={13} /> 停止运行
            </button>
          )}
          {canRetryZip && (
            <button type="button" className="st-btn st-btn-primary" onClick={onRetryArchive} disabled={busy}>
              <RefreshCw size={14} /> 重新复验 ZIP（不调模型）
            </button>
          )}
          {downloadUrl && onLaunchPreview && (
            <button type="button" className="st-btn st-btn-primary" onClick={onLaunchPreview} disabled={busy}>
              <Play size={14} /> 一键启动预览
            </button>
          )}
          {downloadUrl && (
            <a className="st-btn st-btn-emerald" href={downloadUrl}>
              <Download size={14} /> 下载正式源码 ZIP
            </a>
          )}
        </div>
      </section>

      {/* Visual Closed-Loop Execution & Gate Pipeline Flowchart */}
      <ExecutionFlowChart
        run={run}
        automatic={automatic}
        downloadUrl={downloadUrl}
        busy={busy}
        onRetryArchive={onRetryArchive}
      />

      <div className="st-two-col">
        <section className="st-card">
          <header className="st-card-head">
            <h3>模型用量与版本追溯</h3>
          </header>
          <div className="st-kv-list">
            {[
              ['需求快照', run.sourceRevision],
              ['设计规格', run.specRevision ?? ad?.specRevision],
              ['任务编排', run.planRevision ?? ad?.planRevision],
              ['候选提交', ad?.delivery?.candidateCommit ?? lastAttempt?.candidateCommit],
              ['交付 ZIP SHA-256', ad?.delivery?.sha256],
            ].filter(([, v]) => Boolean(v)).map(([label, value]) => (
              <div key={String(label)} className="st-kv-row">
                <span>{label}</span>
                <button type="button" className="st-hash-btn" onClick={() => copyText(String(value))} title={String(value)}>
                  <code>{String(value).slice(0, 12)}</code>
                  <Copy size={12} />
                </button>
              </div>
            ))}
          </div>

          {usage?.byRole && Object.keys(usage.byRole).length > 0 && (
            <div className="st-role-table">
              <h4>按角色调用统计（总计 {usage.calls} 次，未知用量 {usage.unknownUsageCalls ?? 0} 次）</h4>
              {Object.entries(usage.byRole).map(([role, info]) => (
                <div key={role} className="st-kv-row">
                  <span>{ROLE_LABELS[role] || role}</span>
                  <span className="st-mono-muted">
                    {info.calls} 次{info.durationMs ? ` · ${formatDuration(info.durationMs)}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="st-card">
          <header className="st-card-head">
            <h3>交付产物与迭代轮次</h3>
          </header>
          {reviewInfo?.summary && (
            <p className="st-review-summary">{reviewInfo.summary}</p>
          )}
          {(run.artifacts ?? []).length > 0 && (
            <div className="st-artifact-chips">
              {(run.artifacts ?? []).map(art => (
                <a
                  key={art.name}
                  className="st-artifact-link"
                  href={`/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(art.name)}?download=1`}
                  download={art.name}
                >
                  <FileText size={13} />
                  <span>{art.name}</span>
                  <Download size={12} />
                </a>
              ))}
            </div>
          )}
          {attempts.length > 0 && (
            <div className="st-attempt-list">
              <h4>迭代轮次记录</h4>
              {attempts.map((att, idx) => (
                <div key={att.attemptId} className="st-attempt-row">
                  <div className="st-attempt-head">
                    <strong>第 {idx + 1} 轮</strong>
                    {att.candidateCommit && <code>{att.candidateCommit.slice(0, 8)}</code>}
                    <span className={`dag-pill dag-pill-${att.routing === 'accepted' ? 'passed' : 'failed'}`}>
                      {att.routing === 'accepted' ? '验收通过' : (att.routing || att.status)}
                    </span>
                  </div>
                  <div className="st-attempt-meta">
                    编码 {att.turns ?? 0} 步 · HTTP {att.http?.passed ?? 0}/{(att.http?.passed ?? 0) + (att.http?.failed ?? 0)} · Edge {att.browser?.passed ?? 0}/{(att.browser?.passed ?? 0) + (att.browser?.failed ?? 0)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export function TraceView({
  run,
  automatic,
}: {
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
}) {
  const [onlyIssues, setOnlyIssues] = useState(false);
  const events = run?.events ?? [];
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const attempts = ad?.attempts ?? [];

  const filteredEvents = useMemo(() => (
    onlyIssues ? events.filter(e => e.level === 'error' || e.level === 'warn') : events
  ), [events, onlyIssues]);

  if (!run) {
    return (
      <div className="st-empty">
        <Activity size={28} strokeWidth={1.5} />
        <h3>暂无运行观测记录</h3>
        <p>每次运行的阶段耗时、模型调用、测试结果与返工轨迹都会沉淀在这里，支持事后复盘。</p>
      </div>
    );
  }

  return (
    <div id="studio-trace-host" className="st-scroll-pane">
      <div className="st-metrics-grid">
        <div className="st-metric-card">
          <div className="st-metric-label">总耗时</div>
          <div className="st-metric-value">{formatDuration(ad?.durationMs)}</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">模型调用</div>
          <div className="st-metric-value">{ad?.usage?.calls ?? 0} 次</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">编码迭代轮次</div>
          <div className="st-metric-value">{attempts.length} 轮</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">产出产物</div>
          <div className="st-metric-value">{run.artifacts?.length ?? 0} 份</div>
        </div>
      </div>

      <section className="st-card">
        <header className="st-card-head">
          <h3>全流程观测时间线（{filteredEvents.length} 条）</h3>
          <label className="st-inline-check">
            <input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} />
            <span>仅看异常与警告</span>
          </label>
        </header>

        {filteredEvents.length === 0 ? (
          <p className="st-muted-empty">暂无匹配的观测事件。</p>
        ) : (
          <ol className="st-timeline">
            {filteredEvents.map((ev, idx) => (
              <li key={`${ev.sequence ?? idx}-${ev.time}`} className={`st-timeline-item st-lvl-${ev.level || 'info'}`}>
                <span className="st-tl-dot" aria-hidden="true">
                  {ev.level === 'error' ? <AlertCircle size={12} /> : null}
                </span>
                <span className="st-tl-time">{formatTime(ev.time)}</span>
                {ev.stageId && <span className="st-tl-stage">{STAGE_LABELS[ev.stageId] || ev.stageId}</span>}
                <span className="st-tl-msg">{ev.message}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
