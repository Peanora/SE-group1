import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronsUpDown,
  CloudUpload,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  Maximize2,
  Play,
  Plus,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
} from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { formatDuration, formatTime } from './api';
import { canDownload } from './delivery';
import { currentStage } from './ExecutionFlowChart';
import { BrandMark, runStatusText } from './Sidebar';
import { WORKSPACES } from './workspace-nav';
import type {
  AutomaticDeliveryStatus,
  ProjectDetail,
  ProjectSummary,
  RunRecord,
  SseEventFrame,
  StudioViewId,
  WorkspaceId,
} from './types';

const SAMPLE_SEED = `# 活动报名系统

搭建轻量级活动报名 Web 应用：
1. 管理员可发布活动（名称、时间、名额上限、截止时间）并实时展示剩余名额。
2. 参与者凭手机号或邮箱报名，同一活动禁止重复提交；名额满时自动转为候补队列并提示排位。
3. 超过 30 分钟未确认的待支付报名单自动释放名额并触发候补转正；支持按状态筛选导出 CSV。
4. 零外部数据库依赖，本地持久化落盘，重启后活动与报名数据不丢失。`;

type NodeStateTone = 'passed' | 'running' | 'warn' | 'fail' | 'pending' | 'skipped';

function resolveTone(status?: string): NodeStateTone {
  if (!status) return 'pending';
  if (status === 'passed' || status === 'completed' || status === 'succeeded') return 'passed';
  if (status === 'running' || status === 'queued') return 'running';
  if (status === 'failed' || status === 'stopped' || status === 'interrupted') return 'fail';
  if (status === 'awaiting_approval' || status === 'awaiting_human' || status === 'awaiting_prd_approval' || status === 'paused') return 'warn';
  if (status === 'skipped') return 'skipped';
  return 'pending';
}

function excerptText(raw: string, maxLen = 96): string {
  const clean = raw
    .replace(/^#+\s*/gm, '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '暂无需求正文，点击进入编辑或补充。';
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}…` : clean;
}

function latestLogPreview(run: RunRecord | null, ad: AutomaticDeliveryStatus | null, sseEvents: SseEventFrame[]): string {
  if (sseEvents.length > 0) {
    const last = sseEvents[sseEvents.length - 1];
    if (last?.message) return safeTrace(last.message);
  }
  if (ad?.message) return safeTrace(ad.message);
  const events = run?.events ?? [];
  if (events.length > 0) {
    const lastEv = events[events.length - 1];
    if (lastEv?.message) return safeTrace(lastEv.message);
  }
  const traces = ad?.nodeTraces ?? run?.nodeTraces ?? {};
  const activeId = run ? currentStage(run, ad) : '';
  const activeLogs = traces[activeId]?.logs;
  if (activeLogs?.length) {
    const lastLine = activeLogs[activeLogs.length - 1];
    if (lastLine?.message) return safeTrace(lastLine.message);
  }
  return run ? '点击查看全链路终端日志与上下文统计' : '等待启动运行';
}

function OuterFloatingCorners({
  projects,
  project,
  sortedRuns,
  currentRun,
  automatic,
  busy,
  canStart,
  isRunActive,
  awaiting,
  downloadUrl,
  onSelectProject,
  onNewProject,
  onDeleteProject,
  onSelectRun,
  onSelectWorkspace,
  onOpenWorkflowConfig,
  onOpenPalette,
  onStartDelivery,
  onStopDelivery,
}: {
  projects: ProjectSummary[];
  project: ProjectDetail | null;
  sortedRuns: RunRecord[];
  currentRun: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  canStart: boolean;
  isRunActive: boolean;
  awaiting: boolean;
  downloadUrl: string | null;
  onSelectProject: (id: string) => void;
  onNewProject: () => void;
  onDeleteProject: (target: ProjectSummary) => void;
  onSelectRun: (runId: string) => void;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  onOpenWorkflowConfig: () => void;
  onOpenPalette: () => void;
  onStartDelivery: () => void;
  onStopDelivery: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);
  const ad = automatic ?? currentRun?.automaticDelivery ?? null;

  useEffect(() => {
    if (!menuOpen && !settingsOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (menuOpen && menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
      if (settingsOpen && settingsRef.current && !settingsRef.current.contains(e.target as Node)) setSettingsOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [menuOpen, settingsOpen]);

  return (
    <>
      <header className="fl-float-header">
        {/* Top-Left: Minimal Floating Brand + Project Switcher + Run Pill */}
        <div className="fl-float-left">
          <div className="fl-proj-wrap" ref={menuRef}>
            <button
              type="button"
              className={`fl-float-pill fl-proj-pill${menuOpen ? ' is-open' : ''}`}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(v => !v)}
            >
              <BrandMark />
              <span className="fl-proj-pill-name">{project?.name || 'Taskflow'}</span>
              <ChevronsUpDown size={13} className="fl-muted-icon" />
            </button>

            {menuOpen && (
              <div className="fl-float-popover" role="listbox" aria-label="切换项目">
                <div className="fl-popover-list">
                  {projects.map(p => (
                    <div key={p.id} className={`fl-popover-row${p.id === project?.id ? ' is-active' : ''}`}>
                      <button
                        type="button"
                        className="fl-popover-item"
                        onClick={() => { onSelectProject(p.id); setMenuOpen(false); }}
                      >
                        <span>{p.name}</span>
                        {p.id === project?.id && <Check size={13} />}
                      </button>
                      <button
                        type="button"
                        className="fl-popover-del"
                        title={`删除 ${p.name}`}
                        aria-label={`删除 ${p.name}`}
                        onClick={() => { setMenuOpen(false); onDeleteProject(p); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                  {projects.length === 0 && <div className="fl-popover-empty">暂无项目</div>}
                </div>
                <button type="button" id="new-project" className="fl-popover-add" onClick={() => { setMenuOpen(false); onNewProject(); }}>
                  <Plus size={13} /> 新建项目
                </button>
              </div>
            )}
          </div>

          {sortedRuns.length > 0 && (
            <select
              id="run-select"
              className="fl-float-pill fl-run-pill"
              value={currentRun?.id ?? ''}
              onChange={e => onSelectRun(e.target.value)}
              aria-label="切换运行记录"
            >
              {sortedRuns.map((r, i) => (
                <option key={r.id} value={r.id} title={formatTime(r.createdAt, true)}>
                  #{sortedRuns.length - i} · {runStatusText(r, r.id === currentRun?.id ? automatic : null)}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Top-Center: Whisper-Light Links into Original Workbench Workspaces */}
        {project && (
          <nav className="fl-float-nav" aria-label="进入原工作台视图">
            {WORKSPACES.map(({ id, shortLabel }) => (
              <button
                key={id}
                type="button"
                data-workspace={id}
                className="fl-float-link"
                onClick={() => onSelectWorkspace(id)}
              >
                {shortLabel}
              </button>
            ))}
            <button
              type="button"
              data-workspace="workflow"
              className="fl-float-link"
              onClick={onOpenWorkflowConfig}
            >
              工作流
            </button>
          </nav>
        )}

        {/* Top-Right: Actions & Settings */}
        <div className="fl-float-right">
          <button
            type="button"
            id="open-command-palette"
            className="fl-float-pill fl-cmdk-pill"
            onClick={onOpenPalette}
            title="全局检索 (Ctrl+K)"
          >
            <Search size={13} /><kbd>Ctrl K</kbd>
          </button>

          {ad?.canRequestStop && (
            <button type="button" id="stop-automatic" className="fl-float-pill fl-danger-pill" onClick={onStopDelivery} disabled={busy}>
              <Square size={12} /> 停止
            </button>
          )}

          {downloadUrl && (
            <a id="automatic-download" className="fl-float-pill fl-pass-pill" href={downloadUrl}>
              <Download size={13} /> 下载源码
            </a>
          )}

          {project && !isRunActive && !awaiting && (
            <button
              type="button"
              id="start-automatic"
              className={`fl-float-pill${currentRun ? '' : ' fl-cta-pill'}`}
              disabled={!canStart || busy}
              onClick={onStartDelivery}
            >
              <Play size={13} /> {currentRun ? '新运行' : '启动工作流'}
            </button>
          )}

          <div className="fl-settings-wrap" ref={settingsRef}>
            <button
              type="button"
              className="fl-float-pill fl-icon-pill"
              title="模型与系统设置"
              aria-label="模型与系统设置"
              onClick={() => setSettingsOpen(v => !v)}
            >
              <Settings2 size={14} />
            </button>
            {settingsOpen && (
              <div className="fl-float-popover fl-settings-pop">
                <a href="/agent-settings.html">Agent 角色</a>
                <a href="/api-settings.html">API 服务</a>
                <a href="/factory.html?view=mcp">MCP 工具</a>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Narrow Mobile 4-Tab Bar (keeps 390px mobile zero-overflow & compatible) */}
      {project && (
        <nav className="st-mobile-tabs fl-mobile-tabs" aria-label="主工作区切换">
          {WORKSPACES.map(({ id, shortLabel }) => (
            <button key={id} type="button" data-mobile-workspace={id} onClick={() => onSelectWorkspace(id)}>
              {shortLabel}
            </button>
          ))}
        </nav>
      )}
    </>
  );
}

function FluidGenesisEmpty({
  project,
  busy,
  canStart,
  onCreateProject,
  onStartDelivery,
  onOpenView,
}: {
  project: ProjectDetail | null;
  busy: boolean;
  canStart: boolean;
  onCreateProject: (payload: { name?: string; filename: string; content?: string; fileBase64?: string }) => Promise<void>;
  onStartDelivery: () => void;
  onOpenView: (v: StudioViewId) => void;
}) {
  const [seedText, setSeedText] = useState('');
  const [filename, setFilename] = useState('requirements.md');
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleFile = async (file: File | null) => {
    if (!file) return;
    setError('');
    setFilename(file.name);
    if (/\.docx$/i.test(file.name)) {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      setFileBase64(btoa(binary));
      setSeedText('');
    } else {
      setFileBase64(null);
      setSeedText(await file.text());
    }
  };

  const handleIgniteNewProject = async () => {
    if (!fileBase64 && !seedText.trim()) {
      setError('请先输入一段想法，或导入 .md / .txt / .docx 文档。');
      return;
    }
    setError('');
    setCreating(true);
    try {
      const firstLine = seedText.trim().split('\n')[0]?.replace(/^#+\s*/, '').trim() ?? '';
      const inferredName = firstLine
        ? firstLine.slice(0, 24).replace(/[，。,.；;：:].*$/, '')
        : filename.replace(/\.(md|txt|docx)$/i, '');
      await onCreateProject({
        name: inferredName || undefined,
        filename,
        ...(fileBase64 ? { fileBase64 } : { content: seedText }),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建项目失败');
    } finally {
      setCreating(false);
    }
  };

  const sourceText = project?.source?.content ?? project?.source?.text ?? '';
  const sourceVersion = (project?.sourceVersion?.generation ?? project?.sourceGeneration ?? 0) + 1;

  return (
    <div className="fl-genesis" data-testid="fluid-genesis-screen">
      <div className="fl-aurora fl-aurora-a" aria-hidden="true" />
      <div className="fl-aurora fl-aurora-b" aria-hidden="true" />

      <svg className="fl-genesis-ribbon" viewBox="0 0 1120 176" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="flEmptyGrad" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#6366f1" stopOpacity="0.45" />
            <stop offset="50%" stopColor="#0284c7" stopOpacity="0.55" />
            <stop offset="100%" stopColor="#059669" stopOpacity="0.55" />
          </linearGradient>
        </defs>
        <path d="M 70 94 C 210 94, 240 42, 370 42 C 500 42, 520 132, 650 132 C 780 132, 820 74, 1045 74" stroke="rgba(15,23,42,0.08)" strokeWidth="2" />
        <path d="M 70 94 C 210 94, 240 42, 370 42 C 500 42, 520 132, 650 132 C 780 132, 820 74, 1045 74" stroke="url(#flEmptyGrad)" strokeWidth="2.2" className="fl-stream-flow" />
        <circle cx="70" cy="94" r="6" fill="#6366f1" opacity="0.65" />
        <circle cx="370" cy="42" r="5" fill="#0284c7" opacity="0.55" />
        <circle cx="650" cy="132" r="5" fill="#4f46e5" opacity="0.55" />
        <circle cx="1045" cy="74" r="7" fill="#059669" opacity="0.65" />
      </svg>

      {!project ? (
        <div className="fl-genesis-center">
          <div className="fl-genesis-badge">
            <i className="fl-pulse-dot" />
            <span>产品 · 架构 · 编码 · 验收已就位</span>
          </div>
          <h2 className="fl-genesis-title">写下想法，看它在这里流动成真。</h2>
          <p className="fl-genesis-sub">输入需求或导入文档。三方共识、沙盒编码、真实浏览器验收将在一块纯白画布上自然展开。</p>

          <div className="fl-composer fl-ceramic">
            {fileBase64 ? (
              <div className="fl-composer-file">
                <span>已选择文档：<strong>{filename}</strong></span>
                <button type="button" className="fl-text-btn" onClick={() => { setFileBase64(null); setFilename('requirements.md'); }}>移除</button>
              </div>
            ) : (
              <textarea
                rows={3}
                value={seedText}
                onChange={e => { setSeedText(e.target.value); setError(''); }}
                placeholder="例如：做一个零依赖的活动报名系统，支持名额上限、防重复报名、满额候补队列、30 分钟超时释出与 CSV 导出…"
              />
            )}
            <div className="fl-composer-foot">
              <div className="fl-composer-links">
                <button type="button" className="fl-text-btn" onClick={() => fileRef.current?.click()}>
                  <CloudUpload size={13} /> 导入 .md / .docx
                </button>
                <input ref={fileRef} type="file" accept=".md,.txt,.docx" hidden onChange={e => void handleFile(e.target.files?.[0] ?? null)} />
                <button type="button" className="fl-text-btn" onClick={() => { setFileBase64(null); setFilename('requirements.md'); setSeedText(SAMPLE_SEED); }}>
                  <Sparkles size={13} /> 填入示例
                </button>
              </div>
              <button
                type="button"
                className="fl-cta-btn"
                disabled={busy || creating}
                onClick={() => void handleIgniteNewProject()}
              >
                {creating ? '正在创建…' : '创建并进入画布'} <ArrowRight size={14} />
              </button>
            </div>
          </div>
          {error && <p className="fl-genesis-error" role="alert">{error}</p>}
        </div>
      ) : (
        <div className="fl-genesis-center">
          <div className="fl-genesis-badge">
            <i className="fl-pulse-dot" />
            <span>需求已就绪 · v{sourceVersion} · {sourceText.length} 字</span>
          </div>
          <h2 className="fl-genesis-title">{project.name}</h2>
          <p className="fl-genesis-sub">{excerptText(sourceText, 140)}</p>

          <div className="fl-ready-actions">
            <button
              type="button"
              className="fl-cta-btn fl-cta-lg"
              disabled={!canStart || busy}
              onClick={onStartDelivery}
            >
              <Play size={14} /> 启动流动交付
            </button>
            <button type="button" className="fl-ghost-pill" onClick={() => onOpenView('requirements')}>
              <FileText size={13} /> 查看或修订需求
            </button>
            <button type="button" className="fl-ghost-pill" onClick={() => onOpenView('tasks')}>
              <GitBranch size={13} /> 预览 DAG 任务图
            </button>
            <button type="button" className="fl-ghost-pill" onClick={() => onOpenView('workflow')}>
              <SlidersHorizontal size={13} /> 流程模板
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function FluidFlowCanvas({
  projects,
  project,
  sortedRuns,
  run,
  automatic,
  busy,
  canStart,
  isRunActive,
  awaiting,
  sseConnected,
  sseEvents,
  downloadUrl,
  onSelectProject,
  onNewProject,
  onDeleteProject,
  onSelectRun,
  onCreateProject,
  onStartDelivery,
  onStopDelivery,
  onSelectWorkspace,
  onOpenView,
  onOpenStage,
  onOpenLogs,
  onOpenTaskDag,
  onOpenPalette,
  onTogglePreview,
}: {
  projects: ProjectSummary[];
  project: ProjectDetail | null;
  sortedRuns: RunRecord[];
  run: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  canStart: boolean;
  isRunActive: boolean;
  awaiting: boolean;
  sseConnected: boolean;
  sseEvents: SseEventFrame[];
  downloadUrl: string | null;
  onSelectProject: (id: string) => void;
  onNewProject: () => void;
  onDeleteProject: (target: ProjectSummary) => void;
  onSelectRun: (runId: string) => void;
  onCreateProject: (payload: { name?: string; filename: string; content?: string; fileBase64?: string }) => Promise<void>;
  onStartDelivery: () => void;
  onStopDelivery: () => void;
  onSelectWorkspace: (ws: WorkspaceId) => void;
  onOpenView: (v: StudioViewId) => void;
  onOpenStage: (stageId: string) => void;
  onOpenLogs: (stageId?: string) => void;
  onOpenTaskDag: (taskId?: string) => void;
  onOpenPalette: () => void;
  onTogglePreview: (start: boolean) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [cam, setCam] = useState({ x: 0, y: 0, scale: 0.78 });
  const [smooth, setSmooth] = useState(false);
  const dragRef = useRef<{ active: boolean; x: number; y: number; cx: number; cy: number }>({ active: false, x: 0, y: 0, cx: 0, cy: 0 });

  const fitCanvas = useCallback((animate = true) => {
    const el = viewportRef.current;
    if (!el) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    if (vw <= 768) return;
    const scale = Math.min(Math.max(Math.min((vw - 72) / 1880, (vh - 180) / 560), 0.44), 0.96);
    setSmooth(animate);
    setCam({
      scale,
      x: (vw - 1960 * scale) / 2,
      y: (vh - 780 * scale) / 2,
    });
  }, []);

  const projectId = project?.id ?? '';
  const runId = run?.id ?? '';
  useEffect(() => {
    if (!projectId || !runId) return;
    const raf = window.requestAnimationFrame(() => fitCanvas(false));
    const onResize = () => fitCanvas(false);
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
    };
  }, [projectId, runId, fitCanvas]);

  const ad = automatic ?? run?.automaticDelivery ?? null;
  const traces = useMemo(() => (ad?.nodeTraces ?? run?.nodeTraces ?? {}), [ad?.nodeTraces, run?.nodeTraces]);
  const runStatus = ad?.status ?? run?.status ?? 'idle';
  const activeStageId = useMemo(() => (run ? currentStage(run, ad) : ''), [run, ad]);
  const downloadReady = canDownload(ad);

  const artifacts = useMemo(() => (run?.artifacts ?? []).filter(a => !a.versionOf), [run?.artifacts]);
  const hasPrd = useMemo(() => artifacts.some(a => a.name === 'prd.md') || Boolean(traces.meeting?.meetingAudit), [artifacts, traces.meeting]);
  const hasSpec = useMemo(() => artifacts.some(a => a.name === 'spec.md') || Boolean(run?.spec?.requirements?.length), [artifacts, run?.spec]);
  const hasTaskDoc = useMemo(() => artifacts.some(a => a.name === 'task.md') || Boolean(run?.tasks?.length), [artifacts, run?.tasks]);
  const hasRtm = useMemo(() => Boolean(run?.rtm || ad?.rtm || run?.deliverySummary || artifacts.some(a => a.name === 'DELIVERY-SUMMARY.md')), [run?.rtm, ad?.rtm, run?.deliverySummary, artifacts]);

  const tasks = run?.tasks ?? [];
  const taskStatuses = ad?.taskStatuses ?? run?.taskStatuses ?? {};
  const passedTasks = tasks.filter(t => taskStatuses[t.id]?.status === 'passed').length;

  const meetingTone = resolveTone(runStatus === 'awaiting_prd_approval' ? 'awaiting_prd_approval' : (traces.meeting?.status ?? traces.spec?.status));
  const codingTone = resolveTone(traces.coding?.status);
  const apiTone = resolveTone(traces.api_test?.status);
  const e2eTone = resolveTone(traces.e2e_test?.status);
  const reviewTone = resolveTone(traces.review?.status);
  const releaseTone = resolveTone(downloadReady ? 'passed' : traces.release?.status);

  const cacheHitPct = useMemo(() => {
    const ratio = run?.deliverySummary?.governance?.cacheHitRatio
      ?? ad?.deliverySummary?.governance?.cacheHitRatio
      ?? run?.contextTelemetry?.cacheHitRatio
      ?? ad?.contextTelemetry?.cacheHitRatio;
    return ratio != null && Number.isFinite(ratio) ? `${Math.round(ratio * 100)}%` : null;
  }, [run?.deliverySummary, ad?.deliverySummary, run?.contextTelemetry, ad?.contextTelemetry]);

  const slocCount = run?.psp?.size?.totalSloc ?? null;
  const apiSuite = traces.api_test?.testSuite;
  const e2eSuite = traces.e2e_test?.testSuite;
  const reviewSeats = traces.review?.reviewSeats;
  const isBrownfield = run?.executionMode === 'brownfield';
  const previewAvailable = Boolean(downloadReady && ad?.engine === 'agentic' && ad?.previewAvailable !== false);
  const previewActive = Boolean(ad?.preview?.active && ad?.preview?.url);
  const previewUrl = ad?.preview?.url ?? null;
  const tickerText = useMemo(() => latestLogPreview(run, ad, sseEvents), [run, ad, sseEvents]);

  const headerNode = (
    <OuterFloatingCorners
      projects={projects}
      project={project}
      sortedRuns={sortedRuns}
      currentRun={run}
      automatic={automatic}
      busy={busy}
      canStart={canStart}
      isRunActive={isRunActive}
      awaiting={awaiting}
      downloadUrl={downloadUrl}
      onSelectProject={onSelectProject}
      onNewProject={onNewProject}
      onDeleteProject={onDeleteProject}
      onSelectRun={onSelectRun}
      onSelectWorkspace={onSelectWorkspace}
      onOpenWorkflowConfig={() => onOpenView('workflow')}
      onOpenPalette={onOpenPalette}
      onStartDelivery={onStartDelivery}
      onStopDelivery={onStopDelivery}
    />
  );

  if (!project || !run) {
    return (
      <div className="fl-outer-shell">
        {headerNode}
        <FluidGenesisEmpty
          project={project}
          busy={busy}
          canStart={canStart}
          onCreateProject={onCreateProject}
          onStartDelivery={onStartDelivery}
          onOpenView={onOpenView}
        />
      </div>
    );
  }

  const sourceText = project.source?.content ?? project.source?.text ?? '';
  const sourceVersion = (project.sourceVersion?.generation ?? project.sourceGeneration ?? 0) + 1;
  const awaitingPrd = runStatus === 'awaiting_prd_approval';
  const awaitingHuman = runStatus === 'awaiting_human';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(runStatus);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input, select, article, .fl-node, .fl-bottom-dock, .fl-alert')) return;
    dragRef.current = { active: true, x: e.clientX, y: e.clientY, cx: cam.x, cy: cam.y };
    setSmooth(false);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active) return;
    setCam(prev => ({
      ...prev,
      x: dragRef.current.cx + (e.clientX - dragRef.current.x),
      y: dragRef.current.cy + (e.clientY - dragRef.current.y),
    }));
  };

  const handlePointerUp = () => { dragRef.current.active = false; };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = viewportRef.current;
    if (!el || el.clientWidth <= 768) return;
    const rect = el.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const factor = e.deltaY > 0 ? 0.93 : 1.07;
    setSmooth(false);
    setCam(prev => {
      const next = Math.min(Math.max(prev.scale * factor, 0.42), 1.45);
      return {
        scale: next,
        x: mx - (mx - prev.x) * (next / prev.scale),
        y: my - (my - prev.y) * (next / prev.scale),
      };
    });
  };

  const subtaskPearls = tasks.slice(0, 6);

  return (
    <div className="fl-outer-shell">
      {headerNode}
      <div
        ref={viewportRef}
        className="fl-stage"
        data-testid="fluid-flow-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onWheel={handleWheel}
      >
        <div className="fl-aurora fl-aurora-a" aria-hidden="true" />
        <div className="fl-aurora fl-aurora-b" aria-hidden="true" />

        <div className="fl-stage-tools">
          <button type="button" className="fl-tool-pill" onClick={() => fitCanvas(true)} title="居中全景">
            <Maximize2 size={13} /> <span>居中全景</span>
          </button>
          <button type="button" className="fl-tool-pill" onClick={() => onOpenTaskDag()} title="打开完整 DAG 任务图">
            <GitBranch size={13} /> <span>DAG 任务图</span>
          </button>
        </div>

        {(awaitingPrd || awaitingHuman || isFailed) && (
          <div className={`fl-alert fl-ceramic is-${isFailed ? 'fail' : 'warn'}`} role="status">
            <i className="fl-alert-dot" />
            <span>
              {awaitingPrd
                ? '三方需求会议已完成，等你确认 PRD 范围'
                : awaitingHuman
                  ? '流程暂停在人工审批门禁，等你拍板'
                  : `运行已停止或阻塞（${safeTrace(ad?.error || ad?.message || '请查看节点诊断')}）`}
            </span>
            <button
              type="button"
              className="fl-alert-cta"
              onClick={() => (awaitingPrd ? onOpenView('meeting') : onOpenStage(activeStageId || 'coding'))}
            >
              {awaitingPrd ? '进入会议页确认' : awaitingHuman ? '前往审批' : '查看诊断与重试'}
            </button>
          </div>
        )}

        <div
          className={`fl-world${smooth ? ' is-smooth' : ''}`}
          style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.scale})` }}
        >
          <svg className="fl-streams" viewBox="0 0 1960 800" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id="flGrad1" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#6366f1" stopOpacity="0.65" />
                <stop offset="100%" stopColor="#0284c7" stopOpacity="0.72" />
              </linearGradient>
              <linearGradient id="flGrad2" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#0284c7" stopOpacity="0.72" />
                <stop offset="100%" stopColor="#059669" stopOpacity="0.82" />
              </linearGradient>
            </defs>

            <path d="M 355 385 C 430 385, 435 355, 510 355" stroke="rgba(15,23,42,0.09)" strokeWidth="2" />
            <path d="M 355 385 C 430 385, 435 355, 510 355" stroke="url(#flGrad1)" strokeWidth="2.2" className="fl-stream-flow" />

            <path d="M 825 355 C 895 355, 900 395, 965 395" stroke="rgba(15,23,42,0.09)" strokeWidth="2" />
            <path d="M 825 355 C 895 355, 900 395, 965 395" stroke="url(#flGrad1)" strokeWidth="2.2" className="fl-stream-flow" />

            <path d="M 1270 365 C 1320 365, 1325 255, 1375 255" stroke="rgba(15,23,42,0.08)" strokeWidth="1.8" />
            <path d="M 1270 365 C 1320 365, 1325 255, 1375 255" stroke="url(#flGrad2)" strokeWidth="2" className="fl-stream-flow" />

            <path d="M 1270 395 C 1320 395, 1325 395, 1375 395" stroke="rgba(15,23,42,0.08)" strokeWidth="1.8" />
            <path d="M 1270 395 C 1320 395, 1325 395, 1375 395" stroke="url(#flGrad2)" strokeWidth="2.2" className="fl-stream-flow" />

            <path d="M 1270 425 C 1320 425, 1325 535, 1375 535" stroke="rgba(15,23,42,0.08)" strokeWidth="1.8" />
            <path d="M 1270 425 C 1320 425, 1325 535, 1375 535" stroke="url(#flGrad2)" strokeWidth="2" className="fl-stream-flow" />

            <path d="M 1560 255 C 1605 255, 1600 380, 1640 380" stroke="rgba(15,23,42,0.08)" strokeWidth="1.6" />
            <path d="M 1560 395 C 1600 395, 1600 395, 1640 395" stroke="rgba(15,23,42,0.08)" strokeWidth="1.8" />
            <path d="M 1560 395 C 1600 395, 1600 395, 1640 395" stroke="url(#flGrad2)" strokeWidth="2.2" className="fl-stream-flow" />
            <path d="M 1560 535 C 1605 535, 1600 410, 1640 410" stroke="rgba(15,23,42,0.08)" strokeWidth="1.6" />

            {subtaskPearls.map((t, idx) => {
              const count = subtaskPearls.length;
              const spread = Math.min(280, Math.max(120, (count - 1) * 68));
              const sx = count === 1 ? 1118 : 1118 - spread / 2 + (spread / (count - 1)) * idx;
              return (
                <path
                  key={t.id}
                  d={`M 1118 450 C 1118 498, ${sx} 488, ${sx} 528`}
                  stroke="rgba(79,70,229,0.22)"
                  strokeWidth="1.25"
                />
              );
            })}
          </svg>

          {/* 01 · 灵感种子 */}
          <article className="fl-node fl-ceramic fl-node-idea" data-testid="fluid-node-idea" onClick={() => onOpenView('requirements')}>
            <div className="fl-node-top">
              <span className="fl-node-kicker is-indigo">01 · 灵感种子</span>
              <span className="fl-mono-tag">v{sourceVersion}</span>
            </div>
            <h3>{project.name}</h3>
            <p>{excerptText(sourceText, 92)}</p>
            <div className="fl-node-foot">
              <button type="button" className="fl-file-chip" onClick={e => { e.stopPropagation(); onOpenView('requirements'); }}>
                {project.source?.filename || 'requirements.md'}
              </button>
              <span className="fl-enter-link is-indigo">进入详情 →</span>
            </div>
          </article>

          {/* 02 · 三方共识与规格 */}
          <article className={`fl-node fl-ceramic fl-node-roundtable is-${meetingTone}`} data-testid="fluid-node-meeting" onClick={() => onOpenView('meeting')}>
            <div className="fl-node-top">
              <span className="fl-node-kicker is-sky">02 · 三方共识与规格</span>
              <span className={`fl-status-badge is-${meetingTone}`}>
                {awaitingPrd ? '等你拍板' : meetingTone === 'passed' ? '已批准 PRD' : meetingTone === 'skipped' ? '快速跳过' : meetingTone === 'running' ? '讨论中' : '待执行'}
              </span>
            </div>
            <div className="fl-constellation">
              <div className="fl-constellation-core">
                <strong>{run.spec?.requirements?.length ? `${run.spec.requirements.length} 条` : (traces.meeting?.meetingAudit?.prd?.inScope?.length ? `${traces.meeting.meetingAudit.prd.inScope.length} 条` : 'PRD')}</strong>
                <small>{hasSpec ? '规格已生成' : '范围共识'}</small>
              </div>
              <span className="fl-seat-bubble is-top">产品 · 范围与优先级</span>
              <span className="fl-seat-bubble is-bl">架构 · 边界与落盘</span>
              <span className="fl-seat-bubble is-br">测试 · 验收矩阵</span>
            </div>
            <div className="fl-node-foot">
              <div className="fl-chip-row">
                {hasPrd && (
                  <button type="button" className="fl-file-chip" onClick={e => { e.stopPropagation(); onOpenView('prd'); }}>
                    prd.md
                  </button>
                )}
                {hasSpec && (
                  <button type="button" className="fl-file-chip" onClick={e => { e.stopPropagation(); onOpenView('spec'); }}>
                    spec.md
                  </button>
                )}
              </div>
              <span className="fl-enter-link is-sky">详情 →</span>
            </div>
          </article>

          {/* 03 · 沙盒造物核心 */}
          <article className={`fl-node fl-ceramic fl-node-coding is-${codingTone}`} data-testid="fluid-node-coding" onClick={() => onOpenStage('coding')}>
            <div className="fl-node-top">
              <span className="fl-node-kicker is-indigo">
                <i className={`fl-dot-live is-${codingTone}`} /> 03 · 沙盒造物核心
              </span>
              <span className={`fl-mono-tag is-${codingTone}`}>
                {codingTone === 'passed' ? '自测通过' : codingTone === 'running' ? '编码中' : codingTone === 'fail' ? '阻塞' : '待启动'}
              </span>
            </div>
            <div className="fl-coding-body">
              <div className="fl-orbital" aria-hidden="true">
                <div className="fl-orbital-ring is-cw"><i /></div>
                <div className="fl-orbital-ring is-ccw" />
                <span>{cacheHitPct || (tasks.length ? `${passedTasks}/${tasks.length}` : 'CORE')}</span>
              </div>
              <div className="fl-coding-stats">
                <strong>
                  {slocCount ? `${slocCount.toLocaleString()} SLOC` : (tasks.length ? `${passedTasks} / ${tasks.length} 项任务` : '增量沙盒编码')}
                </strong>
                <span>{cacheHitPct ? `Prompt 缓存命中 ${cacheHitPct}` : (isBrownfield ? '存量隔离 Worktree' : '隔离沙盒自检')}</span>
                <small>{traces.coding?.durationMs ? formatDuration(traces.coding.durationMs) : (ad?.durationMs ? formatDuration(ad.durationMs) : '等待执行')}</small>
              </div>
            </div>
            <div className="fl-node-foot">
              <div className="fl-chip-row">
                {hasTaskDoc && (
                  <button type="button" className="fl-file-chip is-strong" onClick={e => { e.stopPropagation(); onOpenTaskDag(); }}>
                    task.md
                  </button>
                )}
                <button type="button" className="fl-file-chip" onClick={e => { e.stopPropagation(); onOpenLogs('coding'); }}>
                  执行日志
                </button>
              </div>
              <span className="fl-enter-link is-indigo">进入详情 →</span>
            </div>
          </article>

          {subtaskPearls.map((t, idx) => {
            const count = subtaskPearls.length;
            const spread = Math.min(280, Math.max(120, (count - 1) * 68));
            const sx = count === 1 ? 1118 : 1118 - spread / 2 + (spread / (count - 1)) * idx;
            const tTone = resolveTone(taskStatuses[t.id]?.status);
            return (
              <button
                key={t.id}
                type="button"
                className={`fl-pearl is-${tTone}`}
                style={{ left: `${sx}px`, top: '528px' }}
                title={`${t.id} · ${t.title}`}
                onClick={() => onOpenTaskDag(t.id)}
              >
                <i />
                <span>{t.id.replace('TASK-0', 'T')}</span>
              </button>
            );
          })}

          {/* 04 · 独立验收星群 */}
          <button type="button" className={`fl-node fl-ceramic fl-verify-pill fl-v-api is-${apiTone}`} data-testid="fluid-node-api" onClick={() => onOpenStage('api_test')}>
            <div>
              <strong>接口测试</strong>
              <small>{traces.api_test?.durationMs ? formatDuration(traces.api_test.durationMs) : 'HTTP 实测'}</small>
            </div>
            <em className={`is-${apiTone}`}>
              {apiSuite ? `${apiSuite.passed}/${apiSuite.passed + apiSuite.failed}` : (apiTone === 'passed' ? 'PASS' : apiTone === 'fail' ? 'FAIL' : '—')}
            </em>
          </button>

          <button type="button" className={`fl-node fl-ceramic fl-verify-pill fl-v-e2e is-${e2eTone}`} data-testid="fluid-node-e2e" onClick={() => onOpenStage('e2e_test')}>
            <div>
              <strong>端到端 E2E</strong>
              <small>{traces.e2e_test?.durationMs ? formatDuration(traces.e2e_test.durationMs) : '桌面浏览器'}</small>
            </div>
            <em className={`is-${e2eTone}`}>
              {e2eSuite ? `${e2eSuite.passed}/${e2eSuite.passed + e2eSuite.failed}` : (e2eTone === 'passed' ? 'PASS' : e2eTone === 'fail' ? 'FAIL' : '—')}
            </em>
          </button>

          <button type="button" className={`fl-node fl-ceramic fl-verify-pill fl-v-review is-${reviewTone}`} data-testid="fluid-node-review" onClick={() => onOpenStage('review')}>
            <div>
              <strong>代码审查</strong>
              <small>{reviewSeats ? `${reviewSeats.openBlockingIssues} 阻塞` : '独立审查'}</small>
            </div>
            <em className={`is-${reviewTone}`}>
              {reviewSeats?.verdict ? reviewSeats.verdict.toUpperCase() : (reviewTone === 'passed' ? 'PASS' : reviewTone === 'fail' ? 'FAIL' : '—')}
            </em>
          </button>

          {/* 05 · 活体交付窗 */}
          <article className={`fl-node fl-ceramic fl-node-delivery is-${releaseTone}`} data-testid="fluid-node-delivery" onClick={() => onOpenView('delivery')}>
            <div className="fl-delivery-head">
              <span className={`fl-node-kicker is-${releaseTone}`}>
                <CheckCircle2 size={13} /> 05 · {isBrownfield ? '增量分支交付' : '活体成品交付'}
              </span>
              <span className="fl-enter-link">交付报告 →</span>
            </div>
            <div className="fl-delivery-body">
              {isBrownfield && run.brownfieldDiff ? (
                <>
                  <strong>{run.gitBranch || '候选分支'}</strong>
                  <p>{run.brownfieldDiff.changedFiles.length} 个文件变更 · {run.mergedBranchInfo?.merged ? '已合并回主分支' : '隔离 Worktree 就绪'}</p>
                </>
              ) : downloadReady ? (
                <>
                  <strong>验收通过，已可交付</strong>
                  <p>
                    {ad?.durationMs ? `总耗时 ${formatDuration(ad.durationMs)}` : '空目录冷启动复验通过'}
                    {ad?.usage?.calls ? ` · ${ad.usage.calls} 次调用` : ''}
                  </p>
                </>
              ) : (
                <>
                  <strong>{isFailed ? '交付门禁已阻断' : '等待上游通过'}</strong>
                  <p>{isFailed ? '点击查看根因诊断或局部重试' : '全部验收通过后自动解包冷启动复验'}</p>
                </>
              )}
              <div className="fl-delivery-actions" onClick={e => e.stopPropagation()}>
                {previewAvailable && !previewActive && (
                  <button type="button" className="fl-mini-btn" disabled={busy} onClick={() => onTogglePreview(true)}>
                    <Play size={12} /> 在线预览
                  </button>
                )}
                {previewAvailable && previewActive && previewUrl && (
                  <>
                    <a className="fl-mini-btn is-pass" href={previewUrl} target="_blank" rel="noopener noreferrer">
                      <ExternalLink size={12} /> 打开预览
                    </a>
                    <button type="button" className="fl-mini-btn" disabled={busy} onClick={() => onTogglePreview(false)}>
                      <Square size={11} /> 停止
                    </button>
                  </>
                )}
                {downloadUrl && (
                  <a className="fl-mini-btn is-cta" href={downloadUrl}>
                    <Download size={12} /> 下载源码
                  </a>
                )}
                {!downloadUrl && (
                  <button type="button" className="fl-mini-btn" onClick={() => onOpenView('delivery')}>
                    查看交付详情
                  </button>
                )}
              </div>
            </div>
          </article>
        </div>

        {/* Bottom Prominent Quick Files & Live Logs Dock */}
        <div className="fl-bottom-dock fl-ceramic" data-testid="fluid-quick-dock" role="navigation" aria-label="关键文件与实时日志直达">
          <span className="fl-dock-label">显眼直达</span>
          <button type="button" className="fl-dock-pill" onClick={() => onOpenView(hasPrd ? 'prd' : 'meeting')}>
            <FileText size={12} /> prd.md
          </button>
          <button type="button" className="fl-dock-pill" onClick={() => onOpenView('spec')}>
            <FileText size={12} /> spec.md
          </button>
          <button type="button" className="fl-dock-pill is-highlight" onClick={() => onOpenTaskDag()}>
            <GitBranch size={12} /> task.md · DAG
          </button>
          {hasRtm && (
            <button type="button" className="fl-dock-pill" onClick={() => onOpenView('trace')}>
              RTM · 度量
            </button>
          )}
          <span className="fl-dock-sep" aria-hidden="true" />
          <button
            type="button"
            className="fl-dock-logs"
            data-testid="fluid-open-live-logs"
            onClick={() => onOpenLogs(activeStageId || 'coding')}
          >
            <i className={sseConnected ? 'is-live' : ''} />
            <Terminal size={12} />
            <strong>实时日志</strong>
            <span className="fl-dock-ticker">{tickerText}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
