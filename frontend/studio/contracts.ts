/**
 * FROZEN v1.0 Shared TypeScript Contracts for the Studio Frontend (Member 5).
 *
 * Mirrors `lib/core/contracts.mjs` 1:1. Do NOT diverge field names or enums
 * without updating `lib/core/contracts.mjs` and `docs/tasks/final-team-plan.md`.
 */

export const CONTRACT_VERSION = '1.0.0' as const;

// ---------------------------------------------------------------------------
// Contract A: SQLite Storage & SSE Real-Time Events
// ---------------------------------------------------------------------------

export type RunStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'awaiting_prd_approval'
  | 'awaiting_human'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'interrupted_recoverable';

export type NodeStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'waiting_human';

export type SseEventType =
  | 'run.status'
  | 'node.status'
  | 'node.log'
  | 'node.artifact'
  | 'checkpoint.created'
  | 'heartbeat';

export interface SseEventFrame {
  seq: number;
  projectId: string;
  runId: string;
  nodeId: string | null;
  eventType: SseEventType;
  timestamp: string;
  status?: RunStatus | NodeStatus;
  level?: 'info' | 'warn' | 'error' | 'success';
  kind?: string;
  message?: string;
  detail?: string | null;
  artifactName?: string;
  checkpointId?: string;
  gitTag?: string;
  rescueRef?: string | null;
}

export interface CheckpointRecord {
  id: string;
  runId: string;
  nodeId: string;
  label: string;
  gitCommitSha: string;
  gitTag: string;
  rescueRef: string | null;
  createdAt: string;
}

export interface AuditEventRecord {
  seq: number;
  projectId: string;
  runId: string | null;
  nodeId: string | null;
  eventType: string;
  actor: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Contract B: Editable Workflow Graph, Validation & Control API
// ---------------------------------------------------------------------------

export type ExecutionMode = 'greenfield' | 'brownfield';
export type WorkflowNodeKind = 'stage' | 'task' | 'human_gate' | 'checkpoint';
export type WorkflowRole =
  | 'product'
  | 'architect'
  | 'spec'
  | 'planning'
  | 'coding'
  | 'testing'
  | 'review';

export interface WorkflowNodeEstimate {
  optimisticHours: number;
  mostLikelyHours: number;
  pessimisticHours: number;
  storyPoints: number;
}

export interface WorkflowNodeConfig {
  id: string;
  kind: WorkflowNodeKind;
  title: string;
  enabled: boolean;
  assignedRole: WorkflowRole;
  requireHumanApproval: boolean;
  dependsOn: string[];
  writePaths?: string[];
  maxRetries?: number;
  estimate?: WorkflowNodeEstimate;
}

export interface WorkflowGraphDraft {
  contractVersion: string;
  projectId: string;
  baseVersionTag: string | null;
  executionMode: ExecutionMode;
  enableCrossCritique?: boolean;
  targetRepoPath?: string | null;
  sourceCommit?: string | null;
  maxReworkRounds: number;
  nodes: WorkflowNodeConfig[];
}

export interface WorkflowValidationIssue {
  id: string;
  level: 'error' | 'warning' | 'info';
  layer: 'structure' | 'contract' | 'conflict';
  nodeId: string | null;
  message: string;
  suggestion: string;
}

export interface WorkflowValidationReport {
  valid: boolean;
  issues: WorkflowValidationIssue[];
  layers?: string[][];
  affectedDownstreamIds?: string[];
}

export interface WorkflowVersionRecord {
  id: string;
  projectId: string;
  versionNumber: number;
  versionTag: string;
  label: string;
  graph: WorkflowGraphDraft;
  validation: WorkflowValidationReport;
  graphSha256: string;
  lockedBy: string;
  createdAt: string;
}

export interface WorkflowDraftResponse {
  draft: WorkflowGraphDraft;
  versions: WorkflowVersionRecord[];
  validation: WorkflowValidationReport;
  impact?: {
    changedNodeIds: string[];
    affectedDownstreamIds: string[];
  };
}

export type HumanDecisionAction = 'approve' | 'revise' | 'reject';

export interface HumanDecisionRequest {
  nodeId: string;
  action: HumanDecisionAction;
  feedback?: string;
}

export interface RetryNodeRequest {
  nodeId: string;
  feedback?: string;
}

export interface RollbackCheckpointRequest {
  checkpointId: string;
}

// ---------------------------------------------------------------------------
// Contract C: Requirements Critique & Git Worktree / Brownfield
// ---------------------------------------------------------------------------

export interface SourceEvidenceSegment {
  id: string; // e.g. "SRC-01"
  index: number;
  text: string;
}

export interface MeetingCritiqueItem {
  fromRole: string;
  targetRole: string;
  severity: 'blocking' | 'advisory';
  issue: string;
  sourceIds: string[];
  resolution?: string;
}

export interface BaselineRef {
  baselineId: string;
  parentBaselineId: string | null;
  sha256: string;
  createdAt: string;
}

export interface GitRepoInspection {
  repoPath: string;
  sourceCommit: string;
  defaultBranch: string;
  techStack?: string;
  existingPaths: string[];
  entryPoints: string[];
  packageJson: Record<string, unknown> | null;
  testCommands: Array<{ directory: string; command: string; source: string }>;
  notes: string[];
}

export interface ParallelWorkerResult {
  taskId: string;
  title: string;
  branchName: string;
  writePaths?: string[];
  commitSha: string | null;
  filesModified?: string[];
  changedFiles?: string[];
  status: 'passed' | 'merged' | 'conflict' | 'failed';
  error?: string;
}

export interface ParallelIntegrationSummary {
  enabled: boolean;
  workerCount: number;
  integrationBranch: string;
  mergedCommitSha: string | null;
  conflicts: string[];
  workers: ParallelWorkerResult[];
}

export interface WorktreeDiffSummary {
  baseCommitSha: string;
  headCommitSha: string;
  changedFiles: string[];
  statSummary: string;
  patch: string;
}
