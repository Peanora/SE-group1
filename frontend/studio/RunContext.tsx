import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { studioApi } from './api';
import type {
  AutomaticDeliveryStatus,
  HealthInfo,
  NodeTrace,
  ProjectDetail,
  ProjectSummary,
  RunRecord,
  SseEventFrame,
} from './types';

const TERMINAL_OR_GATE_STATUSES = new Set([
  'completed',
  'succeeded',
  'failed',
  'stopped',
  'interrupted',
  'paused',
  'interrupted_recoverable',
  'awaiting_prd_approval',
  'awaiting_human',
]);

export function mergeDelivery(run: RunRecord | null, flags?: AutomaticDeliveryStatus | null) {
  const state = run?.automaticDelivery;
  if (!state || !flags) return state ?? flags ?? null;
  if (state.status !== flags.status) return state;
  return { ...state, ...flags };
}

function patchNodeTrace(traces: Record<string, NodeTrace> | null | undefined, frame: SseEventFrame): Record<string, NodeTrace> | null {
  if (!frame.nodeId) return traces ?? null;
  const current = traces?.[frame.nodeId];
  const base: NodeTrace = current ?? {
    nodeId: frame.nodeId,
    title: frame.title || frame.nodeId,
    agentRole: '',
    mode: '',
    attempt: 1,
    status: 'running',
    startedAt: frame.timestamp,
  };
  if (frame.eventType === 'node.status') {
    const nextStatus = typeof frame.status === 'string' ? frame.status : base.status;
    const rawSummary = typeof frame.summary === 'string' && frame.summary
      ? frame.summary
      : typeof frame.message === 'string' && frame.message
        ? frame.message
        : base.summary;
    const nextTitle = typeof frame.title === 'string' && frame.title ? frame.title : base.title;
    const startedAt = nextStatus === 'running' ? (base.startedAt || frame.timestamp) : base.startedAt;
    const finishedAt = ['passed', 'failed', 'stopped', 'skipped'].includes(nextStatus)
      ? (frame.timestamp || base.finishedAt)
      : base.finishedAt;
    return {
      ...(traces || {}),
      [frame.nodeId]: {
        ...base,
        title: nextTitle,
        status: nextStatus,
        summary: rawSummary,
        ...(startedAt ? { startedAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
      },
    };
  }
  if (frame.eventType === 'node.log' && typeof frame.message === 'string') {
    const logs = [...(base.logs || []), {
      time: frame.timestamp,
      level: frame.level || 'info',
      category: frame.kind || 'sse',
      message: frame.message,
      ...(frame.detail ? { detail: frame.detail } : {}),
    }].slice(-120);
    return { ...(traces || {}), [frame.nodeId]: { ...base, logs } };
  }
  return traces ?? null;
}

function patchRunStages(stages: RunRecord['stages'], frame: SseEventFrame): RunRecord['stages'] {
  if (!stages?.length || !frame.nodeId || frame.eventType !== 'node.status' || typeof frame.status !== 'string') {
    return stages;
  }
  let changed = false;
  const next = stages.map(stage => {
    if (stage.id !== frame.nodeId || stage.status === frame.status) return stage;
    changed = true;
    return { ...stage, status: frame.status! };
  });
  return changed ? next : stages;
}

// Gate events omit the new challenge and revision. The forced refresh in
// useRunLiveStream applies the decision and its approval data together.
function requiresGateSnapshot(frame: SseEventFrame) {
  return frame.eventType === 'run.status'
    && (frame.status === 'awaiting_prd_approval' || frame.status === 'awaiting_human');
}

export function applySseFrameToRun(run: RunRecord, frame: SseEventFrame): RunRecord {
  if (requiresGateSnapshot(frame)) return run;
  const nextTraces = patchNodeTrace(run.nodeTraces, frame);
  const nextStages = patchRunStages(run.stages, frame);
  const nextAuto = run.automaticDelivery ? applySseFrameToAutomatic(run.automaticDelivery, frame) : run.automaticDelivery;
  if (frame.eventType === 'run.status') {
    const nextStatus = typeof frame.status === 'string' ? frame.status : run.status;
    const nextPauseRequested = typeof frame.pauseRequested === 'boolean'
      ? frame.pauseRequested
      : nextStatus === 'paused' || nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'stopped'
        ? false
        : run.pauseRequested;
    return {
      ...run,
      status: nextStatus === 'completed'
        ? 'completed'
        : nextStatus === 'failed' || nextStatus === 'stopped'
          ? 'failed'
          : nextStatus === 'running' || nextStatus === 'paused' || nextStatus === 'awaiting_human' || nextStatus === 'awaiting_prd_approval'
            ? nextStatus
            : run.status,
      pauseRequested: nextPauseRequested,
      currentNodeId: frame.nodeId || run.currentNodeId,
      stages: nextStages,
      nodeTraces: nextTraces,
      automaticDelivery: nextAuto,
    };
  }
  if (nextTraces !== run.nodeTraces || nextStages !== run.stages || nextAuto !== run.automaticDelivery) {
    return {
      ...run,
      currentNodeId: (frame.eventType === 'node.status' && frame.status === 'running' && frame.nodeId)
        ? frame.nodeId
        : (frame.nodeId || run.currentNodeId),
      stages: nextStages,
      nodeTraces: nextTraces,
      automaticDelivery: nextAuto,
    };
  }
  return run;
}

export function applySseFrameToAutomatic(ad: AutomaticDeliveryStatus | null, frame: SseEventFrame): AutomaticDeliveryStatus | null {
  if (!ad) return null;
  if (requiresGateSnapshot(frame)) return ad;
  const nextTraces = patchNodeTrace(ad.nodeTraces, frame);
  if (frame.eventType === 'run.status') {
    const nextMsg = typeof frame.message === 'string' ? frame.message : ad.message;
    return {
      ...ad,
      status: typeof frame.status === 'string' ? frame.status : ad.status,
      message: nextMsg,
      ...(frame.nodeId ? { phase: frame.nodeId } : {}),
      ...(nextMsg ? { progress: { ...(ad.progress ?? {}), ...(frame.nodeId ? { phase: frame.nodeId } : {}), message: nextMsg } } : {}),
      nodeTraces: nextTraces,
    };
  }
  if (frame.eventType === 'node.status' && frame.nodeId) {
    const nextPhase = frame.status === 'running' ? frame.nodeId : ad.phase;
    const statusMsg = typeof frame.summary === 'string' && frame.summary
      ? frame.summary
      : typeof frame.message === 'string' && frame.message
        ? frame.message
        : undefined;
    return {
      ...ad,
      ...(nextPhase ? { phase: nextPhase } : {}),
      ...(statusMsg ? { progress: { ...(ad.progress ?? {}), ...(nextPhase ? { phase: nextPhase } : {}), message: statusMsg } } : {}),
      nodeTraces: nextTraces,
    };
  }
  if (frame.eventType === 'node.log' && typeof frame.message === 'string' && frame.message !== '节点白盒轨迹已更新') {
    return {
      ...ad,
      progress: { ...(ad.progress ?? {}), ...(frame.nodeId ? { phase: frame.nodeId } : {}), message: frame.message },
      nodeTraces: nextTraces,
    };
  }
  return nextTraces !== ad.nodeTraces ? { ...ad, nodeTraces: nextTraces } : ad;
}

export function needsFullRefreshOnFrame(frame: SseEventFrame): boolean {
  if (frame.eventType === 'node.log' && (frame as { kind?: string }).kind === 'stage_event') return true;
  if (frame.eventType === 'checkpoint.created' || frame.eventType === 'node.artifact') return true;
  if (frame.eventType === 'run.status') {
    return typeof frame.status === 'string' && TERMINAL_OR_GATE_STATUSES.has(frame.status);
  }
  if (frame.eventType === 'node.status') {
    return frame.status === 'passed' || frame.status === 'failed';
  }
  return false;
}

export interface RunContextValue {
  health: HealthInfo | null;
  projects: ProjectSummary[];
  project: ProjectDetail | null;
  sortedRuns: RunRecord[];
  currentRun: RunRecord | null;
  automatic: AutomaticDeliveryStatus | null;
  activeRunStatus: string;
  isRunActive: boolean;
  awaiting: boolean;
  sseConnected: boolean;
  sseEvents: SseEventFrame[];
  prdDraft: string;
  setPrdDraft: (value: string) => void;
  setProjects: (list: ProjectSummary[]) => void;
  setProject: React.Dispatch<React.SetStateAction<ProjectDetail | null>>;
  setAutomatic: React.Dispatch<React.SetStateAction<AutomaticDeliveryStatus | null>>;
  bootstrap: () => Promise<void>;
  loadProject: (projectId: string, preferredRunId?: string) => Promise<RunRecord | null>;
  selectRun: (runId: string) => Promise<RunRecord | null>;
  refreshCurrentRun: () => Promise<void>;
}

const RunContext = createContext<RunContextValue | null>(null);

function useRunSync(params: {
  projectId: string;
  runId: string;
  hasAuto: boolean;
  activeRunStatus: string;
  selectionRef: React.MutableRefObject<number>;
  setProject: React.Dispatch<React.SetStateAction<ProjectDetail | null>>;
  setAutomatic: React.Dispatch<React.SetStateAction<AutomaticDeliveryStatus | null>>;
}) {
  const { projectId, runId, hasAuto, activeRunStatus, selectionRef, setProject, setAutomatic } = params;
  const inFlightRef = useRef(false);
  const pendingForceRef = useRef(false);
  const lastUpdateRef = useRef<string | undefined>(undefined);
  const lastAutoSigRef = useRef<string>('');
  const activeStatusRef = useRef(activeRunStatus);
  activeStatusRef.current = activeRunStatus;

  const syncRun = useCallback(async (force = false) => {
    if (!projectId || !runId || document.hidden) return;
    if (inFlightRef.current) {
      if (force) pendingForceRef.current = true;
      return;
    }
    const snapshot = selectionRef.current;
    inFlightRef.current = true;
    try {
      let auto = hasAuto ? await studioApi.getAutomaticStatus(projectId, runId).catch(() => null) : null;
      if (snapshot !== selectionRef.current) return;
      const autoSig = auto
        ? [
            auto.updatedAt ?? '',
            auto.status ?? '',
            auto.phase ?? '',
            auto.progress?.message ?? '',
            Object.entries(auto.taskStatuses ?? {}).map(([k, v]) => `${k}:${v.status}`).join(','),
            Object.entries(auto.nodeTraces ?? {}).map(([k, v]) => `${k}:${v.status}`).join(','),
            auto.usage?.calls ?? 0,
          ].join('|')
        : '';
      if (auto && autoSig !== lastAutoSigRef.current) {
        setAutomatic(prev => (prev && prev.status === auto!.status ? { ...prev, ...auto! } : auto!));
      }
      if (
        !force
        && auto?.updatedAt
        && auto.updatedAt === lastUpdateRef.current
        && auto.status === activeStatusRef.current
        && autoSig === lastAutoSigRef.current
      ) {
        return;
      }
      const { run } = await studioApi.getRun(projectId, runId);
      if (run.automaticDelivery && run.automaticDelivery.status !== auto?.status) {
        auto = await studioApi.getAutomaticStatus(projectId, runId).catch(() => null);
      }
      if (snapshot !== selectionRef.current) return;
      lastUpdateRef.current = run.updatedAt;
      if (autoSig) lastAutoSigRef.current = autoSig;
      setProject(prev => prev?.id === projectId ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev);
      setAutomatic(mergeDelivery(run, auto));
    } catch {
      // Fallback tick retries transient network errors.
    } finally {
      inFlightRef.current = false;
      if (pendingForceRef.current) {
        pendingForceRef.current = false;
        void syncRun(true);
      }
    }
  }, [projectId, runId, hasAuto, selectionRef, setProject, setAutomatic]);

  return { syncRun, lastUpdateRef };
}

function useRunLiveStream(params: {
  project: ProjectDetail | null;
  currentRun: RunRecord | null;
  isRunActive: boolean;
  awaiting: boolean;
  activeRunStatus: string;
  selectedRunId: string;
  loadedSelection: number;
  approvalRound?: number;
  selectionRef: React.MutableRefObject<number>;
  setProject: React.Dispatch<React.SetStateAction<ProjectDetail | null>>;
  setAutomatic: React.Dispatch<React.SetStateAction<AutomaticDeliveryStatus | null>>;
}) {
  const {
    project, currentRun, isRunActive, awaiting, activeRunStatus,
    selectedRunId, loadedSelection, approvalRound, selectionRef, setProject, setAutomatic,
  } = params;
  const [sseConnected, setSseConnected] = useState(false);
  const [sseEvents, setSseEvents] = useState<SseEventFrame[]>([]);
  const sseConnectedRef = useRef(false);
  const lastFrameAtRef = useRef(0);
  const lastSeqRef = useRef(0);
  const prevActiveKeyRef = useRef('');

  const projectId = project?.id ?? '';
  const runId = currentRun?.id ?? '';
  const hasAuto = Boolean(currentRun?.automaticDelivery);
  const { syncRun, lastUpdateRef } = useRunSync({
    projectId, runId, hasAuto, activeRunStatus, selectionRef, setProject, setAutomatic,
  });

  useEffect(() => {
    const key = `${projectId}:${runId}`;
    if (isRunActive) {
      prevActiveKeyRef.current = key;
    } else if (prevActiveKeyRef.current === key && key !== ':') {
      prevActiveKeyRef.current = '';
      void syncRun(true);
    }
  }, [isRunActive, projectId, runId, syncRun]);

  useEffect(() => {
    lastSeqRef.current = 0;
  }, [projectId, runId]);

  useEffect(() => {
    if (!projectId || !runId) {
      sseConnectedRef.current = false;
      setSseConnected(false);
      setSseEvents([]);
      return;
    }
    let cancelled = false;
    let sawError = false;
    let refreshTimer: number | undefined;
    lastUpdateRef.current = currentRun?.updatedAt;

    const scheduleRefresh = (delayMs = 450) => {
      if (refreshTimer !== undefined) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        if (!cancelled) void syncRun(true);
      }, delayMs);
    };

    let es: EventSource | null = null;
    if (isRunActive && typeof window !== 'undefined' && typeof window.EventSource === 'function') {
      const sinceParam = lastSeqRef.current > 0 ? String(lastSeqRef.current) : 'latest';
      es = new EventSource(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events?sinceSeq=${encodeURIComponent(sinceParam)}`);
      lastFrameAtRef.current = Date.now();
      const onFrame = (ev: MessageEvent) => {
        if (cancelled) return;
        lastFrameAtRef.current = Date.now();
        try {
          const frame = JSON.parse(ev.data) as SseEventFrame;
          if (frame.eventType === 'heartbeat') return;
          if (typeof frame.seq === 'number' && frame.seq > 0) {
            if (frame.seq <= lastSeqRef.current) return;
            lastSeqRef.current = frame.seq;
          }
          const frameMs = frame.timestamp ? Date.parse(frame.timestamp) : NaN;
          const latestSnapshotMs = lastUpdateRef.current ? Date.parse(lastUpdateRef.current) : NaN;
          if (
            (frame.eventType === 'run.status' || frame.eventType === 'node.status')
            && Number.isFinite(frameMs)
            && Number.isFinite(latestSnapshotMs)
            && frameMs < latestSnapshotMs - 2000
          ) {
            return;
          }
          setSseEvents(prev => [...prev.slice(-39), frame]);
          setProject(prev => prev?.id === projectId
            ? { ...prev, runs: prev.runs.map(r => (r.id === runId ? applySseFrameToRun(r, frame) : r)) }
            : prev);
          setAutomatic(prev => applySseFrameToAutomatic(prev, frame));
          if (needsFullRefreshOnFrame(frame)) {
            if (frame.eventType === 'run.status') void syncRun(true);
            else scheduleRefresh(500);
          }
        } catch { /* ignore malformed frame */ }
      };
      es.onopen = () => {
        if (cancelled) return;
        sseConnectedRef.current = true;
        setSseConnected(true);
        lastFrameAtRef.current = Date.now();
        if (sawError || sinceParam === 'latest') { sawError = false; void syncRun(true); }
      };
      es.onerror = () => {
        if (cancelled) return;
        sawError = true;
        sseConnectedRef.current = false;
        setSseConnected(false);
      };
      for (const name of ['run.status', 'node.status', 'node.log', 'node.artifact', 'checkpoint.created']) {
        es.addEventListener(name, onFrame as EventListener);
      }
    } else {
      sseConnectedRef.current = false;
      setSseConnected(false);
    }

    const watch = isRunActive || awaiting;
    const onVisible = () => { if (!document.hidden) void syncRun(true); };
    if (watch) document.addEventListener('visibilitychange', onVisible);
    // Keep sub-tasks, layer commits, progress messages, and usage in sync even while SSE streams logs.
    const fallbackTimer = watch ? window.setInterval(() => {
      if (isRunActive || !sseConnectedRef.current || Date.now() - lastFrameAtRef.current > 10_000 || awaiting) {
        void syncRun();
      }
    }, awaiting ? 6000 : 2500) : null;

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (es) es.close();
      if (fallbackTimer) window.clearInterval(fallbackTimer);
      window.clearTimeout(refreshTimer);
      sseConnectedRef.current = false;
      setSseConnected(false);
    };
  }, [isRunActive, awaiting, projectId, runId, selectedRunId, loadedSelection, approvalRound, syncRun, lastUpdateRef, setProject, setAutomatic]);

  useEffect(() => {
    lastSeqRef.current = 0;
    setSseEvents([]);
  }, [projectId, runId]);
  const clearSseEvents = useCallback(() => setSseEvents([]), []);
  return { sseConnected, sseEvents, clearSseEvents };
}

export function RunProvider({
  children,
  excludedOnStartup,
  onBootstrapError,
  onRunAutoLoaded,
}: {
  children: ReactNode;
  excludedOnStartup?: string[];
  onBootstrapError: (msg: string) => void;
  onRunAutoLoaded?: (run: RunRecord | null) => void;
}) {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [automatic, setAutomatic] = useState<AutomaticDeliveryStatus | null>(null);
  const [prdDraftMap, setPrdDraftMap] = useState<Record<string, string>>({});
  const selectionRef = useRef(0);
  const [loadedSelection, setLoadedSelection] = useState(0);

  const sortedRuns = useMemo(() => (
    [...(project?.runs ?? [])].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  ), [project]);

  const currentRun = useMemo<RunRecord | null>(() => (
    sortedRuns.find(r => r.id === selectedRunId) ?? sortedRuns[0] ?? null
  ), [sortedRuns, selectedRunId]);

  const activeRunStatus = automatic?.status ?? currentRun?.automaticDelivery?.status ?? currentRun?.status ?? '';
  const isRunActive = Boolean(project && currentRun && ['queued', 'running', 'stopping', 'pausing', 'stop_requested'].includes(activeRunStatus));
  const awaiting = ['awaiting_prd_approval', 'awaiting_human'].includes(activeRunStatus);

  const { sseConnected, sseEvents, clearSseEvents } = useRunLiveStream({
    project, currentRun, isRunActive, awaiting, activeRunStatus,
    selectedRunId, loadedSelection, approvalRound: automatic?.prdApproval?.round,
    selectionRef, setProject, setAutomatic,
  });

  const prdDraftKey = `${currentRun?.id ?? ''}:${automatic?.prdApproval?.round ?? currentRun?.prdApproval?.round ?? 1}`;
  const prdDraft = prdDraftMap[prdDraftKey] ?? '';
  const setPrdDraft = useCallback((value: string) => {
    setPrdDraftMap(prev => ({ ...prev, [prdDraftKey]: value }));
  }, [prdDraftKey]);

  const loadProject = useCallback(async (projectId: string, preferredRunId?: string) => {
    const request = ++selectionRef.current;
    const { project: full } = await studioApi.getProject(projectId);
    if (selectionRef.current !== request) return null;
    const runs = [...(full.runs ?? [])].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const initialTarget = runs.find(r => r.id === preferredRunId) ?? runs[0] ?? null;
    let targetRun = initialTarget;
    if (initialTarget?.summaryOnly) {
      const hydrated = await studioApi.getRun(full.id, initialTarget.id).catch(() => null);
      if (selectionRef.current !== request) return null;
      if (hydrated?.run) targetRun = hydrated.run;
    }
    const status = targetRun?.automaticDelivery
      ? await studioApi.getAutomaticStatus(full.id, targetRun.id).catch(() => targetRun.automaticDelivery)
      : null;
    if (selectionRef.current !== request) return null;
    const mergedProject = targetRun && targetRun !== initialTarget
      ? { ...full, runs: (full.runs ?? []).map(r => (r.id === targetRun.id ? targetRun : r)) }
      : full;
    setLoadedSelection(request);
    setProject(mergedProject);
    setSelectedRunId(targetRun?.id ?? '');
    setAutomatic(mergeDelivery(targetRun, status));
    clearSseEvents();
    if (!preferredRunId) onRunAutoLoaded?.(targetRun);
    const url = new URL(window.location.href);
    url.searchParams.set('project', full.id);
    window.history.replaceState(null, '', url);
    return targetRun;
  }, [onRunAutoLoaded, clearSseEvents]);

  const bootstrap = useCallback(async () => {
    try {
      const [h, { projects: list }] = await Promise.all([studioApi.health(), studioApi.listProjects()]);
      setHealth(h);
      setProjects(list);
      const paramProj = new URLSearchParams(window.location.search).get('project');
      const visible = list.filter(p => !excludedOnStartup?.includes(p.id));
      const target = visible.find(p => p.id === paramProj) ?? visible[0];
      if (target) await loadProject(target.id);
      else { setProject(null); setSelectedRunId(''); setAutomatic(null); }
    } catch (err) {
      onBootstrapError(err instanceof Error ? err.message : '无法连接本地服务');
    }
  }, [loadProject, onBootstrapError, excludedOnStartup]);

  const selectRun = useCallback(async (runId: string) => {
    if (!project) return null;
    const request = ++selectionRef.current;
    const { run } = await studioApi.getRun(project.id, runId);
    const auto = run.automaticDelivery ? await studioApi.getAutomaticStatus(project.id, runId).catch(() => run.automaticDelivery) : null;
    if (request !== selectionRef.current) return null;
    setProject(prev => prev?.id === project.id ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev);
    setLoadedSelection(request);
    setSelectedRunId(runId);
    setAutomatic(mergeDelivery(run, auto));
    clearSseEvents();
    return run;
  }, [project, clearSseEvents]);

  const refreshCurrentRun = useCallback(async () => {
    if (!project || !currentRun) return;
    const snapshot = selectionRef.current;
    const { run } = await studioApi.getRun(project.id, currentRun.id);
    const auto = run.automaticDelivery ? await studioApi.getAutomaticStatus(project.id, currentRun.id).catch(() => null) : null;
    if (snapshot !== selectionRef.current) return;
    setProject(prev => prev?.id === project.id ? { ...prev, runs: prev.runs.map(r => (r.id === run.id ? run : r)) } : prev);
    setAutomatic(mergeDelivery(run, auto));
  }, [project, currentRun]);

  useEffect(() => { void bootstrap(); }, [bootstrap]);

  return (
    <RunContext.Provider value={{
      health, projects, project, sortedRuns, currentRun, automatic, activeRunStatus, isRunActive, awaiting,
      sseConnected, sseEvents, prdDraft, setPrdDraft, setProjects, setProject, setAutomatic,
      bootstrap, loadProject, selectRun, refreshCurrentRun,
    }}>
      {children}
    </RunContext.Provider>
  );
}

export function useRunContext() {
  const ctx = useContext(RunContext);
  if (!ctx) throw new Error('useRunContext must be used inside RunProvider');
  return ctx;
}
