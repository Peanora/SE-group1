export type Preferences = { folders: Record<string, string>; selected?: string };
export type Message = {
  id: string;
  role: 'assistant' | 'event' | 'user';
  text: string;
  time: string;
  runId?: string;
  model?: string;
  usage?: { inputTokens: number | null; outputTokens: number | null };
};
export type CliSession = { id: string; key: string; owner: string; code: number | null; dir: string; seq: number };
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
export const stageLabel = (id: string) => stages.find((s) => s[0] === id)?.[1] ?? id;
