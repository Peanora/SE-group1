import {
  FileText,
  GitBranch,
  PackageCheck,
  TestTube2,
  type LucideIcon,
} from 'lucide-react';
import type { StudioViewId, WorkspaceId } from './types';

export interface WorkspaceNavDef {
  id: WorkspaceId;
  label: string;
  shortLabel: string;
  defaultView: StudioViewId;
  icon: LucideIcon;
  views: StudioViewId[];
}

export interface SubTabDef {
  id: StudioViewId;
  label: string;
  deliveryStep: string;
  workspaceView?: string;
}

export const WORKSPACES: WorkspaceNavDef[] = [
  {
    id: 'design',
    label: '需求与设计',
    shortLabel: '需求设计',
    defaultView: 'requirements',
    icon: FileText,
    views: ['requirements', 'meeting', 'prd', 'spec'],
  },
  {
    id: 'orchestration',
    label: '执行与编排',
    shortLabel: '执行编排',
    defaultView: 'execution',
    icon: GitBranch,
    views: ['execution', 'tasks', 'matrix', 'automation', 'workflow'],
  },
  {
    id: 'verification',
    label: '测试与审查',
    shortLabel: '测试审查',
    defaultView: 'testing',
    icon: TestTube2,
    views: ['testing'],
  },
  {
    id: 'delivery',
    label: '交付与复盘',
    shortLabel: '交付复盘',
    defaultView: 'delivery',
    icon: PackageCheck,
    views: ['delivery', 'trace', 'ops'],
  },
];

export const WORKSPACE_SUBTABS: Record<WorkspaceId, SubTabDef[]> = {
  design: [
    { id: 'requirements', label: '原始需求', deliveryStep: 'source', workspaceView: 'source' },
    { id: 'meeting', label: '需求会议', deliveryStep: 'meeting' },
    { id: 'prd', label: '需求规格', deliveryStep: 'prd' },
    { id: 'spec', label: '设计规格', deliveryStep: 'spec' },
  ],
  orchestration: [
    { id: 'execution', label: '执行进度', deliveryStep: 'coding' },
    { id: 'tasks', label: '任务编排图', deliveryStep: 'plan' },
    { id: 'matrix', label: '多 Agent 监控矩阵', deliveryStep: 'matrix' },
    { id: 'automation', label: '合并队列与自动化', deliveryStep: 'automation' },
  ],
  verification: [
    { id: 'testing', label: '接口 · E2E · 代码审查', deliveryStep: 'testing' },
  ],
  delivery: [
    { id: 'delivery', label: '交付总览与产物', deliveryStep: 'delivery' },
    { id: 'trace', label: '需求追踪与度量', deliveryStep: 'trace', workspaceView: 'trace' },
    { id: 'ops', label: '工程运营仪表盘', deliveryStep: 'ops', workspaceView: 'ops' },
  ],
};

export const ALL_VIEW_LABELS: Record<StudioViewId, string> = {
  overview: '主流程图',
  requirements: '原始需求',
  meeting: '需求会议',
  prd: '需求规格',
  spec: '设计规格',
  execution: '执行进度',
  tasks: '任务编排图',
  matrix: '多 Agent 监控矩阵',
  automation: '合并队列与自动化',
  workflow: '工作流配置',
  testing: '测试与审查',
  delivery: '交付与复盘',
  trace: '运行复盘',
  ops: '工程运营仪表盘',
};

export function workspaceForView(view: StudioViewId): WorkspaceId {
  return WORKSPACES.find(ws => ws.views.includes(view))?.id ?? 'design';
}

export function subTabsForView(view: StudioViewId): SubTabDef[] {
  // 主流程图与工作流配置是顶层独立视图，不重复显示二级子标签
  if (view === 'workflow' || view === 'overview') return [];
  return WORKSPACE_SUBTABS[workspaceForView(view)];
}

export function viewForStage(stageId: string): StudioViewId {
  if (stageId === 'prd') return 'prd';
  if (stageId === 'meeting') return 'meeting';
  if (stageId === 'release') return 'delivery';
  if (['api_test', 'e2e_test', 'review'].includes(stageId)) return 'testing';
  return 'execution';
}
