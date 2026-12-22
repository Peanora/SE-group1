import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Download, Inbox, Menu, Play, Plus, RefreshCw, Search, Square, X } from 'lucide-react';
import { formatTime, studioApi } from './api';
import { canDownload } from './delivery';
import { NewProjectModal, StartDeliveryModal } from './Modals';
import { RuntimeEnvModal } from './RuntimeEnvModal';
import { ConfirmModal, useConfirmDialog } from './ConfirmModal';
import { CommandPalette, type PaletteCommand } from './CommandPalette';
import { BrandMark, Sidebar, runStatusText } from './Sidebar';
import { RunProvider, useRunContext, type RunContextValue } from './RunContext';
import { useRunMutation } from './useRunMutation';
import { resolvePrdDraftToken, useStudioActions } from './useStudioActions';
import { FluidFlowCanvas } from './FluidFlowCanvas';
import { TaskDagView } from './TaskDagView';
import { AgentMatrixView } from './AgentMatrixView';
import { AutomationHubPanel } from './AutomationHubPanel';
import { OpsDashboardView } from './OpsDashboardView';
import { UnifiedInboxPanel } from './UnifiedInboxPanel';
import { WorkflowEditorPanel } from './WorkflowEditorPanel';
import { ExecutionView, RequirementsSpecView, TraceView } from './Views';
import { ALL_VIEW_LABELS, WORKSPACES, subTabsForView, viewForStage, workspaceForView } from './workspace-nav';
import type { ConfirmOptions } from './ConfirmModal';
import type { RunRecord, StudioViewId, WorkbenchInboxItem, WorkspaceId, WorkflowVersionRecord } from './types';

type InspectorTabId = 'logs' | 'artifacts' | 'context' | 'evidence' | 'discussion';

function defaultViewForRun(run: RunRecord | null): StudioViewId {
  if (!run) return 'overview';
  const st = run.automaticDelivery?.status ?? run.status;
  if (st === 'awaiting_prd_approval') return 'meeting';
  if (st === 'awaiting_human') return 'execution';
  return 'overview';
}

function statusChipTone(status: string, canDl: boolean, awaiting: boolean, isActive: boolean): string {
  if (status === 'completed' && canDl) return 'is-pass';
  if (status === 'failed' || status === 'stopped' || status === 'interrupted') return 'is-fail';
  if (awaiting || status === 'paused' || status === 'interrupted_recoverable') return 'is-warn';
  return isActive ? 'is-live' : 'is-idle';
}

function computeWorkspaceBadges(ctx: RunContextValue, downloadReady: boolean) {
  const ad = ctx.automatic ?? ctx.currentRun?.automaticDelivery ?? null;
  const map: Partial<Record<WorkspaceId, { text: string; tone?: 'warn' | 'fail' | 'pass' }>> = {};
  if (ctx.activeRunStatus === 'awaiting_prd_approval') map.design = { text: '待确认', tone: 'warn' };
  if (ctx.activeRunStatus === 'awaiting_human') map.orchestration = { text: '待审核', tone: 'warn' };
  else if (ctx.currentRun?.tasks?.length) map.orchestration = { text: String(ctx.currentRun.tasks.length) };
  const traces = ad?.nodeTraces ?? ctx.currentRun?.nodeTraces;
  if (['api_test', 'e2e_test', 'review'].some(id => traces?.[id]?.status === 'failed')) {
    map.verification = { text: '未通过', tone: 'fail' };
  }
  if (downloadReady) map.delivery = { text: '就绪', tone: 'pass' };
  else if (ctx.currentRun?.deliverySummary?.verdict === 'failed') map.delivery = { text: '阻塞', tone: 'fail' };
  return map;
}

function WorkspaceMain({
  view,
  pinnedStage,
  preferredInspectorTab,
  ctx,
  busy,
  focusTaskId,
  onFocusConsumed,
  setView,
  selectStage,
  openNewProject,
  openDeliveryModal,
  launchVersionModal,
  confirm,
  showToast,
  actions,
}: {
  view: StudioViewId;
  pinnedStage: string;
  preferredInspectorTab: InspectorTabId | null;
  ctx: RunContextValue;
  busy: boolean;
  focusTaskId: string | null;
  onFocusConsumed: () => void;
  setView: (v: StudioViewId) => void;
  selectStage: (stageId: string) => void;
  openNewProject: () => void;
  openDeliveryModal: () => void;
  launchVersionModal: (version: WorkflowVersionRecord) => Promise<void>;
  confirm: (opts: ConfirmOptions) => Promise<boolean>;
  showToast: (msg: string) => void;
  actions: ReturnType<typeof useStudioActions>;
}) {
  if (!ctx.project) {
    return (
      <div className="st-empty">
        <BrandMark />
        <h3>从一份需求开始</h3>
        <p>粘贴想法或导入文档。标准流程会先组织产品、架构与测试三方讨论，等你确认范围后再进入设计和开发。</p>
        <button type="button" className="st-btn st-btn-primary" onClick={openNewProject}>
          <Plus size={15} /> 新建第一个项目
        </button>
      </div>
    );
  }
  if (view === 'requirements' || view === 'spec') {
    return (
      <RequirementsSpecView
        key={ctx.project.id}
        showSpec={view === 'spec'}
        onMeeting={() => setView('meeting')}
        onBaseline={() => setView('prd')}
        project={ctx.project}
        run={ctx.currentRun}
        busy={busy || ctx.isRunActive}
        onSaveSource={actions.handleSaveSource}
        onStartDelivery={openDeliveryModal}
      />
    );
  }
  if (view === 'workflow') {
    return (
      <div className="wf-editor-host">
        <WorkflowEditorPanel
          projectId={ctx.project.id}
          currentRun={ctx.currentRun}
          onLaunchVersion={launchVersionModal}
          onToast={showToast}
        />
      </div>
    );
  }
  if (view === 'tasks') {
    return (
      <TaskDagView
        key={ctx.currentRun?.id ?? ctx.project.id}
        onStageSelect={selectStage}
        projectId={ctx.project.id}
        run={ctx.currentRun}
        automatic={ctx.automatic}
        focusTaskId={focusTaskId}
        onFocusConsumed={onFocusConsumed}
        onStartDelivery={openDeliveryModal}
        onOpenWorkflowConfig={() => setView('workflow')}
      />
    );
  }
  if (view === 'matrix') {
    return (
      <AgentMatrixView
        run={ctx.currentRun}
        automatic={ctx.automatic}
        sseEvents={ctx.sseEvents}
        onSelectStage={selectStage}
        onSelectTask={() => setView('tasks')}
      />
    );
  }
  if (view === 'automation') {
    return (
      <AutomationHubPanel
        projectId={ctx.project.id}
        currentRun={ctx.currentRun}
        onToast={showToast}
      />
    );
  }
  if (view === 'ops') {
    return (
      <OpsDashboardView
        currentRun={ctx.currentRun}
        onOpenProjectRun={(projectId, runId) => {
          void ctx.loadProject(projectId, runId).then(() => setView('delivery'));
        }}
      />
    );
  }
  if (view === 'trace') return <TraceView run={ctx.currentRun} automatic={ctx.automatic} />;

  return (
    <ExecutionView
      key={ctx.currentRun?.id ?? ctx.project.id}
      view={view}
      pinnedStage={pinnedStage}
      preferredInspectorTab={preferredInspectorTab}
      onStageSelect={selectStage}
      onRetryNode={actions.handleRetryNode}
      project={ctx.project}
      run={ctx.currentRun}
      automatic={ctx.automatic}
      busy={busy}
      sseConnected={ctx.sseConnected}
      sseEvents={ctx.sseEvents}
      prdDraft={ctx.prdDraft}
      onPrdDraftChange={ctx.setPrdDraft}
      onConfirm={confirm}
      onStartDelivery={openDeliveryModal}
      onPauseRun={() => void actions.handleRunControl(() => studioApi.pauseRun(ctx.project!.id, ctx.currentRun!.id), '已发送暂停请求', '暂停失败')}
      onResumeRun={() => void actions.handleRunControl(() => studioApi.resumeRun(ctx.project!.id, ctx.currentRun!.id), '已从断点恢复运行', '恢复运行失败')}
      onHumanDecision={actions.handleHumanDecision}
      onRollbackCheckpoint={checkpointId => actions.handleRunControl(
        () => studioApi.rollbackCheckpoint(ctx.project!.id, ctx.currentRun!.id, { checkpointId }),
        '已回滚到选定检查点',
        '检查点回滚失败',
      )}
      onMergeBranch={actions.handleMergeBranch}
      onRetryArchive={() => void actions.handleRunControl(() => studioApi.verifyArchive(ctx.project!.id, ctx.currentRun!.id), '已重新复验交付 ZIP', '复验失败')}
      onTogglePreview={start => void actions.handleRunControl(
        () => (start ? studioApi.startPreview(ctx.project!.id, ctx.currentRun!.id) : studioApi.stopPreview(ctx.project!.id, ctx.currentRun!.id)),
        start ? '受控在线预览已启动' : '已停止在线预览',
        start ? '启动在线预览失败' : '停止预览失败',
      )}
      onIterate={fb => void actions.handleIterate(fb)}
      onPrdDecision={actions.handlePrdDecision}
      onToast={showToast}
    />
  );
}

function StudioShell({
  view, pinnedStage, preferredInspectorTab, setView, selectStage, openLogs, toastMsg, showToast, error, setError,
}: {
  view: StudioViewId;
  pinnedStage: string;
  preferredInspectorTab: InspectorTabId | null;
  setView: (v: StudioViewId) => void;
  selectStage: (stageId: string) => void;
  openLogs: (stageId?: string) => void;
  toastMsg: string;
  showToast: (msg: string) => void;
  error: string;
  setError: (msg: string) => void;
}) {
  const ctx = useRunContext();
  const { busy, runMutation } = useRunMutation(showToast);
  const { confirmState, confirm, settleConfirm } = useConfirmDialog();
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [runtimeEnvOpen, setRuntimeEnvOpen] = useState(false);
  const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
  const [launchVersion, setLaunchVersion] = useState<WorkflowVersionRecord | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [inboxOpen, setInboxOpen] = useState(false);
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);

  const closeDeliveryModal = useCallback(() => { setDeliveryModalOpen(false); setLaunchVersion(null); }, []);
  const actions = useStudioActions({
    ctx, runMutation, confirm, setView, selectStage, showToast,
    closeNewProject: () => setNewProjectOpen(false),
    closeDeliveryModal,
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(v => !v);
        setPaletteQuery('');
      } else if (e.key === 'Escape') {
        setPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (ctx.activeRunStatus === 'awaiting_prd_approval') setView('meeting');
    if (ctx.activeRunStatus === 'awaiting_human') setView('execution');
  }, [ctx.currentRun?.id, ctx.activeRunStatus, setView]);

  const activeWorkspace = workspaceForView(view);
  const subTabs = subTabsForView(view);
  const ad = ctx.automatic ?? ctx.currentRun?.automaticDelivery ?? null;
  const lastPrdTokenBySlotRef = useRef<Record<string, string>>({});
  const { slot: prdDraftSlot, token: prdDraftToken } = resolvePrdDraftToken(ctx.currentRun, ad);

  useEffect(() => {
    if (!ctx.currentRun?.id || !prdDraftToken) return;
    const prevToken = lastPrdTokenBySlotRef.current[prdDraftSlot];
    if (prevToken && prevToken !== prdDraftToken) {
      ctx.setPrdDraft('');
    }
    lastPrdTokenBySlotRef.current[prdDraftSlot] = prdDraftToken;
  }, [ctx.currentRun?.id, ctx.setPrdDraft, prdDraftSlot, prdDraftToken]);

  const downloadReady = canDownload(ad);
  const downloadUrl = ctx.project && ctx.currentRun && downloadReady
    ? `/api/projects/${encodeURIComponent(ctx.project.id)}/runs/${encodeURIComponent(ctx.currentRun.id)}/automatic-delivery/download`
    : null;
  const canStartAutomatic = Boolean(
    ctx.project && (ctx.health?.agenticDelivery?.ready || (ctx.health?.automaticDelivery?.ready && ctx.health?.automaticDelivery?.available)),
  );
  const currentRunIdx = ctx.currentRun ? ctx.sortedRuns.findIndex(r => r.id === ctx.currentRun?.id) : -1;
  const currentRunNum = currentRunIdx >= 0 ? ctx.sortedRuns.length - currentRunIdx : null;
  const workspaceBadges = useMemo(() => computeWorkspaceBadges(ctx, downloadReady), [ctx, downloadReady]);

  const handleSelectWorkspace = useCallback((ws: WorkspaceId) => {
    const def = WORKSPACES.find(w => w.id === ws);
    if (!def) return;
    setView(ws === 'design' && ctx.activeRunStatus === 'awaiting_prd_approval' ? 'meeting' : def.defaultView);
  }, [ctx.activeRunStatus, setView]);

  const openTaskDag = useCallback((taskId?: string) => {
    setView('tasks');
    if (taskId) setFocusTaskId(taskId);
  }, [setView]);

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      { group: '环境', label: '打开「双模式运行环境」面板（本机 / Docker）', hint: '环境配置', run: () => setRuntimeEnvOpen(true) },
      ...(Object.entries(ALL_VIEW_LABELS) as [StudioViewId, string][]).map(([id, label]) => ({
        group: '视图', label: `前往「${label}」`, hint: id === 'overview' ? '外层画布' : '工作区', run: () => setView(id),
      })),
      ...(ctx.currentRun?.tasks ?? []).map(t => ({
        group: '任务节点', label: `${t.id} · ${t.workflowModule?.name || t.title}`, hint: t.phase || t.owner || '任务',
        run: () => { setView('tasks'); setFocusTaskId(t.id); },
      })),
      ...ctx.projects.map(p => ({
        group: '项目', label: `切换项目：${p.name}`, hint: p.id === ctx.project?.id ? '当前' : '项目',
        run: () => { void ctx.loadProject(p.id); },
      })),
      ...ctx.sortedRuns.slice(0, 8).map((r, i) => ({
        group: '运行记录',
        label: `运行 #${ctx.sortedRuns.length - i} · ${runStatusText(r, r.id === ctx.currentRun?.id ? ctx.automatic : null)}`,
        hint: formatTime(r.createdAt, true),
        run: () => { void ctx.selectRun(r.id).then(run => { if (run) setView(defaultViewForRun(run)); }); },
      })),
    ];
    const q = paletteQuery.trim().toLowerCase();
    return q ? list.filter(c => `${c.group} ${c.label} ${c.hint || ''}`.toLowerCase().includes(q)).slice(0, 14) : list.slice(0, 12);
  }, [ctx, paletteQuery, setView]);

  const handleStudioInboxNavigate = useCallback((item: WorkbenchInboxItem) => {
    setInboxOpen(false);
    void ctx.loadProject(item.projectId, item.runId || undefined).then(() => {
      if (item.kind === 'merge') setView('automation');
      else if (item.stageId === 'meeting') setView('meeting');
      else if (item.stageId) selectStage(item.stageId);
      else setView('execution');
    });
  }, [ctx, selectStage, setView]);

  const sharedOverlays = (
    <>
      <NewProjectModal
        open={newProjectOpen}
        busy={busy}
        onClose={() => setNewProjectOpen(false)}
        onOpenRuntimeEnv={() => setRuntimeEnvOpen(true)}
        onCreate={actions.handleCreateProject}
      />
      <RuntimeEnvModal open={runtimeEnvOpen} onClose={() => setRuntimeEnvOpen(false)} onToast={showToast} />
      <StartDeliveryModal previous={ctx.currentRun} appProfile={ctx.project?.appProfile} requirements={ctx.project?.source?.content ?? ctx.project?.source?.text ?? ''} open={deliveryModalOpen} busy={busy} health={ctx.health} projectId={ctx.project?.id} launchVersion={launchVersion} onClose={closeDeliveryModal} onStart={actions.handleStartDelivery} />
      <ConfirmModal options={confirmState} onResolve={settleConfirm} />
      <CommandPalette open={paletteOpen} query={paletteQuery} commands={paletteCommands} onQueryChange={setPaletteQuery} onClose={() => { setPaletteOpen(false); setPaletteQuery(''); }} />
      {inboxOpen && (
        <div className="st-modal-backdrop" role="presentation" onClick={() => setInboxOpen(false)}>
          <div className="st-modal" style={{ width: 'min(620px, 94vw)', maxHeight: '84vh', overflow: 'auto', padding: 16 }} role="dialog" aria-modal="true" aria-label="统一收件箱" onClick={e => e.stopPropagation()}>
            <UnifiedInboxPanel onNavigate={handleStudioInboxNavigate} onClose={() => setInboxOpen(false)} />
          </div>
        </div>
      )}
      {toastMsg && <div className="st-toast" role="status">{toastMsg}</div>}
    </>
  );

  // L1: Standalone Pure-White Fluid Main Flowchart Outer Layer
  if (view === 'overview') {
    return (
      <>
        <FluidFlowCanvas
          projects={ctx.projects}
          project={ctx.project}
          sortedRuns={ctx.sortedRuns}
          run={ctx.currentRun}
          automatic={ctx.automatic}
          busy={busy}
          canStart={canStartAutomatic}
          isRunActive={ctx.isRunActive}
          awaiting={ctx.awaiting}
          sseConnected={ctx.sseConnected}
          sseEvents={ctx.sseEvents}
          downloadUrl={downloadUrl}
          onSelectProject={id => void ctx.loadProject(id)}
          onNewProject={() => setNewProjectOpen(true)}
          onDeleteProject={p => void actions.handleDeleteProject(p)}
          onSelectRun={id => {
            void ctx.selectRun(id).then(r => { if (r) setView(defaultViewForRun(r)); }).catch(e => setError(e instanceof Error ? e.message : '读取运行失败'));
          }}
          onCreateProject={actions.handleCreateProject}
          onStartDelivery={() => setDeliveryModalOpen(true)}
          onStopDelivery={() => void actions.handleStopDelivery()}
          onSelectWorkspace={handleSelectWorkspace}
          onOpenView={setView}
          onOpenStage={selectStage}
          onOpenLogs={openLogs}
          onOpenTaskDag={openTaskDag}
          onOpenPalette={() => { setPaletteOpen(true); setPaletteQuery(''); }}
          onTogglePreview={start => void actions.handleRunControl(
            () => (start ? studioApi.startPreview(ctx.project!.id, ctx.currentRun!.id) : studioApi.stopPreview(ctx.project!.id, ctx.currentRun!.id)),
            start ? '受控在线预览已启动' : '已停止在线预览',
            start ? '启动在线预览失败' : '停止预览失败',
          )}
        />
        {sharedOverlays}
      </>
    );
  }

  // L2: 100% Original Unchanged Workbench UI (+ single ← 主流程图 return button)
  return (
    <div className="st-app">
      <Sidebar
        projects={ctx.projects}
        project={ctx.project}
        sortedRuns={ctx.sortedRuns}
        currentRun={ctx.currentRun}
        automatic={ctx.automatic}
        view={view}
        badges={workspaceBadges}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
        onSelectProject={id => void ctx.loadProject(id)}
        onNewProject={() => setNewProjectOpen(true)}
        onDeleteProject={p => void actions.handleDeleteProject(p)}
        onSelectWorkspace={handleSelectWorkspace}
        onOpenWorkflowConfig={() => setView('workflow')}
        onOpenRuntimeEnv={() => setRuntimeEnvOpen(true)}
        onSelectRun={id => {
          setMobileNavOpen(false);
          void ctx.selectRun(id).then(r => { if (r) setView(defaultViewForRun(r)); }).catch(e => setError(e instanceof Error ? e.message : '读取运行失败'));
        }}
      />
      {mobileNavOpen && <div className="st-drawer-backdrop" onClick={() => setMobileNavOpen(false)} />}

      <div className="st-main-col">
        <header className="st-topbar">
          <div className="st-topbar-left">
            <button type="button" className="st-icon-btn st-mobile-only" onClick={() => setMobileNavOpen(true)} aria-label="打开导航">
              <Menu size={17} />
            </button>
            <button type="button" className="fl-return-btn" onClick={() => setView('overview')} title="返回纯白主流程图">
              <ArrowLeft size={13} /> 主流程图
            </button>
            <h1 className="st-topbar-title">{ctx.project?.name || '项目工作台'}</h1>
            {ctx.project?.appProfile && (
              <span className="st-stack-tag" title={`应用形态: ${ctx.project.appProfile.archetypeId} · 运行模式: ${ctx.project.appProfile.effectiveRuntimeMode || ctx.project.appProfile.runtimeMode}`}>
                {ctx.project.appProfile.stackId}
              </span>
            )}
            {ctx.project && <span className="tf-crumb"><ChevronRight size={14} />{ALL_VIEW_LABELS[view]}</span>}
            {ctx.currentRun && (
              <span className={`st-run-chip ${statusChipTone(ctx.activeRunStatus, downloadReady, ctx.awaiting, ctx.isRunActive)}`} title={`运行 ${ctx.currentRun.id}`}>
                <i aria-hidden="true" />
                {currentRunNum ? `#${currentRunNum} · ` : ''}
                {runStatusText(ctx.currentRun, ctx.automatic)}
                {ctx.isRunActive && ctx.sseConnected ? ' · SSE' : ''}
              </span>
            )}
          </div>
          <div className="st-topbar-right">
            <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => setInboxOpen(true)} title="跨项目统一收件箱" data-testid="studio-inbox-trigger">
              <Inbox size={13} /><span>收件箱</span>
            </button>
            <button type="button" id="open-command-palette" className="st-btn st-btn-ghost st-btn-sm st-search-trigger" onClick={() => { setPaletteOpen(true); setPaletteQuery(''); }} title="全局检索 (Ctrl+K)">
              <Search size={13} /><span>检索</span><kbd>Ctrl K</kbd>
            </button>
            <button type="button" className="st-icon-btn" onClick={() => void ctx.bootstrap()} title="刷新" aria-label="刷新"><RefreshCw size={15} /></button>
            {ad?.canRequestStop && (
              <button type="button" id="stop-automatic" className="st-btn st-btn-danger-ghost st-btn-sm" onClick={() => void actions.handleStopDelivery()} disabled={busy}>
                <Square size={12} /> 停止
              </button>
            )}
            {downloadUrl && (
              <a id="automatic-download" className="st-btn st-btn-emerald st-btn-sm" href={downloadUrl}><Download size={13} /> 下载源码</a>
            )}
            {ctx.project && !ctx.isRunActive && !ctx.awaiting && (
              <button type="button" id="start-automatic" className={`st-btn st-btn-sm ${ctx.currentRun ? 'st-btn-ghost' : 'st-btn-primary'}`} disabled={!canStartAutomatic || busy} onClick={() => setDeliveryModalOpen(true)}>
                <Play size={13} />{ctx.currentRun ? '新运行' : '启动工作流'}
              </button>
            )}
          </div>
        </header>

        {ctx.project && (
          <nav className="st-mobile-tabs" aria-label="主工作区切换">
            {WORKSPACES.map(({ id, shortLabel }) => (
              <button key={id} type="button" data-mobile-workspace={id} aria-current={activeWorkspace === id ? 'page' : undefined} className={activeWorkspace === id ? 'is-active' : ''} onClick={() => handleSelectWorkspace(id)}>
                {shortLabel}
              </button>
            ))}
          </nav>
        )}

        {ctx.project && subTabs.length > 1 && (
          <nav className="tf-subnav" aria-label="子视图切换">
            {subTabs.map(tab => (
              <button key={tab.id} type="button" data-delivery-step={tab.deliveryStep} data-workspace-view={tab.workspaceView || tab.id} aria-current={view === tab.id ? 'page' : undefined} className={`tf-subnav-tab${view === tab.id ? ' is-active' : ''}`} onClick={() => setView(tab.id)}>
                <span>{tab.label}</span>
                {tab.id === 'meeting' && ctx.activeRunStatus === 'awaiting_prd_approval' && <em className="st-nav-badge is-warn">待确认</em>}
              </button>
            ))}
          </nav>
        )}

        {error && (
          <div className="st-error-bar" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setError('')} aria-label="关闭"><X size={14} /></button>
          </div>
        )}

        <main className="st-workspace">
          <WorkspaceMain
            view={view}
            pinnedStage={pinnedStage}
            preferredInspectorTab={preferredInspectorTab}
            ctx={ctx}
            busy={busy}
            focusTaskId={focusTaskId}
            onFocusConsumed={() => setFocusTaskId(null)}
            setView={setView}
            selectStage={selectStage}
            openNewProject={() => setNewProjectOpen(true)}
            openDeliveryModal={() => setDeliveryModalOpen(true)}
            launchVersionModal={async version => { setLaunchVersion(version); setDeliveryModalOpen(true); }}
            confirm={confirm}
            showToast={showToast}
            actions={actions}
          />
        </main>
      </div>

      {sharedOverlays}
    </div>
  );
}

export function StudioEmbedded({ initialView = 'overview' }: { initialView?: StudioViewId }) {
  const [{ view, pinnedStage, preferredInspectorTab }, locate] = useState<{
    view: StudioViewId;
    pinnedStage: string;
    preferredInspectorTab: InspectorTabId | null;
  }>({ view: initialView, pinnedStage: '', preferredInspectorTab: null });
  const [error, setError] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  const toastTimer = useRef<number | null>(null);

  const setView = useCallback((v: StudioViewId) => locate({ view: v, pinnedStage: '', preferredInspectorTab: null }), []);
  const selectStage = useCallback((id: string) => locate({ view: viewForStage(id), pinnedStage: id, preferredInspectorTab: null }), []);
  const openLogs = useCallback((stageId?: string) => {
    const target = !stageId || stageId === 'release' ? 'coding' : stageId;
    locate({ view: 'execution', pinnedStage: target, preferredInspectorTab: 'logs' });
  }, []);
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(''), 3200);
  }, []);

  return (
    <StudioShell
      view={view}
      pinnedStage={pinnedStage}
      preferredInspectorTab={preferredInspectorTab}
      setView={setView}
      selectStage={selectStage}
      openLogs={openLogs}
      toastMsg={toastMsg}
      showToast={showToast}
      error={error}
      setError={setError}
    />
  );
}

export function StudioApp() {
  const [{ view, pinnedStage, preferredInspectorTab }, locate] = useState<{
    view: StudioViewId;
    pinnedStage: string;
    preferredInspectorTab: InspectorTabId | null;
  }>({ view: 'overview', pinnedStage: '', preferredInspectorTab: null });
  const [error, setError] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  const toastTimer = useRef<number | null>(null);

  const setView = useCallback((v: StudioViewId) => locate({ view: v, pinnedStage: '', preferredInspectorTab: null }), []);
  const selectStage = useCallback((id: string) => locate({ view: viewForStage(id), pinnedStage: id, preferredInspectorTab: null }), []);
  const openLogs = useCallback((stageId?: string) => {
    const target = !stageId || stageId === 'release' ? 'coding' : stageId;
    locate({ view: 'execution', pinnedStage: target, preferredInspectorTab: 'logs' });
  }, []);
  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(''), 3200);
  }, []);
  const onRunAutoLoaded = useCallback((run: RunRecord | null) => setView(defaultViewForRun(run)), [setView]);

  return (
    <RunProvider onBootstrapError={setError} onRunAutoLoaded={onRunAutoLoaded}>
      <StudioShell
        view={view}
        pinnedStage={pinnedStage}
        preferredInspectorTab={preferredInspectorTab}
        setView={setView}
        selectStage={selectStage}
        openLogs={openLogs}
        toastMsg={toastMsg}
        showToast={showToast}
        error={error}
        setError={setError}
      />
    </RunProvider>
  );
}
