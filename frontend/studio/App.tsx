import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Cable,
  Check,
  ChevronRight,
  Command,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  History,
  Loader2,
  Menu,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Square,
  Trash2,
  Workflow,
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

type StepState = 'done' | 'working' | 'failed' | 'idle';

function computeCompactSteps(run: RunRecord | null, automatic: AutomaticDeliveryStatus | null): {
  id: string;
  label: string;
  state: StepState;
  targetView: StudioViewId;
}[] {
  const ad = automatic ?? run?.automaticDelivery ?? null;
  const status = ad?.status ?? run?.status ?? 'idle';
  const stage = ad?.stage ?? '';
  const failed = ['failed', 'stopped', 'interrupted'].includes(status);
  const completed = status === 'completed' || status === 'succeeded';
  const hasSpec = Boolean(run?.specRevision || run?.spec || ad?.specRevision);
  const hasPlan = Boolean(run?.planRevision || (run?.tasks?.length ?? 0) > 0 || ad?.planRevision);
  const attempts = ad?.attempts ?? [];
  const accepted = attempts.some(a => a.routing === 'accepted' && a.status === 'passed');

  const rankMap: Record<string, number> = {
    source: 0,
    intake: 0,
    meeting: 1,
    spec: 2,
    plan: 3,
    planning: 3,
    design_review: 3,
    coding: 4,
    verification: 5,
    testing: 5,
    api_test: 5,
    e2e_test: 5,
    review: 5,
    delivery: 6,
    release: 6,
  };
  const rank = completed ? 7 : (rankMap[stage] ?? (run ? 2 : 0));

  const s = (condDone: boolean, condCurrent: boolean): StepState => {
    if (condDone) return 'done';
    if (condCurrent) return failed ? 'failed' : 'working';
    return 'idle';
  };

  const meetingStatus = ad?.nodeTraces?.meeting?.status;
  const hasMeeting = meetingStatus === 'passed' || meetingStatus === 'skipped';
  const awaitingPrd = status === 'awaiting_prd_approval' || meetingStatus === 'awaiting_approval';

  return [
    { id: 'source', label: '需求', state: 'done', targetView: 'requirements' },
    { id: 'meeting', label: '讨论', state: awaitingPrd ? 'working' : s(hasMeeting || hasSpec || rank > 1, stage === 'meeting'), targetView: 'execution' },
    { id: 'spec', label: '规格', state: s(hasSpec || rank > 2, Boolean(run) && stage === 'spec'), targetView: 'requirements' },
    { id: 'plan', label: '编排', state: s(hasPlan || rank > 3, stage === 'plan' || stage === 'planning'), targetView: 'tasks' },
    { id: 'coding', label: '编码', state: s(completed || accepted || rank > 4, stage === 'coding'), targetView: 'execution' },
    { id: 'testing', label: '验收', state: s(completed || accepted || rank > 5, ['verification', 'testing', 'api_test', 'e2e_test', 'review'].includes(stage)), targetView: 'execution' },
    { id: 'delivery', label: '交付', state: s(completed, stage === 'delivery' || stage === 'release'), targetView: 'execution' },
  ];
}

function runStatusText(run: RunRecord, automatic?: AutomaticDeliveryStatus | null): string {
  const st = automatic?.status ?? run.automaticDelivery?.status ?? run.status;
  const map: Record<string, string> = {
    completed: '已通过验收',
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

export function StudioApp() {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [automatic, setAutomatic] = useState<AutomaticDeliveryStatus | null>(null);
  const [view, setView] = useState<StudioViewId>('tasks');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toastMsg, setToastMsg] = useState('');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [deliveryModalOpen, setDeliveryModalOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [sseEvents, setSseEvents] = useState<SseEventFrame[]>([]);
  const toastTimer = useRef<number | null>(null);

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
    const { project: full } = await studioApi.getProject(projectId);
    setProject(full);
    const runs = [...(full.runs ?? [])].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const targetRun = runs.find(r => r.id === preferredRunId) ?? runs[0] ?? null;
    setSelectedRunId(targetRun?.id ?? '');
    if (targetRun?.automaticDelivery) {
      try {
        const auto = await studioApi.getAutomaticStatus(full.id, targetRun.id);
        setAutomatic(auto);
      } catch {
        setAutomatic(targetRun.automaticDelivery);
      }
    } else {
      setAutomatic(null);
    }
    // Smart initial view: if tasks exist show DAG, otherwise requirements/spec
    if (!preferredRunId) {
      setView((targetRun?.tasks?.length ?? 0) > 0 ? 'tasks' : 'requirements');
    }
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
  const isRunActive = Boolean(project && currentRun && ['queued', 'running', 'stop_requested'].includes(activeRunStatus));

  useEffect(() => {
    if (!project || !currentRun) {
      setSseConnected(false);
      setSseEvents([]);
      return;
    }
    let cancelled = false;
    const refreshRun = async () => {
      try {
        const [{ run }, auto] = await Promise.all([
          studioApi.getRun(project.id, currentRun.id),
          currentRun.automaticDelivery ? studioApi.getAutomaticStatus(project.id, currentRun.id).catch(() => null) : Promise.resolve(null),
        ]);
        if (cancelled) return;
        setProject(prev => {
          if (!prev || prev.id !== project.id) return prev;
          const nextRuns = prev.runs.map(r => (r.id === run.id ? run : r));
          return { ...prev, runs: nextRuns };
        });
        if (auto) setAutomatic(auto);
      } catch { /* ignore transient hiccup */ }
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
              void refreshRun();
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

    const timer = isRunActive ? window.setInterval(() => { void refreshRun(); }, 1500) : null;
    return () => {
      cancelled = true;
      if (es) es.close();
      if (timer) window.clearInterval(timer);
      setSseConnected(false);
    };
  }, [isRunActive, project?.id, currentRun?.id]);

  const handleSelectRun = async (runId: string) => {
    if (!project) return;
    setSelectedRunId(runId);
    setMobileNavOpen(false);
    try {
      const { run } = await studioApi.getRun(project.id, runId);
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev));
      if (run.automaticDelivery) {
        const auto = await studioApi.getAutomaticStatus(project.id, runId).catch(() => run.automaticDelivery ?? null);
        setAutomatic(auto);
      } else {
        setAutomatic(null);
      }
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
    complexityTrack?: 'auto' | 'simple' | 'complex';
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
        workflowTemplate: opts.workflowTemplate,
        complexityTrack: opts.complexityTrack,
        requirePrdApproval: opts.requirePrdApproval,
        workflowVersionId: opts.workflowVersionId,
        executionMode: opts.executionMode,
        targetRepoPath: opts.targetRepoPath,
        sourceCommit: opts.sourceCommit,
      });
      setDeliveryModalOpen(false);
      setProject(prev => (prev ? { ...prev, runs: [run, ...prev.runs.filter(r => r.id !== run.id)] } : prev));
      setSelectedRunId(run.id);
      setAutomatic(run.automaticDelivery ?? { status: run.status || 'running', stage: 'spec', engine: opts.engine });
      setView('execution');
      const trackLabel = run.complexityAssessment?.label || run.automaticDelivery?.complexityAssessment?.label;
      showToast(
        opts.executionMode === 'brownfield'
          ? '已启动存量 Git 仓库增量改造（隔离 Worktree）'
          : trackLabel
            ? `已按「${trackLabel}」启动自动交付`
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
    if (!project) return;
    setBusy(true);
    setError('');
    try {
      const { run } = await studioApi.startRun(project.id, {
        expectedSourceRevision: project.sourceVersion?.revision ?? project.currentSourceRevision,
        expectedSourceGeneration: project.sourceVersion?.generation ?? project.sourceGeneration,
        workflowVersionId: version.id,
        executionMode: version.graph.executionMode,
      });
      setProject(prev => (prev ? { ...prev, runs: [run, ...prev.runs.filter(r => r.id !== run.id)] } : prev));
      setSelectedRunId(run.id);
      setAutomatic(run.automaticDelivery ?? { status: run.status || 'running', stage: 'spec', engine: 'agentic' });
      setView('execution');
      showToast(`已按锁定工作流版本 ${version.versionTag} 启动执行`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '按锁定版本启动失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePauseRun = async () => {
    if (!project || !currentRun) return;
    setBusy(true);
    try {
      const { run } = await studioApi.pauseRun(project.id, currentRun.id);
      setProject(prev => (prev ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev));
      showToast('已暂停运行（将在安全检查点停止派发）');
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
      else if (rv.status === 'checks_passed_cold_start_skipped') showToast('ZIP 套件复验已通过（冷启动已跳过，属有条件交付）');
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

  const steps = useMemo(() => computeCompactSteps(currentRun, automatic), [currentRun, automatic]);
  const ad = automatic ?? currentRun?.automaticDelivery ?? null;
  const downloadReady = Boolean(ad?.downloadReady || (ad?.status === 'completed' && ad?.delivery?.sha256));
  const downloadUrl = downloadReady && project && currentRun
    ? `/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(currentRun.id)}/automatic-delivery/download`
    : null;
  const canStartAutomatic = Boolean(
    project
    && !isRunActive
    && (health?.agenticDelivery?.ready === true || (health?.automaticDelivery?.ready === true && health?.automaticDelivery?.available === true)),
  );

  const navItems: { id: StudioViewId; label: string; icon: typeof FileText; badge?: number }[] = [
    { id: 'requirements', label: '需求与规格', icon: FileText },
    { id: 'tasks', label: '任务编排图', icon: GitBranch, badge: currentRun?.tasks?.length || undefined },
    { id: 'execution', label: '执行与验收', icon: ShieldCheck },
    { id: 'trace', label: '观测与复盘', icon: Activity },
  ];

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
            <span className="st-brand-dot"><Workflow size={15} /></span>
            <strong>Taskflow</strong>
          </a>
          <button type="button" className="st-icon-btn st-mobile-only" onClick={() => setMobileNavOpen(false)} aria-label="关闭菜单">
            <X size={16} />
          </button>
        </div>

        <div className="st-sidebar-section">
          <div className="st-sec-head">
            <span>项目</span>
            <button type="button" id="new-project" className="st-tiny-btn" onClick={() => setNewProjectOpen(true)}>
              <Plus size={13} /> 新建
            </button>
          </div>
          <div className="st-project-list">
            {projects.map(p => (
              <div key={p.id} className={`st-project-item${p.id === project?.id ? ' is-active' : ''}`}>
                <button
                  type="button"
                  className="st-project-btn"
                  onClick={() => { void loadProject(p.id); setMobileNavOpen(false); }}
                >
                  <span className="st-project-name">{p.name}</span>
                </button>
                <button
                  type="button"
                  className="st-project-del"
                  title={`删除 ${p.name}`}
                  aria-label={`删除 ${p.name}`}
                  onClick={() => void handleDeleteProject(p)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            {projects.length === 0 && <div className="st-sidebar-empty">暂无项目，点击右上角新建</div>}
          </div>
        </div>

        {project && (
          <nav className="st-sidebar-section" aria-label="工作区视图">
            <div className="st-sec-head"><span>工作区</span></div>
            <div className="st-nav-list">
              {navItems.map(({ id, label, icon: Icon, badge }) => (
                <button
                  key={id}
                  type="button"
                  data-workspace-view={id === 'requirements' ? 'source' : id}
                  className={`st-nav-item${view === id ? ' is-active' : ''}`}
                  onClick={() => { setView(id); setMobileNavOpen(false); }}
                >
                  <Icon size={15} />
                  <span>{label}</span>
                  {badge ? <em className="st-nav-badge">{badge}</em> : null}
                </button>
              ))}
            </div>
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
                <option key={r.id} value={r.id}>
                  #{sortedRuns.length - i} · {formatTime(r.createdAt, true)} · {runStatusText(r, r.id === currentRun?.id ? automatic : null)}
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
        {/* Compact 52px Single Top Header */}
        <header className="st-topbar">
          <div className="st-topbar-left">
            <button type="button" className="st-icon-btn st-mobile-only" onClick={() => setMobileNavOpen(true)} aria-label="打开导航">
              <Menu size={17} />
            </button>
            <h1 className="st-topbar-title">{project ? project.name : 'Taskflow 工作台'}</h1>
          </div>

          {project && (
            <ol className="st-stepper" aria-label="流程进度">
              {steps.map((step, idx) => (
                <li key={step.id} className="st-step-wrap">
                  <button
                    type="button"
                    data-delivery-step={step.id}
                    className={`st-step-pill st-step-${step.state}`}
                    onClick={() => setView(step.targetView)}
                  >
                    <span className="st-step-ind">
                      {step.state === 'done' && <Check size={9} strokeWidth={3} />}
                      {step.state === 'working' && <Loader2 size={9} className="st-spin" />}
                    </span>
                    {step.label}
                  </button>
                  {idx < steps.length - 1 && <ChevronRight size={12} className="st-step-arrow" aria-hidden="true" />}
                </li>
              ))}
            </ol>
          )}

          <div className="st-topbar-right">
            <span className={`st-live-pill ${isRunActive ? 'is-live' : 'is-ready'}`}>
              <i />
              {isRunActive ? '执行中' : (health?.agenticDelivery?.ready ? '引擎就绪' : '本地服务')}
            </span>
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
            <button
              type="button"
              id="start-automatic"
              className="st-btn st-btn-primary st-btn-sm"
              disabled={!canStartAutomatic || busy}
              onClick={() => setDeliveryModalOpen(true)}
            >
              <Play size={13} /> 自动开发并交付
            </button>
          </div>
        </header>

        {/* Mobile Quick View Bar */}
        {project && (
          <nav className="st-mobile-tabs" aria-label="视图切换">
            {navItems.map(({ id, label }) => (
              <button
                key={id}
                type="button"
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
              <Workflow size={32} strokeWidth={1.5} />
              <h3>欢迎使用 Taskflow</h3>
              <p>创建一个新项目并粘贴或导入需求文档，单次确认即可自动完成设计规格、任务编排图、编码与独立验收。</p>
              <button type="button" className="st-btn st-btn-primary" onClick={() => setNewProjectOpen(true)}>
                <Plus size={15} /> 新建第一个项目
              </button>
            </div>
          ) : view === 'requirements' ? (
            <RequirementsSpecView
              project={project}
              run={currentRun}
              busy={busy || isRunActive}
              onSaveSource={handleSaveSource}
              onStartDelivery={() => setDeliveryModalOpen(true)}
            />
          ) : view === 'tasks' ? (
            <TaskDagView
              projectId={project.id}
              run={currentRun}
              automatic={automatic}
              focusTaskId={focusTaskId}
              onFocusConsumed={() => setFocusTaskId(null)}
              onStartDelivery={() => setDeliveryModalOpen(true)}
              onLaunchVersion={handleLaunchWorkflowVersion}
              onToast={showToast}
            />
          ) : view === 'execution' ? (
            <ExecutionView
              project={project}
              run={currentRun}
              automatic={automatic}
              busy={busy}
              sseConnected={sseConnected}
              sseEvents={sseEvents}
              onStartDelivery={() => setDeliveryModalOpen(true)}
              onStopDelivery={() => void handleStopDelivery()}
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
        onClose={() => setDeliveryModalOpen(false)}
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
