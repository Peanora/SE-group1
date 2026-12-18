import { useCallback, useEffect, useRef, useState } from 'react';
import { desktop, reason } from '../bridge';

export type FileItem = {
  id: string;
  path: string;
  size: number;
  hash: string;
  version: number;
  origin?: string;
  check: { summary: string };
};
export type Upload = { path: string; size: number; hash: string; data: string; acceptance?: boolean };
export const uploadDescriptor = ({ path, size, hash, acceptance }: Upload) => ({
  path,
  size,
  hash,
  ...(acceptance ? { acceptance: true } : {}),
});
export type Step = {
  id: string;
  agent: string;
  title: string;
  detail: string;
  status: string;
  time: string;
  tool?: string;
};
export type ProgramRun = {
  id: string;
  agent: string;
  path: string;
  command: string;
  phase: 'tool' | 'gate';
  temporary?: boolean;
  codeHash: string;
  caseId?: string;
  stdin?: string;
  expect?: string;
  args?: string;
  supersededBy?: string;
  status: string;
  started: string;
  isolation?: string;
  exitCode?: number | null;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
  inputHash: string;
  outputHash?: string;
  inputs: { path: string; hash: string }[];
  produced?: { path: string; hash: string }[];
};
export type Route = {
  id: string;
  goal: string;
  kind: 'local' | 'worker' | 'development';
  wave?: number;
  reason?: string;
  started?: string;
  created: string;
  after: string[];
  status: string;
  needs: string[];
  attempt: number;
  workerId?: number;
  role?: string;
  executor?: string;
  model?: string;
  files?: string[];
  detail?: string;
  evidence?: string;
  retry?: boolean;
};
type DevelopmentCheck = {
  id: string;
  passed?: number;
  failed?: number;
  skipped?: number | boolean;
  notRun?: number;
  cases?: string[];
};

export type DevelopmentWork = {
  total: number;
  passed: number;
  parallelBatches: number;
  tasks: {
    id: string;
    title: string;
    after: string[];
    status?: string;
    batch?: string;
    commit?: string;
  }[];
};

export type AgentTurn = {
  id: string;
  owner: string;
  goal: string;
  status: string;
  limit: number;
  created: string;
  updated: string;
  answer?: string;
  partial?: string;
  choices?: string[];
  clarifications?: { question: string; reply: string; time: string; files: string[] }[];
  issue?: string;
  unsafe?: boolean;
  readOnly: boolean;
  workers: boolean;
  compute: boolean;
  execute?: boolean;
  runs?: ProgramRun[];
  routes?: Route[];
  contribute: boolean;
  required: {
    path: string;
    rows?: number;
    contains?: string;
    sum?: { column: string; value: number };
    cases?: { stdin: string; stdout: string; args: string[] }[];
    test?: string;
    reconcile?: { source: string; column: string; target: string; groupBy?: string; targetGroup?: string };
    json?: { keys: string[]; equals: unknown };
    interaction?: { click: string; appears: string };
  }[];
  steering: { time: string; text: string; delivered?: string }[];
  workersLog: {
    name: string;
    id: number;
    parent: string;
    goal: string;
    status: string;
    answer?: string;
    depth: number;
    allowance: number;
    used?: number;
    files: FileItem[];
    runs?: ProgramRun[];
    routeId?: string;
    verdict?: { accept: boolean; reason: string };
    reads?: { path: string; hash: string; step: string; tool: string }[];
    evidence?: string;
  }[];
  calls: {
    model: string;
    actualModel?: string;
    agent: string;
    status: string;
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens?: number | null;
    contextTokens?: number | null;
    modelContextWindow?: number | null;
    unknown: boolean;
    executor: string;
    thread?: string;
    effort?: string;
  }[];
  steps: Step[];
  files: FileItem[];
  calculations: { codeHash: string; inputHash: string; outputHash: string; paths: string[] }[];
  inputs: { path: string; hash: string }[];
  references: { path: string; hash: string; id: string; version: number; kind?: string }[];
  attachments: { path: string; size: number; acceptance?: boolean }[];
  directories: {
    key: string;
    prefix: string;
    deep: boolean;
    count: number;
    truncated: boolean;
    hash: string;
  }[];
  external: boolean;
  disconnected?: boolean;
  pending?: {
    id: string;
    server: string;
    destination: string;
    name: string;
    describe: boolean;
    arguments: Record<string, unknown>;
  };
  extensionsLog: { name: string; server: string; status: string; argumentHash: string; requested: string }[];
  pages: {
    path: string;
    engine: string;
    checks: { width: number; image: { id: string }; checked: string[] }[];
  }[];
  verification?: {
    key: string;
    inputs: number;
    files: number;
    proofs: { checks: string[]; path: string; source?: string; runId?: string }[];
  };
  proposal?: { request: string; template: 'standard' | 'fast'; runId?: string };
  developments?: { workflow: NonNullable<AgentTurn['workflow']>; proposal: NonNullable<AgentTurn['proposal']> }[];
  invalidated?: boolean;
  workflow?: {
    nodeId: string;
    sources: { path: string; hash: string }[];
    releaseInputs?: { nodeId: string; path: string; hash: string; archive: string }[];
    backgroundStarted?: string;
    backgroundFinished?: string;
    previousWork?: DevelopmentWork;
    strategy?: { mode: string; reason: string };
    recommended?: { id: string; tag: string; label: string; digest: string };
    ticket?: { id: string };
    report?: {
      id: string;
      mode: 'greenfield' | 'brownfield';
      version?: string;
      revision?: string;
      template: string;
      graphHash?: string;
      phase?: string;
      status: string;
      verified: boolean;
      coordination?: { sequence: number; status: string; stable?: string; candidate?: string; blockers: string[];
        current: { kind: string; stageIndex: number; taskId?: string; owner?: string }[] };
      message: string;
      warnings?: string[];
      executor?: 'managed' | 'native' | 'mixed';
      archive?: string;
      commit?: string;
      strategy?: { mode: string; reason: string };
      recentDecisions?: { round: number; action: string; reason: string }[];
      windows?: { measured: number; compacted: number; estimatedRemoved: number; invalidated: number; duplicates: number; peakEstimate: number; overlapLines?: number; reported?: number; peakReported?: number };
      inputTokens?: number | null;
      cachedInputTokens?: number | null;
      calls?: number;
      unknownUsageCalls?: number;
      coldStart?: boolean;
      work?: DevelopmentWork;
      priorBatches?: { id: string; tasks: string[]; commit: string }[];
      lastAttempt?: {
        commit: string;
        checks: DevelopmentCheck[];
        count: number;
        blockers: { category: string; title: string }[];
      };
      attempts?: { number: number; routing: string }[];
      nodes: { id: string; title: string; status: string; attempt: number }[];
      checks: DevelopmentCheck[];
    };
  };
  publication?: {
    id: string;
    status: string;
    done: number;
    total: number;
    active: string[];
    hash?: string;
    version?: number;
  };
};
export type PermissionRequest = {
  projectId: string;
  text: string;
  existing?: AgentTurn;
  uploads?: Upload[];
  cap?: number;
  readOnly?: boolean;
  workers?: boolean;
  execute?: boolean;
};
export function agentCall<T>(projectId: string, verb: string, extra: Record<string, unknown> = {}) {
  return desktop<T>('assistant', { ...extra, projectId, verb });
}
function watch(t: AgentTurn) {
  if (t.disconnected || t.invalidated) return false;
  if (t.status === 'handed' && t.workflow?.report)
    return ['queued', 'pending', 'running', 'pausing', 'stopping', 'starting', 'resuming'].includes(
      t.workflow.report.status,
    );
  return t.status === 'approval' && ['running', 'pausing', 'stopping'].includes(t.publication?.status ?? '');
}
export function useAssistant(pid: string | undefined, setError: (message: string) => void, runKey?: string) {
  const [turns, setTurns] = useState<AgentTurn[]>([]);
  const [loadedOwner, setLoadedOwner] = useState<string>();
  const [grant, setGrant] = useState<PermissionRequest>();
  const owner = useRef(pid);
  owner.current = pid;
  const live = turns.filter((t) => t.owner === pid);
  const running = live.find((t) => t.status === 'running');
  const request = grant?.projectId === pid ? grant : undefined;
  const merge = useCallback((next: AgentTurn) => {
    if (owner.current !== next.owner) return;
    setTurns((old) => {
      const rows = old.filter((t) => t.owner === next.owner);
      const found = rows.find((t) => t.id === next.id);
      if (found && found.updated > next.updated) return rows;
      return found ? rows.map((t) => (t.id === next.id ? next : t)) : [...rows, next];
    });
  }, []);
  const refresh = useCallback(async () => {
    if (!pid) return;
    const rows = await agentCall<AgentTurn[]>(pid, 'history');
    for (const [i, row] of rows.entries())
      if (
        (row.status === 'approval' && row.publication) ||
        (row.status !== 'running' &&
          !row.invalidated &&
          !row.workflow?.report?.verified &&
          (row.workflow?.ticket || row.workflow?.report))
      ) {
        try {
          rows[i] = await agentCall<AgentTurn>(pid, 'sync', { id: row.id });
        } catch (e) {
          setError(reason(e));
        }
      }
    if (owner.current === pid) {
      setTurns((old) => {
        const newer = old.filter(
          (item) => item.owner === pid && !rows.some((t) => t.id === item.id && t.updated >= item.updated),
        );
        return [...rows.filter((row) => !newer.some((n) => n.id === row.id)), ...newer].sort((a, b) =>
          a.created.localeCompare(b.created),
        );
      });
      setLoadedOwner(pid);
    }
  }, [pid, setError]);
  const syncIds = live
    .filter(watch)
    .map((row) => row.id)
    .join(',');
  useEffect(() => {
    if (!pid || !syncIds) return;
    let disposed = false;
    let timer = 0;
    const tick = async () => {
      try {
        for (const id of syncIds.split(',')) {
          const row = await agentCall<AgentTurn>(pid, 'sync', { id });
          if (disposed) return;
          merge(row);
        }
      } catch (e) {
        if (!disposed) setError(reason(e));
      }
      if (!disposed) timer = window.setTimeout(() => void tick(), 1400);
    };
    timer = window.setTimeout(() => void tick(), 600);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [pid, syncIds, merge, setError, runKey]);
  useEffect(() => {
    setTurns([]);
    setLoadedOwner(undefined);
  }, [pid]);
  useEffect(() => {
    void refresh().catch((e) => setError(reason(e)));
  }, [refresh, setError, runKey]);
  useEffect(() => {
    if (!pid || !running) return;
    let disposed = false;
    let timer = 0;
    const tick = async () => {
      try {
        const row = await agentCall<AgentTurn>(pid, 'status', { id: running.id });
        if (disposed) return;
        merge(row);
        if (row.status !== 'running') return;
      } catch (e) {
        if (disposed) return;
        setError(reason(e));
      }
      timer = window.setTimeout(() => void tick(), running.calls[0]?.executor === 'native' ? 320 : 750);
    };
    timer = window.setTimeout(() => void tick(), 320);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [running?.id, pid, setError, merge]);
  async function control(verb: string, text?: string) {
    if (!pid || !running) return;
    merge(await agentCall<AgentTurn>(pid, verb, { id: running.id, text }));
  }
  return {
    turns: live,
    ready: !pid || loadedOwner === pid,
    running,
    request,
    setGrant,
    merge,
    refresh,
    control,
  };
}
