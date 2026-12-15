import type { ComponentProps } from 'react';
import type { ModelPicker } from '../ModelPicker';
import type { ModelSelection } from '../bridge';

export type Controls = ComponentProps<typeof ModelPicker>;
export type Request = <T>(verb: string, details?: Record<string, unknown>) => Promise<T>;
export type Perform = (task: () => Promise<void>) => void;
export type Entry = { id: string; path: string; kind: string; size: number; hash: string };
export type Inventory = {
  entries: Entry[];
  bytes: number;
  digest: string;
  ignored: Array<{ path: string; reason: string }>;
  protectedCount: number;
};
export type Mapping = { fileId: string; sheet: string; fields: Record<string, string> };
export type Configure = { mappings: Mapping[]; setMappings?: (next: Mapping[]) => void };
export type Sheet = {
  name: string;
  columns: string[];
  total: number;
  rows: Array<{ number: number; cells: string[] }>;
  suggested: Record<string, string>;
  publicColumns: string[];
};
export type FileContent = { url?: string; text?: string; chars?: number; sheets?: Sheet[] };
export type Evidence = { digest: string; input: string; output: string; summary: string; time: string };
export type Binding = ModelSelection & { targetId: string; model: string };
export type Ticket = {
  id: string;
  title: string;
  owner: string;
  status: string;
  deps: string[];
  expected: string;
  permission: string;
  reason?: string;
  kind: string;
  started?: string;
  ended?: string;
  attempt: number;
  rollback: string;
  verifier: string;
  recommended?: string;
  checks?: Array<{ label: string; expected: string | number; actual: string | number; passed: boolean }>;
  wave?: number;
  evidence?: Evidence;
  binding?: Binding;
  error?: string;
  recovery?: string;
  challenge?: { id: string };
  parentId?: string;
  depth?: number;
  note?: string;
};
export type Issue = { kind: string; id: string; title: string; paths: string[]; image?: string };
export type Conflict = { id: string; choices: Array<{ id: string; path: string; title: string }> };
export type Version = {
  version: number;
  title: string;
  hash: string;
  time: string;
  size: number;
  edition: string;
  replay: { summary: string; decoded: number; recordCount: number; engine: string; widths: number[] };
};
export type Summary = { id: string; name: string; status: string; request: string; updated: string };
export type Job = Summary & {
  criteria?: Partial<Record<'minRows' | 'minImages' | 'minQuotes', number>> & {
    source?: string;
    timeline?: boolean;
    groups?: boolean;
    total?: { column: string; value: number };
  };
  explore: boolean;
  isolate: boolean;
  format: string;
  revision: number;
  created: string;
  source: string;
  tasks: Ticket[];
  budget: number;
  width: number;
  mappings: Mapping[];
  statistics?: { rows: number; images: number; matched: number; quotes: number; issues: Issue[]; stage: string };
  route?: {
    format: string;
    focus: string;
    analyses: string[];
    profile: { years: number; quotes: number; metrics: number; recordCount: number; available: string[] };
  };
  versions: Version[];
  candidates: Array<{ id: string; title: string; label: string; hash: string }>;
  events: Array<{ time: string; id: string; message: string; type: string }>;
  calls: Array<{
    id: string;
    model: string;
    actualModel?: string;
    status: string;
    started: string;
    unknown: boolean;
    attempts?: number;
    inputTokens?: number;
    outputTokens?: number;
    executor: string;
    targetId: string;
  }>;
  history: Array<{ id: string; attempt: number; error?: string; evidence?: Evidence; note?: string }>;
};
export type RecordLine = {
  id: string;
  title: string;
  year?: number;
  source: string;
  sheet?: string;
  row: number;
  image?: string;
  quote?: string;
  match?: string;
  notice?: { label: string; text: string };
};
export type Outcome = {
  records?: RecordLine[];
  text?: string;
  items?: Array<{ id: string; source: string; title: string; conflict?: boolean }>;
};
export type Impact = { names: string[]; remaining: string[]; grant: number };
export type Action = (verb: string, details?: Record<string, unknown>) => void;
export type Context = { send: Request; perform: Perform; busy: boolean; act: Action; job: Job };
export const roles = [
  ['plan', '规划师', 'planning', '选择任务路径'],
  ['research', '研究员', 'spec', '核对出处，选取代表记录'],
  ['design', '设计师', 'design_review', '安排视觉风格与导言'],
  ['editor', '编辑', 'coding', '确定标题与作品顺序'],
  ['review', '评阅员', 'review', '检查成品与独立测试结果'],
];
export const formats: Record<string, string> = {
  auto: '自动判断',
  gallery: '交互展览',
  report: '数据报告',
  reader: '文献阅读',
};
export const kinds: Record<string, string> = { table: '表格', text: '文档', image: '图片', reference: '仅索引' };
export const states: Record<string, string> = {
  running: '进行中',
  pending: '待执行',
  waiting: '等你确认',
  completed: '已完成',
  failed: '未通过',
  interrupted: '已中断',
  paused: '已暂停',
  stopped: '已停止',
  stopping: '停止中',
  pausing: '正在暂停',
  sent: '请求中',
  unknown: '结果未知',
};
export const running = (status?: string) => ['running', 'pausing', 'stopping'].includes(status ?? '');
export const humanSize = (bytes: number) =>
  bytes >= 1048576
    ? (bytes / 1048576).toFixed(1) + ' MB'
    : bytes >= 1024
      ? Math.ceil(bytes / 1024) + ' KB'
      : bytes + ' B';
export const nameOf = (value: string) => value.split(/[\\/]/u).pop() || value;
export const dateOf = (time: string) =>
  new Date(time).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
export const clock = (time: string) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
export const roleName = (id: string) => roles.find((r) => r[0] === id)?.[1] ?? id;
export const bindingText = (b: Binding) =>
  [b.executor === 'native' ? '原生 Agent' : b.targetId, b.model, b.reasoningEffort].filter(Boolean).join(' · ');
