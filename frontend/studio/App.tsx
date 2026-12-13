import { useActiveRail } from './useActiveRail';
import { canDownload } from './delivery';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BookOpenCheck,
  Cable,
  Check,
  ChevronRight,
  ChevronsUpDown,
  Command,
  Download,
  FileText,
  GitBranch,
  History,
  Menu,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Square,
  Trash2,
  Workflow,
  MessagesSquare,
  NotebookTabs,
  PackageCheck,
  TestTube2,
  X,
} from 'lucide-react';
import { formatTime, studioApi } from './api';
import { NewProjectModal, StartDeliveryModal } from './Modals';
import { TaskDagView } from './TaskDagView';
import { ExecutionView, RequirementsSpecView, TraceView } from './Views';
import type {
  AutomaticDeliveryStatus,
  ExecutionMode,
  HealthInfo,
  ProjectDetail,
  ProjectSummary,
  RunRecord,
  SseEventFrame,
  StudioViewId,
  WorkflowVersionRecord,
} from './types';

function Mark() {
  return <svg className="tf-mark" width="32" height="32" viewBox="0 0 36 36" aria-hidden="true">
    <rect x="1" y="1" width="34" height="34" rx="10" fill="currentColor" />
    <g stroke="white" strokeWidth="2.6" strokeLinecap="round" fill="none">
      <path d="M9 10h2c7 0 6 8 13 8h2M9 26h2c5 0 5-4 9-7" />
      <path d="M9 18h4" opacity=".65" />
    </g>
    <circle cx="26" cy="18" r="3" fill="white" />
  </svg>;
}

function runView(run: RunRecord | null): StudioViewId {
  if (!run) return 'requirements';
  return run.automaticDelivery?.status === 'awaiting_prd_approval' ? 'meeting' : 'execution';
}

function runStatusText(run: RunRecord, automatic?: AutomaticDeliveryStatus | null): string {
  const st = automatic?.status ?? run.automaticDelivery?.status ?? run.status;
  const map: Record<string, string> = {
    completed: (automatic ?? run.automaticDelivery)?.downloadReady ? '已通过验收' : '运行已结束',
    succeeded: '已完成',
    running: '运行中',
    queued: '准备中',
    stop_requested: '停止中',
    failed: '未通过',
    stopped: '已停止',
    interrupted: '已中断',
    paused: '已暂停',
    awaiting_human: '待人工决策',
    interrupted_recoverable: '可恢复断点',
    awaiting_prd_approval: '待确认 PRD',
    awaiting_spec: '待确认规格',
    awaiting_review: '待确认计划',
  };
  const label = map[st] || st;
  return run.automaticDelivery?.engine === 'agentic' ? `Agentic · ${label}` : label;
}

function mergeDelivery(run: RunRecord | null, flags?: AutomaticDeliveryStatus | null) {
  const state = run?.automaticDelivery;
  if (!state || !flags) return state ?? flags ?? null;
  if (state.status !== flags.status) return state;
  return { ...state, ...flags };
}

export function StudioApp() {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [automatic, setAutomatic] = useState<AutomaticDeliveryStatus | null>(null);
  const [{ view, pinnedStage }, locate] = useState<{ view: StudioViewId; pinnedStage: string }>({ view: 'requirements', pinnedStage: '' });
  const setView = useCallback((view: StudioViewId) => locate({ view, pinnedStage: '' }), []);
  const selectStage = useCallback((id: string) => {
    const target = id === 'prd' ? 'prd' : id === 'meeting' ? 'meeting' : id === 'release' ? 'delivery' :
      ['api_test', 'e2e_test', 'review'].includes(id) ? 'testing' : 'execution';
    locate({ view: target, pinnedStage: id });
  }, []);
  const mobileTabs = useActiveRail(view, Boolean(project));
  const selection = useRef(0);
  const [loadedSelection, setLoadedSelection] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
  const [launchVersion, setLaunchVersion] = useState<WorkflowVersionRecord | null>(null);
  const closeLaunch = () => {
    setDeliveryModalOpen(false);
    setLaunchVersion(null);
  };
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectFilter, setProjectFilter] = useState('');
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [sseEvents, setSseEvents] = useState<SseEventFrame[]>([]);
  const toastTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [projectMenuOpen]);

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

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(''), 3200);
  }, []);

  const sortedRuns = useMemo(() => (
    [...(project?.runs ?? [])].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  ), [project]);

  const currentRun = useMemo<RunRecord | null>(() => (
    sortedRuns.find(r => r.id === selectedRunId) ?? sortedRuns[0] ?? null
  ), [sortedRuns, selectedRunId]);

  const loadProject = useCallback(async (projectId: string, preferredRunId?: string) => {
    const request = ++selection.current;
    const { project: full } = await studioApi.getProject(projectId);
    if (selection.current !== request) return;
    const runs = [...(full.runs ?? [])].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const targetRun = runs.find(r => r.id === preferredRunId) ?? runs[0] ?? null;
    const status = targetRun?.automaticDelivery
      ? await studioApi.getAutomaticStatus(full.id, targetRun.id).catch(() => targetRun.automaticDelivery)
      : null;
    if (selection.current !== request) return;
    setLoadedSelection(request);
    setProject(full);
    setSelectedRunId(targetRun?.id ?? '');
    setAutomatic(mergeDelivery(targetRun, status));
    setSseEvents([]);
    if (!preferredRunId) setView(runView(targetRun));
    const url = new URL(window.location.href);
    url.searchParams.set('project', full.id);
    window.history.replaceState(null, '', url);
  }, []);

  const bootstrap = useCallback(async () => {
    try {
      const [h, { projects: list }] = await Promise.all([studioApi.health(), studioApi.listProjects()]);
      setHealth(h);
      setProjects(list);
      const params = new URLSearchParams(window.location.search);
      const paramProj = params.get('project');
      const target = list.find(p => p.id === paramProj) ?? list[0];
      if (target) {
        await loadProject(target.id);
      } else {
        setProject(null);
        setSelectedRunId('');
        setAutomatic(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法连接本地服务');
    }
  }, [loadProject]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Live SSE EventSource stream + fallback polling while run is active
  const activeRunStatus = automatic?.status ?? currentRun?.automaticDelivery?.status ?? currentRun?.status ?? '';
  const isRunActive = Boolean(project && currentRun && ['queued', 'running', 'stopping', 'pausing', 'stop_requested'].includes(activeRunStatus));
  const awaiting = ['awaiting_prd_approval', 'awaiting_human'].includes(activeRunStatus);
  useEffect(() => {
    if (activeRunStatus === 'awaiting_prd_approval') setView('meeting');
    if (activeRunStatus === 'awaiting_human') setView('execution');
  }, [currentRun?.id, activeRunStatus]);

  useEffect(() => {
    if (!project || !currentRun) {
      setSseConnected(false);
      setSseEvents([]);
      return;
    }
    let cancelled = false;
    let inFlight = false;
    let nextRefresh: number | undefined;
    let lastUpdate = currentRun.updatedAt;
    const refreshRun = async () => {
      if (cancelled || inFlight || document.hidden) return;
      const snapshot = selection.current;
      inFlight = true;
      try {
        let auto = currentRun.automaticDelivery
          ? await studioApi.getAutomaticStatus(project.id, currentRun.id).catch(() => null) : null;
        if (cancelled || snapshot !== selection.current) return;
        if (auto?.updatedAt && auto.updatedAt === lastUpdate && auto.status === activeRunStatus) return;
        const { run } = await studioApi.getRun(project.id, currentRun.id);
        if (run.automaticDelivery && run.automaticDelivery.status !== auto?.status) {
          auto = await studioApi.getAutomaticStatus(project.id, currentRun.id).catch(() => null);
        }
        if (cancelled || snapshot !== selection.current) return;
        lastUpdate = run.updatedAt;
        setProject(prev => {
          if (!prev || prev.id !== project.id) return prev;
          const nextRuns = prev.runs.map(r => (r.id === run.id ? run : r));
          return { ...prev, runs: nextRuns };
        });
        setAutomatic(mergeDelivery(run, auto));
      } catch { /* Fallback polling retries transient errors. */ }
      finally { inFlight = false; }
    };

    let es: EventSource | null = null;
    if (isRunActive && typeof window !== 'undefined' && typeof window.EventSource === 'function') {
      const sseUrl = `/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(currentRun.id)}/events`;
      es = new EventSource(sseUrl);
      const onFrame = (ev: MessageEvent) => {
        if (cancelled) return;
        try {
          const frame = JSON.parse(ev.data) as SseEventFrame;
          if (frame.eventType !== 'heartbeat') {
            setSseEvents(prev => [...prev.slice(-39), frame]);
            if (['run.status', 'node.status', 'checkpoint.created'].includes(frame.eventType)) {
              if (nextRefresh === undefined) nextRefresh = window.setTimeout(() => {
                nextRefresh = undefined;
                void refreshRun();
              }, 220);
            }
          }
        } catch { /* ignore malformed frame */ }
      };
      es.onopen = () => { if (!cancelled) setSseConnected(true); };
      es.onerror = () => { if (!cancelled) setSseConnected(false); };
      for (const name of ['run.status', 'node.status', 'node.log', 'node.artifact', 'checkpoint.created']) {
        es.addEventListener(name, onFrame as EventListener);
      }
    } else {
      setSseConnected(false);
    }

    const watch = isRunActive || awaiting;
    const onVisible = () => { if (!document.hidden) void refreshRun(); };
    if (watch) document.addEventListener('visibilitychange', onVisible);
    const timer = watch ? window.setInterval(() => { void refreshRun(); }, awaiting ? 8000 : 3000) : null;
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (es) es.close();
      if (timer) window.clearInterval(timer);
      window.clearTimeout(nextRefresh);
      setSseConnected(false);
    };
  }, [isRunActive, awaiting, activeRunStatus, project?.id, currentRun?.id, selectedRunId, loadedSelection, automatic?.prdApproval?.round]);
  useEffect(() => setSseEvents([]), [project?.id, currentRun?.id]);

  const handleSelectRun = async (runId: string) => {
    if (!project) return;
    setMobileNavOpen(false);
    try {
      const request = ++selection.current;
      const { run } = await studioApi.getRun(project.id, runId);
      const auto = run.automaticDelivery ? await studioApi.getAutomaticStatus(project.id, runId).catch(() => run.automaticDelivery) : null;
      if (request !== selection.current) return;
      setProject(prev => prev?.id === project.id ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev);
      setLoadedSelection(request);
      setSelectedRunId(runId);
      setAutomatic(mergeDelivery(run, auto));
      setSseEvents([]);
      setView(runView(run));
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取运行记录失败');
    }
  };

  const handleCreateProject = async (payload: { name?: string; filename: string; content?: string; fileBase64?: string }) => {
    setBusy(true);
    try {
      const { project: created } = await studioApi.createProject(payload);
      const { projects: list } = await studioApi.listProjects();
      setProjects(list);
      setNewProjectOpen(false);
      await loadProject(created.id);
      setView('requirements');
      showToast(`已创建项目「${created.name}」`);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProject = async (target: ProjectSummary) => {
    if (!window.confirm(`确认删除项目「${target.name}」？`)) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.deleteProject(target.id, target.name);
      const { projects: list } = await studioApi.listProjects();
      setProjects(list);
      if (project?.id === target.id) {
        if (list[0]) await loadProject(list[0].id);
        else { setProject(null); setSelectedRunId(''); setAutomatic(null); }
      }
      showToast('项目已删除');
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSource = async (content: string) => {
    if (!project) return;
    const rev = project.sourceVersion?.revision ?? project.currentSourceRevision ?? '';
    const gen = project.sourceVersion?.generation ?? project.sourceGeneration ?? 0;
    await studioApi.updateSource(project.id, rev, gen, project.source?.filename || 'requirements.md', content);
    await loadProject(project.id, currentRun?.id);
    showToast('需求已更新为新版本');
  };

  const handleStartDelivery = async (opts: {
    engine: 'agentic' | 'legacy';
    workflowTemplate: 'standard' | 'fast';
    requirePrdApproval: boolean;
    workflowVersionId?: string;
    executionMode?: ExecutionMode;
    targetRepoPath?: string;
    sourceCommit?: string | null;
  }) => {
    if (!project) return;
    setBusy(true);
    setError('');
    try {
      const { run } = await studioApi.startRun(project.id, {
        expectedSourceRevision: project.sourceVersion?.revision ?? project.currentSourceRevision,
        expectedSourceGeneration: project.sourceVersion?.generation ?? project.sourceGeneration,
        engine: opts.engine,
        modelUsageConfirmed: true,
        workflowTemplate: opts.workflowTemplate,
        requirePrdApproval: opts.requirePrdApproval,
        workflowVersionId: opts.workflowVersionId,
        executionMode: opts.executionMode,
        targetRepoPath: opts.targetRepoPath,
        sourceCommit: opts.sourceCommit,
      });
      closeLaunch();
      setProject(prev => (prev ? { ...prev, runs: [run, ...prev.runs.filter(r => r.id !== run.id)] } : prev));
      setSelectedRunId(run.id);
      setAutomatic(run.automaticDelivery ?? { status: run.status || 'running', stage: 'spec', engine: opts.engine });
      setView('execution');
      showToast(
        opts.executionMode === 'brownfield'
          ? '已启动存量 Git 仓库增量改造（隔离 Worktree）'
          : opts.requirePrdApproval
            ? '已启动自动交付（需求会议后将暂停等待确认 PRD）'
            : '已启动自动交付',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动失败');
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchWorkflowVersion = async (version: WorkflowVersionRecord) => {
    if (!project || busy) return;
    setError('');
    setLaunchVersion(version);
    setDeliveryModalOpen(true);
  };

  const handlePauseRun = async () => {
    if (!project || !currentRun) return;
    setBusy(true);
    try {
      const { run } = await studioApi.pauseRun(project.id, currentRun.id);
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev));
      setAutomatic(run.automaticDelivery ?? null);
      showToast('已请求暂停，将在安全检查点停止');
    } catch (err) {
      setError(err instanceof Error ? err.message : '暂停失败');
    } finally {
      setBusy(false);
    }
  };

  const handleResumeRun = async () => {
    if (!project || !currentRun) return;
    setBusy(true);
    try {
      const { run } = await studioApi.resumeRun(project.id, currentRun.id);
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev));
      setAutomatic(run.automaticDelivery ?? null);
      showToast('已从检查点恢复执行');
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复失败');
    } finally {
      setBusy(false);
    }
  };

  const handleHumanDecision = async (nodeId: string, action: 'approve' | 'revise' | 'reject', feedback?: string) => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      const { run } = await studioApi.humanDecision(project.id, currentRun.id, { nodeId, action, feedback });
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev));
      setAutomatic(run.automaticDelivery ?? null);
      showToast(action === 'approve' ? `已批准节点 ${nodeId} 继续执行` : action === 'revise' ? `已提交修订意见并重跑 ${nodeId}` : `已驳回并终止运行`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '人工决策提交失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRetryNode = async (nodeId: string, feedback: string) => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      const { run } = await studioApi.retryNode(project.id, currentRun.id, { nodeId, feedback,
        modelUsageConfirmed: nodeId !== 'release' || currentRun.executionMode === 'brownfield' });
      setProject(prev => prev?.id === project.id ? { ...prev, runs: prev.runs.map(r => r.id === run.id ? run : r) } : prev);
      setAutomatic(run.automaticDelivery ?? null);
      setView('execution');
      showToast('已从所选节点继续，后续结果将重新计算');
    } catch (err) {
      setError(err instanceof Error ? err.message : '重试失败');
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackCheckpoint = async (checkpointId: string) => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.rollbackCheckpoint(project.id, currentRun.id, { checkpointId });
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === res.run.id ? res.run : r)) } : prev));
      showToast(`已安全回滚至 ${res.restoredCommitSha.slice(0, 8)}，失败现场保留在 ${res.rescueRef}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '检查点回滚失败');
    } finally {
      setBusy(false);
    }
  };

  const handleMergeBranch = async () => {
    if (!project || !currentRun) return;
    if (!window.confirm(`确认将候选分支 ${currentRun.gitBranch || ''} 合并回本地主仓库？`)) return;
    setBusy(true);
    setError('');
    try {
      const res = await studioApi.mergeBranch(project.id, currentRun.id);
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === res.run.id ? res.run : r)) } : prev));
      showToast(`已安全合并至 ${res.merge.targetBranch}（提交 ${res.merge.mergeCommitSha.slice(0, 8)}）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '候选分支合并失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePrdDecision = async (action: 'approve' | 'revise', text?: string) => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      const currentHash = automatic?.prdApproval?.prdHash ?? currentRun.prdApproval?.prdHash ?? undefined;
      const res = await studioApi.approvePrd(project.id, currentRun.id, {
        action,
        ...(action === 'approve' ? { note: text, expectedPrdHash: currentHash } : { feedback: text }),
      });
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === res.run.id ? res.run : r)) } : prev));
      setAutomatic(res.automaticDelivery);
      if (action === 'approve') setView('execution');
      showToast(action === 'approve' ? '已批准 PRD 基线，正在进入设计规格阶段' : '已提交修订意见，正在重开多角色需求讨论会');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'PRD 审批操作失败';
      setError(msg);
      throw err;
    } finally {
      setBusy(false);
    }
  };

  const handleStopDelivery = async () => {
    if (!project || !currentRun) return;
    if (!window.confirm('确认停止当前自动交付？')) return;
    setBusy(true);
    try {
      const auto = await studioApi.stopAutomatic(project.id, currentRun.id);
      setAutomatic(auto);
      showToast('已请求停止自动交付');
    } catch (err) {
      setError(err instanceof Error ? err.message : '停止失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRetryArchive = async () => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      showToast('正在干净目录重新复验 ZIP（不调模型）…');
      const rv = await studioApi.verifyArchive(project.id, currentRun.id);
      await loadProject(project.id, currentRun.id);
      if (rv.status === 'checks_passed') showToast('ZIP 复验已通过，现在可直接下载源码');
      else setError('干净目录 ZIP 复验仍未通过，请查看详情');
    } catch (err) {
      setError(err instanceof Error ? err.message : '复验失败');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePreview = async (start: boolean) => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      showToast(start ? '正在沙盒中启动在线预览…' : '正在停止在线预览…');
      const res = start
        ? await studioApi.startPreview(project.id, currentRun.id)
        : await studioApi.stopPreview(project.id, currentRun.id);
      setAutomatic(prev => (prev ? { ...prev, preview: res.preview } : prev));
      showToast(start && res.preview?.url ? `在线预览已启动：${res.preview.url}` : '在线预览已停止');
    } catch (err) {
      setError(err instanceof Error ? err.message : '预览操作失败');
    } finally {
      setBusy(false);
    }
  };

  const handleIterateDelivery = async (feedback: string) => {
    if (!project || !currentRun) return;
    setBusy(true);
    setError('');
    try {
      showToast('正在基于当前版本创建增量修改迭代…');
      const { run: nextRun } = await studioApi.iterateDelivery(
        project.id,
        currentRun.id,
        feedback,
        currentRun.workflowTemplate || 'standard',
      );
      await loadProject(project.id, nextRun.id);
      setView('execution');
      showToast('增量修改迭代已启动');
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动增量修改失败');
    } finally {
      setBusy(false);
    }
  };

  const ad = automatic ?? currentRun?.automaticDelivery ?? null;
  const downloadReady = canDownload(ad);
  const downloadUrl = downloadReady && project && currentRun
    ? `/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(currentRun.id)}/automatic-delivery/download`
    : null;
  const canStartAutomatic = Boolean(
    project
    && !isRunActive && !awaiting
    && (health?.agenticDelivery?.ready === true || (health?.automaticDelivery?.ready === true && health?.automaticDelivery?.available === true)),
  );

  const navGroups: {
    groupLabel: string;
    items: { id: StudioViewId; step?: string; label: string; icon: typeof FileText; badge?: string | number; badgeTone?: 'warn' | 'accent' }[];
  }[] = [
    {
      groupLabel: '需求与设计',
      items: [
        { id: 'requirements', step: 'source', label: '需求原文', icon: FileText },
        { id: 'meeting', step: 'meeting', label: '需求会议', icon: MessagesSquare, badge: activeRunStatus === 'awaiting_prd_approval' ? '待确认' : undefined, badgeTone: 'warn' },
        { id: 'prd', step: 'prd', label: '需求规格', icon: BookOpenCheck },
        { id: 'spec', step: 'spec', label: '设计规格', icon: NotebookTabs },
      ],
    },
    {
      groupLabel: '编排与执行',
      items: [
        { id: 'execution', step: 'coding', label: '运行总览', icon: Workflow },
        { id: 'tasks', step: 'plan', label: '任务编排图', icon: GitBranch, badge: currentRun?.tasks?.length || undefined },
      ],
    },
    {
      groupLabel: '验收与交付',
      items: [
        { id: 'testing', step: 'testing', label: '测试与审查', icon: TestTube2 },
        { id: 'delivery', step: 'delivery', label: '版本交付', icon: PackageCheck },
        { id: 'trace', label: '运行复盘', icon: Activity },
      ],
    },
  ];
  const navItems = navGroups.flatMap(g => g.items);
  const currentRunIdx = currentRun ? sortedRuns.findIndex(r => r.id === currentRun.id) : -1;
  const currentRunNum = currentRunIdx >= 0 ? sortedRuns.length - currentRunIdx : null;
  const topStatusTone = activeRunStatus === 'completed' || activeRunStatus === 'succeeded'
    ? 'is-pass'
    : activeRunStatus === 'failed' || activeRunStatus === 'interrupted'
      ? 'is-fail'
      : awaiting || activeRunStatus === 'paused'
        ? 'is-warn'
        : isRunActive
          ? 'is-live'
          : 'is-idle';

  const paletteCommands = useMemo(() => {
    const list: { group: string; label: string; hint?: string; run: () => void }[] = [
      ...navItems.map(n => ({
        group: '视图',
        label: `前往「${n.label}」`,
        hint: '工作区',
        run: () => setView(n.id),
      })),
      ...(currentRun?.tasks ?? []).map(t => ({
        group: '任务节点',
        label: `${t.id} · ${t.workflowModule?.name || t.title}`,
        hint: t.phase || t.owner || '任务',
        run: () => { setView('tasks'); setFocusTaskId(t.id); },
      })),
      ...projects.map(p => ({
        group: '项目',
        label: `切换项目：${p.name}`,
        hint: p.id === project?.id ? '当前' : '项目',
        run: () => { void loadProject(p.id); },
      })),
      ...sortedRuns.slice(0, 8).map((r, i) => ({
        group: '运行记录',
        label: `运行 #${sortedRuns.length - i} · ${runStatusText(r, r.id === currentRun?.id ? automatic : null)}`,
        hint: formatTime(r.createdAt, true),
        run: () => { void handleSelectRun(r.id); },
      })),
    ];
    const q = paletteQuery.trim().toLowerCase();
    return q ? list.filter(c => `${c.group} ${c.label} ${c.hint || ''}`.toLowerCase().includes(q)).slice(0, 14) : list.slice(0, 12);
  }, [navItems, currentRun, projects, project?.id, sortedRuns, automatic, paletteQuery, loadProject]);

  return (
    <div className="st-app">
      {/* Left Minimal Sidebar */}
      <aside className={`st-sidebar${mobileNavOpen ? ' is-open' : ''}`} aria-label="主导航">
        <div className="st-sidebar-brand">
          <a href="/" className="st-brand-link">
            <Mark />
            <strong>Taskflow</strong>
          </a>
          <button type="button" className="st-icon-btn st-mobile-only" onClick={() => setMobileNavOpen(false)} aria-label="关闭菜单">
            <X size={16} />
          </button>
        </div>

        {/* Modern Compact Project Switcher Dropdown */}
        <div className="st-sidebar-section st-project-switcher" ref={projectMenuRef}>
          <div className="st-sec-head">
            <span>当前项目 ({projects.length})</span>
            <button type="button" id="new-project" className="st-tiny-btn" onClick={() => setNewProjectOpen(true)}>
              <Plus size={13} /> 新建
            </button>
          </div>
          <button
            type="button"
            className={`st-proj-trigger${projectMenuOpen ? ' is-open' : ''}`}
            aria-expanded={projectMenuOpen}
            aria-haspopup="listbox"
            onClick={() => { setProjectMenuOpen(v => !v); setProjectFilter(''); }}
          >
            <span className="st-proj-avatar" aria-hidden="true">
              {(project?.name || 'T').slice(0, 1).toUpperCase()}
            </span>
            <span className="st-proj-trigger-text">
              <strong>{project?.name || '选择或新建项目'}</strong>
              <small>{project ? `${sortedRuns.length} 次运行` : '点击创建项目'}</small>
            </span>
            <ChevronsUpDown size={14} className="st-proj-chev" />
          </button>

          {projectMenuOpen && (
            <div className="st-proj-popover" role="listbox" aria-label="切换项目">
              {projects.length > 4 && (
                <div className="st-proj-search">
                  <Search size={12} />
                  <input
                    autoFocus
                    type="text"
                    placeholder="筛选项目…"
                    value={projectFilter}
                    onChange={e => setProjectFilter(e.target.value)}
                  />
                </div>
              )}
              <div className="st-proj-popover-list">
                {projects
                  .filter(p => !projectFilter.trim() || p.name.toLowerCase().includes(projectFilter.trim().toLowerCase()))
                  .map(p => (
                    <div key={p.id} className={`st-project-item${p.id === project?.id ? ' is-active' : ''}`}>
                      <button
                        type="button"
                        className="st-project-btn"
                        onClick={() => {
                          void loadProject(p.id);
                          setProjectMenuOpen(false);
                          setMobileNavOpen(false);
                        }}
                      >
                        <span className="st-project-name">{p.name}</span>
                        {p.id === project?.id && <Check size={13} className="st-proj-check" />}
                      </button>
                      <button
                        type="button"
                        className="st-project-del"
                        title={`删除 ${p.name}`}
                        aria-label={`删除 ${p.name}`}
                        onClick={() => { setProjectMenuOpen(false); void handleDeleteProject(p); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                {projects.length === 0 && <div className="st-sidebar-empty">暂无项目，点击下方新建</div>}
              </div>
              <button
                type="button"
                className="st-proj-popover-add"
                onClick={() => { setProjectMenuOpen(false); setNewProjectOpen(true); }}
              >
                <Plus size={13} /> 新建项目
              </button>
            </div>
          )}
        </div>

        {project && (
          <nav className="st-sidebar-nav" aria-label="工作区视图">
            {navGroups.map(group => (
              <div key={group.groupLabel} className="st-sidebar-section">
                <div className="st-sec-head"><span>{group.groupLabel}</span></div>
                <div className="st-nav-list">
                  {group.items.map(({ id, step, label, icon: Icon, badge, badgeTone }) => (
                    <button
                      key={id}
                      type="button"
                      data-workspace-view={id === 'requirements' ? 'source' : id}
                      data-delivery-step={step}
                      aria-current={view === id ? 'page' : undefined}
                      className={`st-nav-item${view === id ? ' is-active' : ''}`}
                      onClick={() => { setView(id); setMobileNavOpen(false); }}
                    >
                      <Icon size={16} strokeWidth={1.85} />
                      <span>{label}</span>
                      {badge ? <em className={`st-nav-badge${badgeTone ? ` is-${badgeTone}` : ''}`}>{badge}</em> : null}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </nav>
        )}

        {sortedRuns.length > 0 && (
          <div className="st-sidebar-section st-runs-section">
            <div className="st-sec-head">
              <span><History size={12} /> 运行记录</span>
              <span className="st-sec-count">{sortedRuns.length}</span>
            </div>
            <select
              id="run-select"
              className="st-run-select"
              value={currentRun?.id ?? ''}
              onChange={e => void handleSelectRun(e.target.value)}
              aria-label="切换运行记录"
            >
              {sortedRuns.map((r, i) => (
                <option key={r.id} value={r.id} title={formatTime(r.createdAt, true)}>
                  #{sortedRuns.length - i} · {runStatusText(r, r.id === currentRun?.id ? automatic : null)}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="st-sidebar-foot">
          <a href="/agent-settings.html"><Settings2 size={14} /> Agent 角色</a>
          <a href="/api-settings.html"><Settings2 size={14} /> API 服务</a>
          <a href="/factory.html?view=mcp"><Cable size={14} /> MCP 工具</a>
        </div>
      </aside>

      {mobileNavOpen && <div className="st-drawer-backdrop" onClick={() => setMobileNavOpen(false)} />}

      {/* Main Content Area */}
      <div className="st-main-col">
        {/* Compact 56px Single Top Header */}
        <header className="st-topbar">
          <div className="st-topbar-left">
            <button type="button" className="st-icon-btn st-mobile-only" onClick={() => setMobileNavOpen(true)} aria-label="打开导航">
              <Menu size={17} />
            </button>
            <h1 className="st-topbar-title">{project?.name || '项目工作台'}</h1>
            {project && <span className="tf-crumb"><ChevronRight size={14} />{navItems.find(n => n.id === view)?.label}</span>}
            {currentRun && (
              <span className={`st-run-chip ${topStatusTone}`} title={`运行 ${currentRun.id}`}>
                <i aria-hidden="true" />
                {currentRunNum ? `#${currentRunNum} · ` : ''}
                {runStatusText(currentRun, automatic)}
                {isRunActive && sseConnected ? ' · SSE' : ''}
              </span>
            )}
          </div>

          <div className="st-topbar-right">
            <button
              type="button"
              id="open-command-palette"
              className="st-btn st-btn-ghost st-btn-sm st-search-trigger"
              onClick={() => { setPaletteOpen(true); setPaletteQuery(''); }}
              title="全局检索 (Ctrl+K)"
            >
              <Search size={13} />
              <span>检索</span>
              <kbd>Ctrl K</kbd>
            </button>
            <button type="button" className="st-icon-btn" onClick={() => void bootstrap()} title="刷新" aria-label="刷新">
              <RefreshCw size={15} />
            </button>
            {ad?.canRequestStop && (
              <button type="button" id="stop-automatic" className="st-btn st-btn-danger-ghost st-btn-sm" onClick={() => void handleStopDelivery()} disabled={busy}>
                <Square size={12} /> 停止
              </button>
            )}
            {downloadUrl && (
              <a id="automatic-download" className="st-btn st-btn-emerald st-btn-sm" href={downloadUrl}>
                <Download size={13} /> 下载源码
              </a>
            )}
            {project && !isRunActive && !awaiting && <button
              type="button"
              id="start-automatic"
              className={'st-btn st-btn-sm ' + (currentRun ? 'st-btn-ghost' : 'st-btn-primary')}
              disabled={!canStartAutomatic || busy}
              onClick={() => setDeliveryModalOpen(true)}
            >
              <Play size={13} />{currentRun ? '新运行' : '启动工作流'}
            </button>}
          </div>
        </header>

        {/* Mobile Quick View Bar */}
        {project && (
          <nav className="st-mobile-tabs" aria-label="视图切换" ref={mobileTabs}>
            {navItems.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-current={view === id ? 'page' : undefined}
                className={view === id ? 'is-active' : ''}
                onClick={() => setView(id)}
              >
                {label}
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

        {/* Full-Height Workspace Canvas */}
        <main className="st-workspace">
          {!project ? (
            <div className="st-empty">
              <Mark />
              <h3>从一份需求开始</h3>
              <p>粘贴想法或导入文档。标准流程会先组织产品、架构与测试三方讨论，等你确认范围后再进入设计和开发。</p>
              <button type="button" className="st-btn st-btn-primary" onClick={() => setNewProjectOpen(true)}>
                <Plus size={15} /> 新建第一个项目
              </button>
            </div>
          ) : view === 'requirements' || view === 'spec' ? (
            <RequirementsSpecView
              key={project.id}
              showSpec={view === 'spec'}
              onMeeting={() => setView('meeting')}
              onBaseline={() => setView('prd')}
              project={project}
              run={currentRun}
              busy={busy || isRunActive}
              onSaveSource={handleSaveSource}
              onStartDelivery={() => setDeliveryModalOpen(true)}
            />
          ) : view === 'tasks' ? (
            <TaskDagView
              key={currentRun?.id ?? project.id}
              onStageSelect={selectStage}
              projectId={project.id}
              run={currentRun}
              automatic={automatic}
              focusTaskId={focusTaskId}
              onFocusConsumed={() => setFocusTaskId(null)}
              onStartDelivery={() => setDeliveryModalOpen(true)}
              onLaunchVersion={handleLaunchWorkflowVersion}
              onToast={showToast}
            />
          ) : view !== 'trace' ? (
            <ExecutionView
              key={currentRun?.id ?? project.id}
              view={view} pinnedStage={pinnedStage} onStageSelect={selectStage}
              onRetryNode={handleRetryNode}
              project={project}
              run={currentRun}
              automatic={automatic}
              busy={busy}
              sseConnected={sseConnected}
              sseEvents={sseEvents}
              onStartDelivery={() => setDeliveryModalOpen(true)}
              onPauseRun={() => void handlePauseRun()}
              onResumeRun={() => void handleResumeRun()}
              onHumanDecision={handleHumanDecision}
              onRollbackCheckpoint={handleRollbackCheckpoint}
              onMergeBranch={handleMergeBranch}
              onRetryArchive={() => void handleRetryArchive()}
              onTogglePreview={start => void handleTogglePreview(start)}
              onIterate={feedback => void handleIterateDelivery(feedback)}
              onPrdDecision={handlePrdDecision}
              onToast={showToast}
            />
          ) : (
            <TraceView run={currentRun} automatic={automatic} />
          )}
        </main>
      </div>

      <NewProjectModal
        open={newProjectOpen}
        busy={busy}
        onClose={() => setNewProjectOpen(false)}
        onCreate={handleCreateProject}
      />
      <StartDeliveryModal
        open={deliveryModalOpen}
        busy={busy}
        health={health}
        projectId={project?.id}
        launchVersion={launchVersion}
        onClose={closeLaunch}
        onStart={handleStartDelivery}
      />

      {paletteOpen && (
        <div className="st-modal-backdrop" role="presentation" onClick={() => setPaletteOpen(false)}>
          <div className="st-palette" role="dialog" aria-modal="true" aria-label="全局快速检索" onClick={e => e.stopPropagation()}>
            <div className="st-palette-input-row">
              <Search size={15} />
              <input
                autoFocus
                type="text"
                value={paletteQuery}
                onChange={e => setPaletteQuery(e.target.value)}
                placeholder="检索项目、任务节点、运行记录或切换视图…"
              />
              <kbd>ESC</kbd>
            </div>
            <div className="st-palette-list">
              {paletteCommands.length === 0 ? (
                <div className="st-palette-empty">未找到匹配项</div>
              ) : paletteCommands.map((cmd, idx) => (
                <button
                  key={`${cmd.group}-${idx}`}
                  type="button"
                  className="st-palette-item"
                  onClick={() => {
                    cmd.run();
                    setPaletteOpen(false);
                    setPaletteQuery('');
                  }}
                >
                  <span className="st-palette-group">{cmd.group}</span>
                  <span className="st-palette-label">{cmd.label}</span>
                  {cmd.hint && <span className="st-palette-hint">{cmd.hint}</span>}
                </button>
              ))}
            </div>
            <div className="st-palette-foot">
              <span><Command size={11} /> Ctrl+K 随时唤起</span>
              <span>点击条目立即跳转</span>
            </div>
          </div>
        </div>
      )}

      {toastMsg && <div className="st-toast" role="status">{toastMsg}</div>}
    </div>
  );
}
