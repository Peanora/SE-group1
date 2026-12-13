import { canDownload } from './delivery';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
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
import { currentStage, stageName } from './ExecutionFlowChart';
import { executionDetail, resultLabel, summarizeCoverage, verifiedCount } from './coverage';
import { NodeInspector } from './NodeInspector';
import type { ArchiveManifest, AutomaticDeliveryStatus, CheckpointRecord, ProjectDetail, RunRecord, SseEventFrame, StudioViewId } from './types';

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
  showSpec,
  onMeeting,
  onBaseline,
  project,
  run,
  busy,
  onSaveSource,
  onStartDelivery,
}: {
  project: ProjectDetail;
  run: RunRecord | null;
  busy: boolean;
  showSpec: boolean;
  onMeeting: () => void;
  onBaseline: () => void;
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
    <div className="st-split-view tf-reading">
      {!showSpec && <section className="st-pane">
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

          <div className="tf-source-info">
            <div><strong>{run?.nodeTraces?.meeting?.meetingAudit ? '本轮需求讨论' : '从原始需求到设计规格'}</strong>
              <p>{run?.sourceRevision && run.sourceRevision !== (project.sourceVersion?.revision ?? project.currentSourceRevision)
                ? '需求已有新版本，当前运行仍对应以前的原文。'
                : run?.workflowTemplate === 'fast' ? '本轮选择了快速流程，未开启需求讨论。'
                : '标准流程先由产品、架构和测试三方讨论，确认范围后生成设计规格。'}</p>
            </div>
            {run && <button type="button" className="st-btn st-btn-ghost" onClick={onMeeting}>查看会议</button>}
          </div>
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
      </section>}

      {showSpec && <section className="st-pane">
        <header className="st-pane-head">
          <div className="st-pane-title">
            <ShieldCheck size={15} />
            <h2>设计规格</h2>
            {run && <button type="button" className="tf-link" onClick={onBaseline}>查看需求规格</button>}
            {run?.nodeTraces?.meeting?.meetingAudit && <button type="button" className="tf-link" onClick={onMeeting}>追溯需求会议</button>}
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
              {run && run.automaticDelivery?.status === 'awaiting_prd_approval' ?
                <button type="button" className="st-btn st-btn-primary" onClick={onMeeting}>先确认需求范围</button> :
                <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery} disabled={busy}>启动工作流</button>}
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
      </section>}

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
  view, pinnedStage, onStageSelect,
  onRetryNode,
  project,
  run,
  automatic,
  busy,
  sseConnected = false,
  sseEvents = [],
  onStartDelivery,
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
  view: StudioViewId;
  pinnedStage: string;
  onStageSelect: (id: string) => void;
  onRetryNode: (nodeId: string, feedback: string) => Promise<void>;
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
  const downloadReady = canDownload(ad);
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
  const [checkpointId, setCheckpointId] = useState('');
  useEffect(() => setHumanFeedback(''), [run?.pendingHumanNodeId, run?.id]);

  const copyText = (val: string) => {
    if (!navigator.clipboard) return onToast('浏览器不支持剪贴板，请手动复制');
    void navigator.clipboard.writeText(val).then(() => onToast('已复制到剪贴板'), () => onToast('复制失败，请检查浏览器权限'));
  };

  if (!run) {
    return (
      <div className="st-empty">
        <PackageCheck size={28} strokeWidth={1.5} />
        <h3>{view === 'meeting' ? '还没有需求会议' : view === 'prd' ? '还没有需求规格' : '准备开始第一轮交付'}</h3>
        <p>选择标准流程，产品、架构和测试三方会按需求提出建议。你可以确认范围，也可以带着修改意见重新讨论。</p>
        <button type="button" className="st-btn st-btn-primary" onClick={onStartDelivery}>启动工作流</button>
      </div>
    );
  }

  const here = stageName(currentStage(run, ad));
  const canRelease = isPassed && downloadReady;
  const failed = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {}).filter(n => n.status === 'failed');
  const failureLabel = failed.length > 1 ? failed.map(n => stageName(n.nodeId)).join('、') + '未通过' : here + '未通过';
  const detailOnly = canRelease && run.executionMode !== 'brownfield'
    && (view === 'meeting' || view === 'prd' || view === 'testing' || (view === 'execution' && !!pinnedStage && pinnedStage !== 'release'));
  const remaining = canRelease ? summarizeCoverage(run.rtm ?? ad?.rtm).gaps.length : 0;
  const headline = canRelease ? (remaining ? '核心验收通过，可下载' : '验收通过，可以交付') : isAwaitingPrd ? '请确认需求范围'
    : isAwaitingHuman ? '请审核' + here : isPaused ? '已暂停在' + here
      : isRunning ? here + '进行中' : isFailed ? failureLabel : isPassed ? '本轮已结束' : '等待执行';
  const state = canRelease ? 'passed' : isFailed ? 'failed' : isAwaitingPrd || isAwaitingHuman ? 'waiting' : isRunning ? 'running' : 'idle';
  const StatusIcon = canRelease ? CheckCircle2 : isFailed ? XCircle : isAwaitingHuman || isAwaitingPrd ? AlertCircle : isRunning ? Loader2 : Clock;
  const info = run.executionMode === 'brownfield' ? '已有仓库' : ad?.workflowTemplate === 'fast' ? '快速流程' : '标准流程';
  const activeTasks = Object.values(ad?.taskStatuses ?? run.taskStatuses ?? {});
  const doneTasks = activeTasks.filter(t => t.status === 'passed').length;
  const tracesList = Object.values(ad?.nodeTraces ?? run.nodeTraces ?? {}).filter(n => n.status !== 'skipped');
  const passedStages = tracesList.filter(n => n.status === 'passed').length;
  const stageTotal = Math.max(tracesList.length, 1);
  const progressPct = Math.round((passedStages / stageTotal) * 100);
  const selectedCheckpoint = checkpoints.find(c => c.id === checkpointId) ?? checkpoints[0];
  return (
    <div className="st-scroll-pane tf-execution">
      {(!detailOnly || previewActive) && <section className={'tf-run-head is-' + state}>
        <div className="tf-run-main">
          <span className="tf-run-medallion" aria-hidden="true">
            <StatusIcon size={21} className={isRunning ? 'st-spin' : ''} strokeWidth={2} />
          </span>
          <div className="tf-run-main-text">
            <div className="tf-run-title-row">
              <h2>{headline}</h2>
              {tracesList.length > 0 && (
                <span className="tf-run-progress-pill">
                  <i style={{ width: `${progressPct}%` }} />
                  <b>{passedStages}/{tracesList.length} 阶段</b>
                </span>
              )}
            </div>
            <div className="tf-meta">
              <span>{info} {run.workflowVersionTag}</span>
              {activeTasks.length > 0 && <span>任务 {doneTasks} / {activeTasks.length}</span>}
              {ad?.durationMs ? <span>{formatDuration(ad.durationMs)}</span> : null}
              {usage?.calls ? <span>{usage.calls} 次调用</span> : null}
              {!!remaining && <span className="tf-gap-note">还有 {remaining} 项需求待核对</span>}
              {sseConnected && <span className="tf-live" data-testid="sse-live-pill">实时更新</span>}
            </div>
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
          {selectedCheckpoint && run.worktreePath && onRollbackCheckpoint && !isRunning && (
            <>
              <select className="tf-checkpoint" aria-label="选择要回滚的检查点" value={selectedCheckpoint.id} onChange={e => setCheckpointId(e.target.value)}>
                {checkpoints.map(c => <option key={c.id} value={c.id}>{c.gitTag}</option>)}
              </select>
              <button type="button" className="st-btn st-btn-ghost" data-testid="run-rollback-btn"
                onClick={() => {
                  if (window.confirm('将工作副本回滚至 ' + selectedCheckpoint.gitTag + '？当前内容会保留恢复引用。')) void onRollbackCheckpoint(selectedCheckpoint.id);
                }} disabled={busy}>
                <RotateCcw size={13} /> 回滚
              </button>
            </>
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
        </div>
        {ad?.error ? <details className="tf-run-error" data-testid="run-error-detail">
          <summary>查看中断原因</summary>
          <p>{safeTrace(ad.error)}</p>
        </details> : isRunning && ad?.message && <p role="status" className="tf-run-message">{safeTrace(ad.message)}</p>}
      </section>}

      {isAwaitingHuman && run.pendingHumanNodeId && onHumanDecision && (
        <section className="st-card st-human-gate-card" data-testid="generic-human-gate">
          <header className="st-card-head">
            <h3>确认{stageName(run.pendingHumanNodeId)}结果</h3>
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

      <NodeInspector run={run} automatic={ad} view={view} pinnedStage={pinnedStage} onStageSelect={onStageSelect} busy={busy} onPrdDecision={onPrdDecision} onRetryNode={onRetryNode} />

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

      {!detailOnly && <details className="tf-run-archive">
        <summary>模型用量和版本记录<span>{usage?.calls ?? 0} 次调用</span></summary>
        <div className="tf-usage">
          <div><h3>用量明细</h3>
            <p>已记录输入 {usage?.inputTokens?.toLocaleString() ?? '—'}、输出 {usage?.outputTokens?.toLocaleString() ?? '—'} tokens，{usage?.unknownUsageCalls ?? 0} 次用量未知。</p>
            {Object.entries(usage?.byRole || {}).map(([id, row]) => <div key={id} className="st-kv-row">
              <span>{ROLE_LABELS[id] || id}</span><span>{row.calls} 次　{row.durationMs ? formatDuration(row.durationMs) : ''}</span>
            </div>)}
          </div>
          <div><h3>版本指纹</h3>
            {[
              ['需求快照', run.sourceRevision], ['设计规格', run.specRevision ?? ad?.specRevision],
              ['任务编排', run.planRevision ?? ad?.planRevision], ['候选提交', ad?.delivery?.candidateCommit ?? lastAttempt?.candidateCommit],
              ['交付 ZIP', ad?.delivery?.sha256],
            ].map(([label, value]) => value && <div key={label} className="st-kv-row">
              <span>{label}</span><button type="button" className="tf-link" title={value} onClick={() => copyText(value)}>
                {String(value).slice(0, 12)}<Copy size={13} />
              </button></div>)}
          </div>
        </div>
        {attempts.map((att, i) => <p key={att.attemptId}>第 {i + 1} 轮　{att.candidateCommit?.slice(0, 9)}　{att.routing === 'accepted' ? '通过' : att.routing || att.status}
          {att.http && '　接口通过 ' + att.http.passed + ' 条'}{att.browser && '　浏览器通过 ' + att.browser.passed + ' 条'}</p>)}
      </details>}
      {!detailOnly && sseEvents.length > 0 && <details className="tf-run-archive" data-testid="sse-event-feed">
        <summary>实时事件<span>最近 {sseEvents.length} 条</span></summary>
        {[...sseEvents].reverse().map((ev, i) => <div key={i} className="st-sse-row">
          <span>{formatTime(ev.timestamp, true)}</span><span>{ev.eventType}</span><span>{ev.nodeId && stageName(ev.nodeId)}</span>
        </div>)}
      </details>}

      {!detailOnly && canIterate && (
        <section className="st-card st-iterate-card" data-testid="agentic-iterate-section" aria-label="基于当前版本继续修改">
          <header className="st-card-head">
            <h3><Sparkles size={15} /> 从当前版本继续开发</h3>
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

      {!detailOnly && downloadReady && ad?.engine === 'agentic' && (
        <section className="st-card st-manifest-card" aria-label="交付源码清单与在线看码">
          <header className="st-card-head">
            <h3><FileArchive size={15} /> 交付文件</h3>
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
            <p className="st-mono-muted">加载清单会先核对 ZIP 指纹，再显示源码与独立测试脚本。</p>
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
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [scope, setScope] = useState<'all' | 'functional' | 'nfr' | 'gaps'>('all');
  const [activeReportName, setActiveReportName] = useState<'rtm-matrix.md' | 'integration-test-report.md' | 'psp-postmortem.md'>('rtm-matrix.md');
  const events = run?.events ?? [];
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const attempts = ad?.attempts ?? [];
  const rtm = run?.rtm ?? ad?.rtm ?? null;
  const psp = run?.psp ?? ad?.psp ?? null;
  const coverage = summarizeCoverage(rtm);
  const { gaps, nfr, functional } = coverage;
  const scopes = [['all', '全部'], ['functional', '功能'], ['nfr', '非功能'], ['gaps', '待核对']] as const;
  const filter = scope === 'nfr' && !nfr.length ? 'all' : scope;
  const records = (run?.artifacts ?? []).filter(artifact => !artifact.versionOf);
  const pending = gaps.length;
  const summary = [functional.length && '功能 ' + verifiedCount(functional) + '/' + functional.length,
    nfr.length && '非功能 ' + verifiedCount(nfr) + '/' + nfr.length].filter(Boolean).join('　·　');
  const reportArtifacts = useMemo(() => {
    const names = ['rtm-matrix.md', 'integration-test-report.md', 'psp-postmortem.md'] as const;
    return names
      .map(name => (run?.artifacts ?? []).find(a => a.name === name))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
  }, [run?.artifacts]);
  const selectedReport = reportArtifacts.find(a => a.name === activeReportName) ?? reportArtifacts[0] ?? null;

  const filteredEvents = useMemo(() => (
    onlyIssues ? events.filter(e => e.level === 'error' || e.level === 'warn') : events
  ), [events, onlyIssues]);
  const recentEvents = showAllEvents ? filteredEvents : filteredEvents.slice(-12);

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
    <div id="studio-trace-host" className="st-scroll-pane tf-history-pane">
      <div className="tf-heading-line"><h2>运行复盘</h2>
        {rtm && <span className={'tf-state is-' + (gaps.length ? 'awaiting_approval' : 'passed')}>
          {summary || '暂无需求'}{pending ? '　·　' + pending + ' 条待核对' : ''}
        </span>}
      </div>
      <div className="st-metrics-grid">
        <div className="st-metric-card">
          <div className="st-metric-label">累计执行（含重试）</div>
          <div className="st-metric-value">{formatDuration(ad?.durationMs)}</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">模型调用</div>
          <div className="st-metric-value">{ad?.usage?.calls ?? 0} 次</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">本次验收轮次</div>
          <div className="st-metric-value">{attempts.length} 轮</div>
        </div>
        <div className="st-metric-card">
          <div className="st-metric-label">当前产物</div>
          <div className="st-metric-value">{records.length} 份</div>
        </div>
      </div>

      {psp && (
        <section className="st-card" data-testid="psp-metrics-card" aria-label="PSP 过程度量摘要">
          <header className="st-card-head">
            <h3>阶段用时与质量</h3>
            <span className="st-mono-muted">
              {psp.size.totalSloc} SLOC · 测试比 {psp.size.testToCodeRatio} · 缺陷 {psp.quality.closedDefects}/{psp.quality.totalDefects} 关闭 · DD {psp.quality.defectDensity}/KLOC
            </span>
          </header>
          <div className="st-psp-effort-wrap">
            <small className="tf-timing-label">按各节点最近一次记录统计，共 {formatDuration(psp.effort.tracedTotalMs)}。此前重试用时计入累计执行。</small>
            <div className="st-psp-bar" aria-label="阶段耗时占比条">
              <div className="st-psp-seg is-design" style={{ width: `${psp.effort.analysisDesignPct}%` }}>
                {psp.effort.analysisDesignPct >= 14 ? `分析设计 ${psp.effort.analysisDesignPct}%` : ''}
              </div>
              <div className="st-psp-seg is-coding" style={{ width: `${psp.effort.codingPct}%` }}>
                {psp.effort.codingPct >= 14 ? `编码 ${psp.effort.codingPct}%` : ''}
              </div>
              <div className="st-psp-seg is-verify" style={{ width: `${psp.effort.verificationReviewPct}%` }}>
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
            <h3>需求追踪</h3>
            <div className="st-flow-badges">
              <span className="st-flow-pill">功能设计 {rtm.summary.designCoveragePct}%</span>
              <span className="st-flow-pill">功能实现 {rtm.summary.implCoveragePct}%</span>
              <span className={'st-flow-pill ' + (verifiedCount(functional) === functional.length ? 'st-pill-ok' : 'st-pill-warn')}>
                功能验证 {verifiedCount(functional)} / {functional.length}
              </span>
              {!!nfr.length && <span className={'st-flow-pill ' + (verifiedCount(nfr) === nfr.length ? 'st-pill-ok' : 'st-pill-warn')}>
                非功能验证 {verifiedCount(nfr)} / {nfr.length}
              </span>}
            </div>
          </header>
          <div className="tf-rtm-filters" role="group" aria-label="按需求类型或验证结果筛选">
            {scopes.map(([key, label]) => key === 'nfr' && !nfr.length ? null :
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => setScope(key)}>
                {label} <span>{coverage[key].length}</span>
              </button>)}
          </div>
          <div className="st-manifest-table-wrap">
            <table className="st-manifest-table tf-trace-table" data-testid="rtm-matrix-table">
              <thead>
                <tr>
                  <th>需求与实现</th>
                  <th>优先级</th>
                  <th>实测结果</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {!coverage[filter].length && <tr><td colSpan={4}>{filter === 'gaps' ? '全部需求已验证' : '暂无此类需求'}</td></tr>}
                {coverage[filter].map(row => (
                  <tr key={row.reqId}>
                    <td><details>
                      <summary><strong>{row.reqTitle}</strong> <small>{row.reqId}</small></summary>
                      <dl>
                        <dt>需求文档</dt><dd>{row.prdId || '尚未关联'}</dd>
                        <dt>关联任务</dt><dd>{row.taskIds.join('、') || '尚未关联'}</dd>
                        <dt>对应源码</dt><dd>{row.sourceFiles.join('、') || '尚未关联'}</dd>
                        <dt>测试矩阵</dt><dd>{row.testMatrixIds.join('、') || '尚未关联'}</dd>
                        {!!row.caseNames?.length && <><dt>执行用例</dt><dd>{row.caseNames.join('、')}</dd></>}
                      </dl>
                    </details></td>
                    <td>{row.priority}</td>
                    <td>{executionDetail(row)}</td>
                    <td>
                      <span className={`st-ni-badge st-st-${row.status === 'verified' ? 'passed' : row.status === 'failed' ? 'failed' : 'pending'}`}>
                        {resultLabel(row)}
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
            <h3>正式报告</h3>
            <div className="st-segmented st-segmented-sm" role="tablist" aria-label="选择报告">
              {reportArtifacts.map(art => (
                <button
                  key={art.name}
                  type="button"
                  role="tab"
                  aria-selected={selectedReport.name === art.name}
                  onClick={() => { setActiveReportName(art.name as typeof activeReportName); setShowReport(true); }}
                >
                  {art.name === 'rtm-matrix.md' ? '需求追踪' : art.name === 'integration-test-report.md' ? '集成测试' : '过程复盘'}
                </button>
              ))}
            </div>
            <button className="tf-link" type="button" aria-expanded={showReport} onClick={() => setShowReport(!showReport)}>
              {showReport ? '收起正文' : '查看正文'}
            </button>
            <a
              className="st-btn st-btn-sm st-btn-ghost"
              href={`/api/projects/${encodeURIComponent(run.projectId)}/runs/${encodeURIComponent(run.id)}/artifacts/${encodeURIComponent(selectedReport.name)}?download=1`}
              download={selectedReport.name}
            >
              <Download size={13} /> 下载报告
            </a>
          </header>
          {showReport && <article
            className="st-md st-ni-md"
            dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(selectedReport.content) }}
          />}
        </section>
      )}

      <section className="st-card">
        <header className="st-card-head">
          <h3>运行记录（{filteredEvents.length}）</h3>
          {filteredEvents.length > 12 && <button className="tf-link" type="button" onClick={() => setShowAllEvents(!showAllEvents)}>
            {showAllEvents ? '只看最近 12 条' : '展开全部记录'}
          </button>}
          <label className="st-inline-check">
            <input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} />
            <span>仅看异常与警告</span>
          </label>
        </header>

        {filteredEvents.length === 0 ? (
          <p className="st-muted-empty">暂无匹配的观测事件。</p>
        ) : (
          <ol className="st-timeline">
            {recentEvents.map((ev, idx) => (
              <li key={`${ev.sequence ?? idx}-${ev.time}`} className={`st-timeline-item st-lvl-${ev.level || 'info'}`}>
                <span className="st-tl-dot" aria-hidden="true">
                  {ev.level === 'error' ? <AlertCircle size={12} /> : null}
                </span>
                <span className="st-tl-time">{formatTime(ev.time)}</span>
                {ev.stageId && <span className="st-tl-stage">{STAGE_LABELS[ev.stageId] || ev.stageId}</span>}
                <span className="st-tl-msg">{safeTrace(ev.message)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
