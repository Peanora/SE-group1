/**
 * FROZEN v1.0 Shared TypeScript Contracts for the Studio Frontend (Member 5).
 *
 * Mirrors `lib/core/contracts.mjs` 1:1. Do NOT diverge field names or enums
 * without updating `lib/core/contracts.mjs` together in the same PR.
 */

export const CONTRACT_VERSION = '1.0.0' as const;

// ---------------------------------------------------------------------------
// Contract A: SQLite Storage & SSE Real-Time Events
// ---------------------------------------------------------------------------

export const RUN_STATUSES = [
  'queued',
  'running',
  'paused',
  'awaiting_prd_approval',
  'awaiting_human',
  'completed',
  'failed',
  'stopped',
  'interrupted_recoverable',
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const NODE_STATUSES = [
  'pending',
  'running',
  'passed',
  'failed',
  'skipped',
  'waiting_human',
] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

export const SSE_EVENT_TYPES = {
  RUN_STATUS: 'run.status',
  NODE_STATUS: 'node.status',
  NODE_LOG: 'node.log',
  NODE_ARTIFACT: 'node.artifact',
  CHECKPOINT_CREATED: 'checkpoint.created',
  HEARTBEAT: 'heartbeat',
} as const;

export type SseEventType = (typeof SSE_EVENT_TYPES)[keyof typeof SSE_EVENT_TYPES];

export const SSE_HEARTBEAT_MS = 15_000 as const;

export const LOG_LEVELS = ['info', 'warn', 'error', 'success'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface SseEventFrame {
  seq: number;
  projectId: string;
  runId: string;
  nodeId: string | null;
  eventType: SseEventType;
  timestamp: string;
  status?: RunStatus | NodeStatus;
  pauseRequested?: boolean;
  level?: LogLevel;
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

export const EXECUTION_MODES = ['greenfield', 'brownfield'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const WORKFLOW_NODE_KINDS = ['stage', 'task', 'human_gate', 'checkpoint'] as const;
export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];

export const WORKFLOW_ROLES = [
  'product',
  'architect',
  'spec',
  'planning',
  'coding',
  'testing',
  'review',
] as const;
export type WorkflowRole = (typeof WORKFLOW_ROLES)[number];

export const VALIDATION_LEVELS = ['error', 'warning', 'info'] as const;
export type ValidationLevel = (typeof VALIDATION_LEVELS)[number];

export const VALIDATION_LAYERS = ['structure', 'contract', 'conflict'] as const;
export type ValidationLayer = (typeof VALIDATION_LAYERS)[number];

export const HUMAN_DECISION_ACTIONS = ['approve', 'revise', 'reject'] as const;
export type HumanDecisionAction = (typeof HUMAN_DECISION_ACTIONS)[number];

export const REQUIRED_CORE_NODE_IDS = ['intake', 'coding', 'release'] as const;

export const WORKFLOW_API_ROUTES = {
  runEvents: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events`,
  workflowDraft: (projectId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/workflow-draft`,
  workflowLock: (projectId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/workflow-versions/lock`,
  repoInspect: () => '/api/git-repos/inspect',
  controlPause: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/pause`,
  controlResume: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/resume`,
  controlHumanDecision: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/human-decision`,
  controlRetryNode: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/retry-node`,
  controlRollback: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/rollback`,
  controlMergeBranch: (projectId: string, runId: string) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/merge-branch`,
} as const;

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
  level: ValidationLevel;
  layer: ValidationLayer;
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

export interface HumanDecisionRequest {
  nodeId: string;
  action: HumanDecisionAction;
  feedback?: string;
  challengeId?: string | null;
}

export interface WorkflowNodeModel {
  targetId?: string;
  model?: string;
  reasoningEffort?: string;
  executor?: 'managed' | 'native';
}

export interface WorkflowModelSelection extends WorkflowNodeModel {
  overrides?: Record<string, WorkflowNodeModel>;
}

export interface WorkflowModelPlan extends WorkflowModelSelection {
  bindings?: Record<string, { targetId: string; model: string }>;
  nodes?: Record<string, WorkflowNodeModel & { model: string; targetId: string; fingerprint?: string }>;
  independentTest?: boolean;
}

export interface RetryNodeRequest {
  useRepositoryDefaults?: boolean;
  modelSelection?: WorkflowModelSelection;
  nodeId: string;
  modelUsageConfirmed: boolean;
  feedback?: string;
  reportSelection?: { revision: string; keys: string[] };
}

export interface RollbackCheckpointRequest {
  checkpointId: string;
}

// ---------------------------------------------------------------------------
// Contract C: Requirements Critique & Git Worktree / Brownfield
// ---------------------------------------------------------------------------

export const RESCUE_REF_PREFIX = 'refs/taskflow-rescue/' as const;

export const CRITIQUE_SEVERITIES = ['blocking', 'advisory'] as const;
export type CritiqueSeverity = (typeof CRITIQUE_SEVERITIES)[number];

export const PARALLEL_WORKER_STATUSES = ['passed', 'merged', 'conflict', 'failed'] as const;
export type ParallelWorkerStatus = (typeof PARALLEL_WORKER_STATUSES)[number];

export interface SourceEvidenceSegment {
  id: string; // e.g. "SRC-01"
  index: number;
  text: string;
}

export interface MeetingCritiqueItem {
  fromRole: string;
  targetRole: string;
  severity: CritiqueSeverity;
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
  status: ParallelWorkerStatus;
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
