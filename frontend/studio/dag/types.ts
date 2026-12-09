import type { Edge, Node } from '@xyflow/react';
import type { PlanTask, TaskCpmMetrics, TaskEstimate } from '../types';

export type TaskStatusKind = 'passed' | 'running' | 'failed' | 'planned';
export type NodeSemanticKind = 'task' | 'qa_audit' | 'checkpoint' | 'done' | 'collapsed_stage';
export type LayoutMode = 'smart' | 'vertical' | 'horizontal';
export type ResolvedLayout = 'tb' | 'folded' | 'lr';

export type GraphItem = {
  id: string;
  title: string;
  description?: string;
  phase?: string;
  owner?: string;
  dependsOn: string[];
  requirementIds: string[];
  acceptance?: string[];
  writePaths?: string[];
  kind: NodeSemanticKind;
  status: TaskStatusKind;
  statusLabel: string;
  metricText?: string;
  sourceTask?: PlanTask;
  estimate?: TaskEstimate;
  cpm?: TaskCpmMetrics;
  isCritical?: boolean;
  commitSha?: string | null;
  writtenFiles?: string[];
  collapsedStageId?: string;
  collapsedCount?: number;
};

export type DagNodeData = {
  item: GraphItem;
  selected: boolean;
  dimmed: boolean;
  httpSummary: string;
  browserSummary: string;
  activeHandles: { top: boolean; bottom: boolean; left: boolean; right: boolean };
  onSelect: (id: string) => void;
  onExpandStage?: (stageId: string) => void;
};

export type StageBandData = {
  bandId: string;
  index: number;
  title: string;
  doneCount: number;
  totalCount: number;
  parallel: boolean;
  collapsed: boolean;
  isGateStage?: boolean;
  bandWidth: number;
  bandHeight: number;
  onToggleCollapse: (bandId: string) => void;
};

export type DagNode = Node<DagNodeData, 'dagTask'>;
export type StageBandNode = Node<StageBandData, 'stageBand'>;
export type AnyDagNode = DagNode | StageBandNode;

export type DagEdgeData = {
  routeKind: 'bezier' | 'step' | 'skip-h' | 'skip-v' | 'loop';
  rankSpan?: number;
  arcDir?: 1 | -1;
  labelText?: string;
  labelTone?: 'indigo' | 'green' | 'teal' | 'amber' | 'red';
  isCritical?: boolean;
};

export type DagEdge = Edge<DagEdgeData, 'dagEdge'>;

export type BandSpec = {
  id: string;
  index: number;
  title: string;
  itemIds: string[];
  parallel: boolean;
  isGateStage?: boolean;
};

export type LayoutResult = {
  resolvedMode: ResolvedLayout;
  positions: Map<string, { x: number; y: number }>;
  bandSpecs: BandSpec[];
  ranks: Map<string, number>;
  gridCoord: Map<string, { row: number; col: number }>;
  parallelCount: number;
  stageCount: number;
};

export const NODE_WIDTH = 276;
export const NODE_HEIGHT = 152;
export const BAND_PAD_X = 18;
export const BAND_HEAD_H = 42;
export const BAND_PAD_BOTTOM = 14;
export const FOLD_COLS = 3;

export const STAGE_LABELS: Record<string, string> = {
  intake: '需求录入',
  spec: '设计规格',
  architecture: '架构设计',
  tasks: '任务编排',
  review: '计划核对',
  export: '编码与交付',
};

export const KIND_LABELS: Record<NodeSemanticKind, string> = {
  task: '执行任务',
  qa_audit: '独立门禁',
  checkpoint: '物理检查点',
  done: '交付终态',
  collapsed_stage: '已折叠阶段',
};
