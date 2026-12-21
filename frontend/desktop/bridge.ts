import type { LocalCli, Provider } from '../settings/api';
import type { WorkflowModelSelection } from '../studio/contracts';

export type ThemeMode = 'light' | 'dark';

export type ModelSelection = WorkflowModelSelection;

export type NativeSession = {
  id: string;
  taskId: string;
  model: string;
  startedAt: number;
  commands: number;
  failedCommands?: number;
  readOnly?: boolean;
  nodeId?: string;
  files: string[];
  canSteer: boolean;
  provider?: string;
};

export type Preferences = {
  folders: Record<string, string>;
  recentFolders?: string[];
  trashed?: string[];
  materialsDir?: string;
  selected?: string;
  pinned?: string[];
  theme?: ThemeMode;
  modelSelection?: ModelSelection;
  assistantSelection?: ModelSelection;
  chatLimit?: number;
};

export type UsageInfo = {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  contextWindow?: number | null;
};

export type Message = {
  id: string;
  role: 'assistant' | 'event' | 'user';
  text: string;
  time: string;
  runId?: string;
  model?: string;
  providerName?: string;
  reasoningEffort?: string;
  usage?: UsageInfo;
};

export type ModelCatalog = {
  specRoleBinding: string;
  roles: Record<string, string>;
  environment: { configured: boolean; model: string; baseUrl?: string; contextWindow?: number | null };
  providers: Array<Provider & { contextWindow?: number | null }>;
  localClis: LocalCli[];
};

export type ContextPreviewItem = {
  id: string;
  kind: 'system' | 'source' | 'run' | 'history';
  title: string;
  detail: string;
  tokens: number;
  chars: number;
  truncated?: boolean;
  snippet: string;
};

export type ContextSnapshot = {
  modelId: string;
  providerName: string;
  contextWindow: number | null;
  totalEstimatedTokens: number;
  sections: {
    system: { tokens: number; chars: number };
    source: { tokens: number; chars: number; originalChars: number; truncated: boolean };
    runSummary: { tokens: number; chars: number; requirements: number; tasks: number; tests: number };
    history: { tokens: number; chars: number; includedTurns: number; totalTurns: number };
  };
  lastUsage: (UsageInfo & { model: string; providerName: string; reasoningEffort: string; time: string }) | null;
  sessionTotals: {
    calls: number;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    cacheHitRate: number | null;
  };
  previewItems: ContextPreviewItem[];
};

export type CliSession = {
  id: string;
  key: string;
  owner: string;
  code: number | null;
  dir: string;
  seq: number;
  model?: string;
};

export type LiveEvent = {
  terminal?: CliSession & { chunk: string };
  cliActive?: boolean;
  projectId?: string;
  delta?: string;
  refresh?: boolean;
  closing?: boolean;
};

declare global {
  interface Window {
    taskflow: {
      call: (op: string, params: unknown) => Promise<{ error?: string; value: unknown }>;
      listen: (callback: (ev: LiveEvent) => void) => () => void;
      close: () => Promise<void>;
    };
  }
}

export async function desktop<T = void>(op: string, params: unknown = {}): Promise<T> {
  const result = await window.taskflow.call(op, params);
  if (result.error) throw Error(result.error);
  return result.value as T;
}

export function reason(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '未知';
  if (n >= 1_000_000) {
    const m = (n / 1_000_000).toFixed(1);
    return (m.endsWith('.0') ? m.slice(0, -2) : m) + 'M';
  }
  if (n >= 1_000) {
    const k = (n / 1_000).toFixed(1);
    return (k.endsWith('.0') ? k.slice(0, -2) : k) + 'k';
  }
  return String(Math.round(n));
}

export function formatWindowK(tokens: number | null | undefined): string {
  if (!tokens || !Number.isFinite(tokens)) return '';
  if (tokens >= 1_000_000) {
    const m = (tokens / 1_000_000).toFixed(1);
    return (m.endsWith('.0') ? m.slice(0, -2) : m) + 'M';
  }
  return Math.round(tokens / 1000) + 'K';
}

export function shortModelName(model: string | undefined): string {
  if (!model) return '';
  const clean = model.trim();
  if (!clean) return '';
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export const labels: Record<string, string> = {
  pending: '等待',
  running: '执行中',
  passed: '已通过',
  completed: '已完成',
  failed: '失败',
  paused: '已暂停',
  interrupted: '已中断',
  interrupted_recoverable: '可恢复',
  awaiting_human: '待审批',
  awaiting_approval: '待确认',
  awaiting_prd_approval: '待确认需求',
  skipped: '已跳过',
  stopped: '已停止',
  pausing: '暂停中',
  stopping: '停止中',
  queued: '等待开始',
  idle: '未启动',
  succeeded: '已完成',
};

// A successful node trace can still be waiting for a human decision.
export function stageState(id: string, active: string, status: string, trace = 'pending') {
  if (status === 'awaiting_prd_approval' && id === 'meeting') return 'awaiting_approval';
  if (id === active && ['failed', 'stopped', 'awaiting_human'].includes(status)) return status;
  return trace;
}

export const stages = [
  ['intake', '需求导入'],
  ['meeting', '需求会议'],
  ['spec', '设计规格'],
  ['planning', '任务规划'],
  ['design_review', '设计评审'],
  ['coding', '增量开发'],
  ['api_test', '接口测试'],
  ['e2e_test', '浏览器验收'],
  ['review', '独立审查'],
  ['release', '封装复验'],
];

export const stageLabel = (id: string) => id === 'acceptance' ? '独立验收' : stages.find((s) => s[0] === id)?.[1] ?? id;
