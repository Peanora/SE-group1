import type { Edge, Node } from '@xyflow/react';
import type { NodeTrace, PlanTask, TaskCpmMetrics, TaskEstimate } from '../types';

export type TaskStatusKind = 'passed' | 'running' | 'failed' | 'waiting' | 'skipped' | 'planned';
export type NodeSemanticKind = 'stage' | 'task' | 'collapsed_stage';
export type LayoutMode = 'smart' | 'vertical' | 'horizontal';
export type ResolvedLayout = 'tb' | 'lr';
export type DagPerspective = 'execution' | 'schedule';
export type DagFilterMode = 'all' | 'critical' | 'failed' | 'tasks';

export type SeatProposalBadge = {
  seatId: string;
  label: string;
  count: number;
};

export type GraphItem = {
  id: string;
  stageId?: string;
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
  levelBadge?: string;
  metricText?: string;
  seats?: SeatProposalBadge[];
  sourceTask?: PlanTask;
  nodeTrace?: NodeTrace;
  artifactNames?: string[];
  estimate?: TaskEstimate;
  cpm?: TaskCpmMetrics;
  isCritical?: boolean;
  isFallbackEstimate?: boolean;
  layerIndex?: number | null;
  commitSeq?: number | null;
  commitSha?: string | null;
  isBatchedCommit?: boolean;
  durationMs?: number | null;
  modelCalls?: number | null;
  codingRounds?: number | null;
  changedLoc?: number | null;
  writtenFiles?: string[];
  collapsedStageId?: string;
  collapsedCount?: number;
};

export type DagReturnEdgeSpec = {
  id: string;
  source: string;
  target: string;
  label: string;
};

export type DagNodeData = {
  item: GraphItem;
  perspective: DagPerspective;
  selected: boolean;
  dimmed: boolean;
  compact?: boolean;
  activeHandles: { top: boolean; bottom: boolean; left: boolean; right: boolean };
  onSelect: (id: string) => void;
  onExpandStage?: (stageId: string) => void;
};

export type StageBandData = {
  bandId: string;
  index: number;
  title: string;
  subtitle?: string;
  doneCount: number;
  totalCount: number;
  parallel: boolean;
  isCodingZone?: boolean;
  collapsed: boolean;
  bandWidth: number;
  bandHeight: number;
  onToggleCollapse: (bandId: string) => void;
};

export type DagNode = Node<DagNodeData, 'dagTask'>;
export type StageBandNode = Node<StageBandData, 'stageBand'>;
export type AnyDagNode = DagNode | StageBandNode;

export type DagEdgeData = {
  routeKind: 'bezier' | 'smoothstep' | 'skip-h' | 'skip-v' | 'return';
  rankSpan?: number;
  arcDir?: 1 | -1;
  laneOffset?: number;
  labelText?: string;
  labelTone?: 'indigo' | 'green' | 'teal' | 'amber' | 'red';
  isCritical?: boolean;
  isReturn?: boolean;
};

export type DagEdge = Edge<DagEdgeData, 'dagEdge'>;

export type BandSpec = {
  id: string;
  index: number;
  title: string;
  subtitle?: string;
  itemIds: string[];
  parallel: boolean;
  isCodingZone?: boolean;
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
export const NODE_HEIGHT = 148;
export const BAND_PAD_X = 16;
export const BAND_HEAD_H = 38;
export const BAND_PAD_BOTTOM = 12;

export const STAGE_LABELS: Record<string, string> = {
  intake: '原始需求',
  meeting: '需求会议',
  prd: '需求规格',
  spec: '设计规格',
  planning: '任务拆解',
  design_review: '设计评审',
  coding: '开发自测',
  api_test: '接口测试',
  e2e_test: '端到端',
  review: '代码审查',
  release: '交付复验',
  architecture: '架构设计',
  tasks: '任务编排',
  export: '编码与交付',
};

export const KIND_LABELS: Record<NodeSemanticKind, string> = {
  stage: '流程阶段',
  task: '开发任务',
  collapsed_stage: '已折叠阶段',
};
