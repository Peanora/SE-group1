import { useEffect, useMemo, useState } from 'react';
import { desktop, reason, type ModelCatalog, type ModelSelection, type Preferences } from '../bridge';
import { agentCall, uploadDescriptor, type AgentTurn, type Upload } from './session';

type Target = {
  role: string;
  executor: string;
  targetId: string;
  model: string;
  api: boolean;
  reasoningEffort?: string;
};
export type Environment = {
  node?: string;
  python?: string;
  packages?: string[];
  reason?: string;
  commands: string[];
};
export type Brief = {
  runtime?: Environment;
  stamp: string;
  targets: Target[];
  allowance: number;
  remaining: boolean;
  servers: string[];
  readOnly: boolean;
  workers: boolean;
  compute: boolean;
  execute: boolean;
  contribute: boolean;
};
type Params = {
  pid?: string;
  runId?: string;
  folder?: string;
  active: boolean;
  last?: AgentTurn;
  catalog: ModelCatalog | null;
  selection?: ModelSelection;
  uploads: Upload[];
  initialLimit?: number;
  setError: (s: string) => void;
};
export const limits = [1, 3, 6, 10, 20];
type Delivery = {
  inspectRuntime?: boolean;
  id?: string;
  selection?: ModelSelection;
  folder?: string;
  runId?: string;
  limit: number;
  readOnly: boolean;
  workers: boolean;
  compute: boolean;
  execute: boolean;
  contribute: boolean;
  attachments: ReturnType<typeof uploadDescriptor>[];
};
type State = { request: Delivery; pid?: string; catalog: ModelCatalog | null; brief?: Brief; issue?: string };
async function preview(pid: string, request: Delivery) {
  try {
    return await agentCall<Brief>(pid, 'brief', request);
  } catch (error) {
    // A missing optional role need not block a configured lead. Never substitute a different provider.
    if (request.id || !request.workers || request.selection?.overrides) throw error;
    return await agentCall<Brief>(pid, 'brief', { ...request, workers: false, contribute: false });
  }
}
async function sendApproved(pid: string, raw: Record<string, unknown>, files: Upload[] = []) {
  const grant = await agentCall<{ id: string }>(pid, 'estimate', raw);
  return agentCall<AgentTurn>(pid, 'start', {
    ...raw,
    upload: files.map((f) => f.data),
    confirmed: true,
    grant: grant.id,
  });
}
export function useQuickChat({
  pid,
  runId,
  folder,
  active,
  last,
  catalog,
  selection,
  uploads,
  initialLimit,
  setError,
}: Params) {
  const [cap, setCap] = useState(initialLimit && limits.includes(initialLimit) ? initialLimit : 6);
  const [readOnly, toggleReadOnly] = useState(false);
  const [execute, toggleExecute] = useState(true);
  const [workers, toggleWorkers] = useState(true);
  const [ignored, dismiss] = useState('');
  const [state, save] = useState<State>();
  const [refresh, bump] = useState(0);
  const pending = last?.status === 'question' && last.id !== ignored ? last : undefined;
  const request = useMemo<Delivery>(
    () => ({
      folder,
      runId,
      id: pending?.id,
      selection,
      limit: cap,
      attachments: uploads.map(uploadDescriptor),
      readOnly: pending?.readOnly ?? readOnly,
      workers: pending?.workers ?? workers,
      contribute: pending?.contribute ?? (workers && !readOnly),
      compute: pending?.compute ?? true,
      execute: pending ? !!pending.execute : execute,
    }),
    [folder, runId, selection, cap, pending, uploads, readOnly, workers, execute],
  );
  useEffect(() => {
    if (!active || !catalog) return;
    let cancelled = false;
    void preview(pid ?? '_new', request)
      .then((brief) => {
        if (!cancelled) save({ request, pid, catalog, brief });
      })
      .catch((e) => {
        if (!cancelled) save({ request, pid, catalog, issue: reason(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [request, pid, active, catalog, refresh]);
  const current =
    active && state?.request === request && state.pid === pid && state.catalog === catalog ? state : undefined;
  const brief = current?.brief;
  const retry = () => {
    save(undefined);
    bump((v) => v + 1);
  };
  function changeLimit(n: number) {
    setCap(n);
    void desktop<Preferences>('setPrefs', { chatLimit: n }).catch((e) => setError(reason(e)));
  }
  async function submit(owner: string, text: string) {
    if (!brief) throw Error(current?.issue || '正在核对本轮模型和目录。');
    const raw = { ...request, workers: brief.workers, contribute: brief.contribute, text, stamp: brief.stamp };
    try {
      return await sendApproved(owner, raw, uploads);
    } catch (err) {
      retry();
      throw err;
    }
  }
  async function resume(turn: AgentTurn) {
    const raw = { id: turn.id, text: turn.goal, folder, selection, limit: cap };
    try {
      const info = await agentCall<Brief>(turn.owner, 'brief', raw);
      if (
        !brief ||
        JSON.stringify(info.targets) !== JSON.stringify(brief.targets) ||
        info.allowance !== cap ||
        info.servers.length ||
        info.readOnly !== brief.readOnly ||
        info.workers !== brief.workers ||
        info.compute !== brief.compute ||
        info.execute !== brief.execute ||
        info.contribute !== brief.contribute
      )
        throw Error('本次用量或服务与原任务不一致，请先核对本轮设置。');
      return await sendApproved(turn.owner, { ...raw, stamp: info.stamp });
    } catch (err) {
      retry();
      throw err;
    }
  }
  return {
    brief,
    issue: current?.issue,
    cap,
    changeLimit,
    readOnly,
    toggleReadOnly,
    workers,
    toggleWorkers,
    execute,
    toggleExecute,
    inspect: async () => (await preview(pid ?? '_new', { ...request, inspectRuntime: true })).runtime,
    retry,
    submit,
    resume,
    pending,
    skip: () => dismiss(last?.id ?? ''),
    restore: () => dismiss(''),
    detached: !!last && last.status === 'question' && last.id === ignored,
  };
}
export type QuickChat = ReturnType<typeof useQuickChat>;
