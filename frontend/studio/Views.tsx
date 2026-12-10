import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileArchive,
  FileDiff,
  FileText,
  GitBranch,
  Loader2,
  PackageCheck,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import { formatDuration, formatTime, renderMarkdownHtml, studioApi } from './api';
import { ExecutionFlowChart } from './ExecutionFlowChart';
import type { ArchiveManifest, AutomaticDeliveryStatus, CheckpointRecord, ProjectDetail, RunRecord, SseEventFrame } from './types';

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
  sseConnected = false,
  sseEvents = [],
  onStartDelivery,
  onStopDelivery,
  onPauseRun,
  onResumeRun,
  onHumanDecision,
  onRollbackCheckpoint,
  onMergeBranch,
  onRetryArchive,
  onTogglePreview,
  onIterate,
  onPrdDecision,
  onToast,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  sseConnected?: boolean;
  sseEvents?: SseEventFrame[];
  onStartDelivery: () => void;
  onStopDelivery: () => void;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onHumanDecision?: (nodeId: string, action: 'approve' | 'revise' | 'reject', feedback?: string) => Promise<void>;
  onRollbackCheckpoint?: (checkpointId: string) => Promise<void>;
  onMergeBranch?: () => Promise<void>;
  onRetryArchive: () => void;
  onTogglePreview: (start: boolean) => void;
  onIterate: (feedback: string) => void;
  onPrdDecision: (action: 'approve' | 'revise', text?: string) => Promise<void>;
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
  const previewAvailable = Boolean(downloadReady && run && ad?.engine === 'agentic' && ad?.previewAvailable !== false);
  const previewActive = Boolean(ad?.preview?.active && ad?.preview?.url);
  const previewUrl = ad?.preview?.url ?? null;
  const canIterate = Boolean(downloadReady && run && ad?.engine === 'agentic' && ad?.canIterate !== false);

  const [manifestState, setManifestState] = useState<{
    runId: string;
    loading: boolean;
    error: string;
    manifest: ArchiveManifest | null;
  }>({ runId: '', loading: false, error: '', manifest: null });
  const [fileCategory, setFileCategory] = useState<'all' | 'source' | 'runtime' | 'delivery'>('all');
  const [fileViewer, setFileViewer] = useState<{
    path: string;
    loading: boolean;
    error: string;
    content: string;
  }>({ path: '', loading: false, error: '', content: '' });
  const [iterateFeedback, setIterateFeedback] = useState('');
  const [iterateConfirmed, setIterateConfirmed] = useState(false);
  const [humanFeedback, setHumanFeedback] = useState('');
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);

  useEffect(() => {
    if (!run) { setCheckpoints([]); return; }
    let cancelled = false;
    studioApi.listCheckpoints(project.id, run.id)
      .then(res => { if (!cancelled) setCheckpoints(res.checkpoints || []); })
      .catch(() => { if (!cancelled) setCheckpoints([]); });
    return () => { cancelled = true; };
  }, [project.id, run?.id, status]);

  const activeManifest = run && manifestState.runId === run.id ? manifestState.manifest : null;

  const loadManifest = async () => {
    if (!run || manifestState.loading) return;
    setManifestState({ runId: run.id, loading: true, error: '', manifest: null });
    setFileViewer({ path: '', loading: false, error: '', content: '' });
    try {
      const { manifest } = await studioApi.getManifest(project.id, run.id);
      setManifestState({ runId: run.id, loading: false, error: '', manifest });
    } catch (err) {
      setManifestState({
        runId: run.id,
        loading: false,
        error: err instanceof Error ? err.message : '读取交付清单失败',
        manifest: null,
      });
    }
  };

  const inspectFile = async (filePath: string) => {
    if (!run) return;
    setFileViewer({ path: filePath, loading: true, error: '', content: '' });
    try {
      const res = await studioApi.readArchiveFile(project.id, run.id, filePath);
      setFileViewer({ path: res.path, loading: false, error: '', content: res.content });
    } catch (err) {
      setFileViewer({
        path: filePath,
        loading: false,
        error: err instanceof Error ? err.message : '读取源码失败',
        content: '',
      });
    }
  };

  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isPaused = status === 'paused' || status === 'interrupted_recoverable';
  const isAwaitingHuman = status === 'awaiting_human';
  const isAwaitingPrd = status === 'awaiting_prd_approval';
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
      <section className={`st-hero-banner st-hero-${isPassed ? 'passed' : isFailed ? 'failed' : isAwaitingPrd ? 'waiting' : isRunning ? 'running' : 'idle'}`}>
        <div className="st-hero-left">
          <div className="st-hero-icon">
            {isPassed && <CheckCircle2 size={22} />}
            {isFailed && <XCircle size={22} />}
            {isAwaitingPrd && <AlertCircle size={22} />}
            {isRunning && <Loader2 size={22} className="st-spin" />}
            {!isPassed && !isFailed && !isAwaitingPrd && !isRunning && <Clock size={22} />}
          </div>
          <div>
            <div className="st-hero-kicker">
              <span>{run.executionMode === 'brownfield' ? '1→N 存量仓库 Worktree 增量' : ad?.workflowTemplate === 'fast' ? '轻量快速工作流' : '完整 SE 工作流'}</span>
              {run.workflowVersionTag && <span>· 版本 {run.workflowVersionTag}</span>}
              {sseConnected && <span className="st-sse-pill" data-testid="sse-live-pill">● SSE 实时流</span>}
              {ad?.durationMs ? <span>· 耗时 {formatDuration(ad.durationMs)}</span> : null}
              {usage?.calls ? <span>· 模型调用 {usage.calls} 次</span> : null}
            </div>
            <h3>
              {isPassed ? '全部独立验收与冷启复验已通过'
                : isAwaitingPrd ? `第 ${ad?.prdApproval?.round ?? 1} 轮需求会议已完成，等待人工确认 PRD`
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
          {isRunning && onPauseRun && (
            <button type="button" className="st-btn st-btn-ghost" data-testid="run-pause-btn" onClick={onPauseRun} disabled={busy}>
              <Pause size={13} /> 暂停
            </button>
          )}
          {isPaused && onResumeRun && (
            <button type="button" className="st-btn st-btn-primary" data-testid="run-resume-btn" onClick={onResumeRun} disabled={busy}>
              <Play size={13} /> 从断点恢复
            </button>
          )}
          {checkpoints.length > 0 && run.worktreePath && onRollbackCheckpoint && !isRunning && (
            <button
              type="button"
              className="st-btn st-btn-ghost"
              data-testid="run-rollback-btn"
              onClick={() => void onRollbackCheckpoint(checkpoints[0].id)}
              disabled={busy}
              title={`安全回滚至检查点 ${checkpoints[0].gitTag}（自动保留 Rescue Ref）`}
            >
              <RotateCcw size={13} /> 回滚检查点
            </button>
          )}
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
          {previewAvailable && !previewActive && (
            <button
              type="button"
              className="st-btn st-btn-primary"
              data-testid="agentic-preview-start"
              onClick={() => onTogglePreview(true)}
              disabled={busy}
            >
              <Play size={14} /> 在线预览应用
            </button>
          )}
          {previewAvailable && previewActive && previewUrl && (
            <>
              <a
                className="st-btn st-btn-primary"
                href={previewUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="agentic-preview-link"
              >
                <ExternalLink size={14} /> 打开预览页面
              </a>
              <button
                type="button"
                className="st-btn st-btn-ghost"
                data-testid="agentic-preview-stop"
                onClick={() => onTogglePreview(false)}
                disabled={busy}
              >
                <Square size={13} /> 停止预览
              </button>
            </>
          )}
          {downloadUrl && (
            <a className="st-btn st-btn-emerald" href={downloadUrl}>
              <Download size={14} /> 下载正式源码 ZIP
            </a>
          )}
        </div>
      </section>

      {isAwaitingHuman && run.pendingHumanNodeId && onHumanDecision && (
        <section className="st-card st-human-gate-card" data-testid="generic-human-gate">
          <header className="st-card-head">
            <h3>人工审批门禁：节点 <code>{run.pendingHumanNodeId}</code> 已完成，等待拍板</h3>
          </header>
          <p className="st-hero-desc">你可以批准进入下一节点，或输入修订意见退回重跑该节点，也可驳回终止。</p>
          <textarea
            className="st-textarea"
            rows={2}
            placeholder="可选：批准备注，或退回修订时的具体意见…"
            value={humanFeedback}
            onChange={e => setHumanFeedback(e.target.value)}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            <button type="button" className="st-btn st-btn-primary st-btn-sm" disabled={busy} onClick={() => void onHumanDecision(run.pendingHumanNodeId!, 'approve', humanFeedback)}>
              批准继续下一节点
            </button>
            <button type="button" className="st-btn st-btn-ghost st-btn-sm" disabled={busy || !humanFeedback.trim()} onClick={() => void onHumanDecision(run.pendingHumanNodeId!, 'revise', humanFeedback)}>
              提交意见重跑本节点
            </button>
            <button type="button" className="st-btn st-btn-danger-ghost st-btn-sm" disabled={busy} onClick={() => void onHumanDecision(run.pendingHumanNodeId!, 'reject', humanFeedback)}>
              驳回并停止
            </button>
          </div>
        </section>
      )}

      {sseEvents.length > 0 && (
        <section className="st-card st-sse-feed" data-testid="sse-event-feed">
          <header className="st-card-head">
            <h3>实时 SSE 事件流（最近 {sseEvents.length} 条）</h3>
          </header>
          <div className="st-sse-list">
            {sseEvents.slice(-8).reverse().map(ev => (
              <div key={`${ev.seq}-${ev.timestamp}`} className="st-sse-row">
                <code>#{ev.seq}</code>
                <span className="st-sse-type">{ev.eventType}</span>
                {ev.nodeId && <code>{ev.nodeId}</code>}
                <span>{ev.message || ev.status || '事件已同步'}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {run.brownfieldDiff && (
        <section className="st-card" data-testid="brownfield-diff-card">
          <header className="st-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h3><GitBranch size={15} /> 存量仓库隔离 Worktree 增量 Diff</h3>
              {run.brownfieldTechStack && (
                <span className="st-ni-badge">{run.brownfieldTechStack}</span>
              )}
              {run.parallelIntegration?.enabled && (
                <span className="st-ni-badge st-st-passed">
                  多 Worktree 并行 · {run.parallelIntegration.workerCount} 路
                </span>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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
                {run.parallelIntegration.conflicts.length > 0 ? (
                  <span className="st-ni-badge st-st-failed">冲突：{run.parallelIntegration.conflicts.join(', ')}</span>
                ) : (
                  <span className="st-ni-badge st-st-passed">无冲突自动合并</span>
                )}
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
      )}

      {previewAvailable && previewActive && previewUrl && (
        <section className="st-preview-banner" data-testid="agentic-preview-banner" aria-label="受控在线预览">
          <div className="st-preview-banner-info">
            <strong>受控在线预览运行中</strong>
            <span>已解包并在隔离沙盒中启动：</span>
            <a href={previewUrl} target="_blank" rel="noopener noreferrer"><code>{previewUrl}</code></a>
          </div>
          <button type="button" className="st-btn st-btn-ghost" onClick={() => onTogglePreview(false)} disabled={busy}>
            <Square size={13} /> 停止预览
          </button>
        </section>
      )}

      {ad?.releaseGate?.status === 'conditional_passed' && (ad.releaseGate.warnings?.length ?? 0) > 0 && (
        <section className="st-card st-warning-banner" role="status" data-testid="release-gate-warning">
          <header className="st-card-head">
            <h3><AlertTriangle size={15} /> 有条件交付告警（部分准出项未验证或跳过）</h3>
          </header>
          <ul className="st-bullet-list">
            {ad.releaseGate.warnings!.map((warning, idx) => (
              <li key={idx}>{warning}</li>
            ))}
          </ul>
        </section>
      )}

      {/* Visual Closed-Loop Execution & Gate Pipeline Flowchart */}
      <ExecutionFlowChart
        run={run}
        automatic={automatic}
        downloadUrl={downloadUrl}
        busy={busy}
        onRetryArchive={onRetryArchive}
        onPrdDecision={onPrdDecision}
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

      {canIterate && (
        <section className="st-card st-iterate-card" data-testid="agentic-iterate-section" aria-label="基于当前版本继续修改">
          <header className="st-card-head">
            <h3><Sparkles size={15} /> 基于当前版本继续修改与美化</h3>
            <span className="st-mono-muted">保留原版本与 ZIP，基于已有源码定点增量修改并重新验收</span>
          </header>
          <form
            className="st-iterate-form"
            onSubmit={event => {
              event.preventDefault();
              const text = iterateFeedback.trim();
              if (!text || !iterateConfirmed || busy) return;
              onIterate(text);
              setIterateFeedback('');
              setIterateConfirmed(false);
            }}
          >
            <textarea
              className="st-iterate-input"
              data-testid="agentic-iterate-input"
              rows={3}
              maxLength={8000}
              value={iterateFeedback}
              onChange={event => setIterateFeedback(event.target.value)}
              placeholder="例如：优化整体配色与留白层次、增加导出 CSV 功能，或在顶部新增统计筛选栏…"
              disabled={busy}
            />
            <div className="st-iterate-foot">
              <label className="st-iterate-consent">
                <input
                  type="checkbox"
                  data-testid="agentic-iterate-consent"
                  checked={iterateConfirmed}
                  onChange={event => setIterateConfirmed(event.target.checked)}
                  disabled={busy}
                />
                <span>确认调用模型并创建新的增量迭代运行</span>
              </label>
              <button
                type="submit"
                className="st-btn st-btn-primary"
                data-testid="agentic-iterate-submit"
                disabled={busy || !iterateConfirmed || !iterateFeedback.trim()}
              >
                <Sparkles size={14} /> 启动增量修改
              </button>
            </div>
          </form>
        </section>
      )}

      {downloadReady && ad?.engine === 'agentic' && (
        <section className="st-card st-manifest-card" aria-label="交付源码清单与在线看码">
          <header className="st-card-head">
            <h3><FileArchive size={15} /> 交付源码清单、在线看码与 SHA-256 验签</h3>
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
                  <button
                    key={cat}
                    type="button"
                    className={`st-pill-btn${fileCategory === cat ? ' is-active' : ''}`}
                    onClick={() => setFileCategory(cat)}
                  >
                    {cat === 'all' ? `全部 (${activeManifest.totalFiles})`
                      : cat === 'source' ? `业务源码 (${activeManifest.counts.source})`
                        : cat === 'runtime' ? `受控运行时 (${activeManifest.counts.runtime})`
                          : `交付元数据 (${activeManifest.counts.delivery})`}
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
                            <button
                              type="button"
                              className="st-file-link"
                              data-archive-file={file.path}
                              onClick={() => void inspectFile(file.path)}
                            >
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
                    <button
                      type="button"
                      className="st-btn st-btn-ghost"
                      onClick={() => setFileViewer({ path: '', loading: false, error: '', content: '' })}
                    >
                      收起
                    </button>
                  </div>
                  {fileViewer.loading && <p className="st-mono-muted">正在读取文件…</p>}
                  {fileViewer.error && <p className="st-error-inline" role="alert">{fileViewer.error}</p>}
                  {!fileViewer.loading && !fileViewer.error && <pre className="st-file-code">{fileViewer.content}</pre>}
                </div>
              )}
            </div>
          ) : (
            <p className="st-mono-muted">点击右上角按钮在线核验交付包 SHA-256 并直接查看生成的业务源码与独立测试脚本。</p>
          )}
        </section>
      )}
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
  const [activeReportName, setActiveReportName] = useState<'executive-summary.md' | 'rtm-matrix.md' | 'integration-test-report.md' | 'psp-postmortem.md'>('executive-summary.md');
  const events = run?.events ?? [];
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const attempts = ad?.attempts ?? [];
  const rtm = run?.rtm ?? ad?.rtm ?? null;
  const psp = run?.psp ?? ad?.psp ?? null;
  const reportArtifacts = useMemo(() => {
    const names = ['executive-summary.md', 'rtm-matrix.md', 'integration-test-report.md', 'psp-postmortem.md'] as const;
    return names
      .map(name => (run?.artifacts ?? []).find(a => a.name === name))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
  }, [run?.artifacts]);
  const selectedReport = reportArtifacts.find(a => a.name === activeReportName) ?? reportArtifacts[0] ?? null;

  const filteredEvents = useMemo(() => (
    onlyIssues ? events.filter(e => e.level === 'error' || e.level === 'warn') : events
  ), [events, onlyIssues]);

  if (!run) {
    return (
      <div className="st-empty">
        <Activity size={28} strokeWidth={1.5} />
        <h3>暂无运行观测记录</h3>
        <p>每次运行的阶段耗时、模型调用、RTM 需求追踪矩阵、PSP 度量与返工轨迹都会沉淀在这里，支持事后复盘。</p>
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

      {psp && (
        <section className="st-card" data-testid="psp-metrics-card" aria-label="PSP 过程度量摘要">
          <header className="st-card-head">
            <h3>PSP 过程度量摘要（Size / Effort / Quality / Schedule）</h3>
            <span className="st-mono-muted">
              {psp.size.totalSloc} SLOC · 测试比 {psp.size.testToCodeRatio} · 缺陷 {psp.quality.closedDefects}/{psp.quality.totalDefects} 关闭 · DD {psp.quality.defectDensity}/KLOC
            </span>
          </header>
          <div className="st-psp-effort-wrap">
            <div className="st-psp-bar" aria-label="阶段耗时占比条">
              <div className="st-psp-seg is-design" style={{ width: `${Math.max(4, psp.effort.analysisDesignPct)}%` }}>
                {psp.effort.analysisDesignPct >= 14 ? `分析设计 ${psp.effort.analysisDesignPct}%` : ''}
              </div>
              <div className="st-psp-seg is-coding" style={{ width: `${Math.max(4, psp.effort.codingPct)}%` }}>
                {psp.effort.codingPct >= 14 ? `编码 ${psp.effort.codingPct}%` : ''}
              </div>
              <div className="st-psp-seg is-verify" style={{ width: `${Math.max(4, psp.effort.verificationReviewPct)}%` }}>
                {psp.effort.verificationReviewPct >= 14 ? `测试审查 ${psp.effort.verificationReviewPct}%` : ''}
              </div>
            </div>
            <div className="st-psp-legend">
              <span><i className="is-design" /> 需求/设计/评审：{psp.effort.analysisDesignPct}% ({formatDuration(psp.effort.analysisDesignMs)})</span>
              <span><i className="is-coding" /> 编码与自检：{psp.effort.codingPct}% ({formatDuration(psp.effort.codingMs)})</span>
              <span><i className="is-verify" /> 接口/E2E/审查/交付：{psp.effort.verificationReviewPct}% ({formatDuration(psp.effort.verificationReviewMs)})</span>
            </div>
          </div>
          {psp.pipRecommendations.length > 0 && (
            <ul className="st-psp-pip-list">
              {psp.pipRecommendations.map((rec, idx) => <li key={idx}>{rec}</li>)}
            </ul>
          )}
        </section>
      )}

      {rtm && rtm.rows.length > 0 && (
        <section className="st-card" data-testid="rtm-matrix-card" aria-label="RTM 全链路需求追踪矩阵">
          <header className="st-card-head">
            <h3>RTM 全链路需求追踪矩阵（PRD → REQ → TASK → 源码 → 测试）</h3>
            <div className="st-flow-badges">
              <span className="st-flow-pill">设计覆盖 {rtm.summary.designCoveragePct}%</span>
              <span className="st-flow-pill">实现覆盖 {rtm.summary.implCoveragePct}%</span>
              <span className={`st-flow-pill ${rtm.summary.verificationPassPct === 100 ? 'st-pill-ok' : 'st-pill-warn'}`}>
                验证通过 {rtm.summary.verificationPassPct}%
              </span>
            </div>
          </header>
          <div className="st-manifest-table-wrap">
            <table className="st-manifest-table" data-testid="rtm-matrix-table">
              <thead>
                <tr>
                  <th>PRD</th>
                  <th>REQ</th>
                  <th>优先级</th>
                  <th>需求标题</th>
                  <th>关联任务</th>
                  <th>落盘源码</th>
                  <th>测试矩阵</th>
                  <th>实测结果</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {rtm.rows.map(row => (
                  <tr key={row.reqId}>
                    <td><code>{row.prdId}</code></td>
                    <td><code>{row.reqId}</code></td>
                    <td><code>{row.priority}</code></td>
                    <td>{row.reqTitle}</td>
                    <td><code>{row.taskIds.join(', ') || '—'}</code></td>
                    <td><code>{row.sourceFiles.join(', ') || '—'}</code></td>
                    <td><code>{row.testMatrixIds.join(', ') || '—'}</code></td>
                    <td>{row.executionSummary}</td>
                    <td>
                      <span className={`st-ni-badge st-st-${row.status === 'verified' ? 'passed' : 'failed'}`}>
                        {row.status === 'verified' ? '已验证' : row.status === 'failed' ? '失败' : '未覆盖'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {reportArtifacts.length > 0 && selectedReport && (
        <section className="st-card" data-testid="se-formal-reports-card" aria-label="正式软件工程交付报告">
          <header className="st-card-head">
            <div className="st-segmented st-segmented-sm" role="tablist">
              {reportArtifacts.map(art => (
                <button
                  key={art.name}
                  type="button"
                  role="tab"
                  aria-selected={selectedReport.name === art.name}
                  onClick={() => setActiveReportName(art.name as typeof activeReportName)}
                >
                  {art.name === 'executive-summary.md'
                    ? '一页决策摘要'
                    : art.name === 'rtm-matrix.md'
                      ? 'RTM 追踪矩阵'
                      : art.name === 'integration-test-report.md'
                        ? '集成测试报告'
                        : 'PSP & 复盘报告'}
                </button>
              ))}
            </div>
            <a
              className="st-btn st-btn-sm st-btn-ghost"
              href={`/api/projects/${encodeURIComponent(run.projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(selectedReport.name)}?download=1`}
              download={selectedReport.name}
            >
              <Download size={13} /> {selectedReport.name}
            </a>
          </header>
          <article
            className="st-md st-ni-md"
            dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(selectedReport.content) }}
          />
        </section>
      )}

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
