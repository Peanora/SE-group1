export interface WorkflowTemplate {
  id: 'standard' | 'fast';
  label: string;
  description: string;
  includePmPlanning: boolean;
}

export interface HealthInfo {
  ok: boolean;
  automaticDelivery?: {
    available?: boolean;
    ready?: boolean;
    engine?: string;
    maxCalls?: number;
    timeoutMs?: number;
  };
  agenticDelivery?: {
    engine: 'agentic';
    ready: boolean;
    default?: boolean;
    modelConfigured: boolean;
    sandboxConfigured: boolean;
    budget?: {
      maxSpecCalls: number;
      maxCodeAttempts: number;
      maxCoderTurnsPerAttempt: number;
      maxTestRoundsPerCandidate: number;
      maxTotalCalls: number;
      timeoutMs: number;
    };
    workflowTemplates?: WorkflowTemplate[];
  };
  factoryWorkbench?: {
    available: boolean;
    version?: string;
  };
  teamAccess?: {
    enabled: boolean;
  };
}

export interface SpecRequirement {
  id: string;
  title: string;
  description: string;
  sourceQuote?: string;
}

export interface RunSpec {
  title?: string;
  summary?: string;
  persistenceRequired?: boolean;
  features?: string[];
  dataModel?: string[];
  apiRoutes?: string[];
  uiFlows?: string[];
  edgeCases?: string[];
  requirements?: SpecRequirement[];
}

export interface PlanTask {
  id: string;
  title: string;
  description?: string;
  phase?: string;
  owner?: string;
  dependsOn?: string[];
  requirementIds?: string[];
  acceptance?: string[];
  writePaths?: string[];
  suggestedFiles?: string[];
  inputs?: string[];
  outputs?: string[];
  workflowModule?: { name?: string; group?: string };
}

export interface RunStage {
  id: string;
  title: string;
  dependsOn: string[];
  status: string;
  attempt?: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
}

export interface RunArtifact {
  name: string;
  title?: string;
  stageId?: string;
  content: string;
}

export interface RunEvent {
  sequence?: number;
  time: string;
  level: string;
  stageId?: string | null;
  message: string;
}

export interface AttemptCase {
  name: string;
  passed: boolean;
  durationMs?: number;
}

export interface AttemptIssue {
  category?: string;
  severity?: string;
  key?: string;
  title?: string;
  detail?: string;
  target?: string;
}

export interface DeliveryAttempt {
  attemptId: string;
  status: string;
  routing?: string;
  turns?: number;
  candidateCommit?: string | null;
  sourceHash?: string | null;
  error?: string | null;
  selfCheck?: {
    ok: boolean;
    testsPassed: number;
    testsFailed: number;
    smokeOk: boolean;
  } | null;
  http?: { passed: number; failed: number; cases?: AttemptCase[] };
  browser?: { passed: number; failed: number; cases?: AttemptCase[] };
  review?: {
    verdict: string;
    openBlockingIssues: number;
    advisoryCount: number;
    summary?: string;
    issues?: AttemptIssue[];
  };
}

export interface UsageSummary {
  calls: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  unknownUsageCalls?: number;
  totalDurationMs?: number;
  byRole?: Record<string, { calls: number; inputTokens?: number | null; outputTokens?: number | null; durationMs?: number }>;
}

export interface ReleaseVerification {
  status: string;
  coldStart?: {
    passed?: boolean;
    httpStatus?: number | null;
    stopAcknowledged?: boolean;
    portClosed?: boolean;
    error?: string | null;
  };
  http?: { ok?: boolean; passed: number; failed: number; cases?: AttemptCase[]; failures?: { name: string; message: string }[] };
  browserSuite?: { ok?: boolean; passed: number; failed: number; cases?: AttemptCase[]; failures?: { name: string; message: string }[] };
  sourceUnchanged?: boolean;
  terminationConfirmed?: boolean;
  durationMs?: number;
  error?: string | null;
}

export interface AutomaticDeliveryStatus {
  enabled?: boolean;
  engine?: string;
  workflowTemplate?: 'standard' | 'fast';
  runId?: string;
  status: string;
  stage?: string;
  phase?: string | null;
  message?: string;
  progress?: {
    phase?: string;
    attempt?: number;
    maxAttempts?: number;
    turn?: number;
    maxTurns?: number;
    message?: string;
  } | null;
  spec?: RunSpec | null;
  taskCount?: number;
  specRevision?: string | null;
  planRevision?: string | null;
  attempts?: DeliveryAttempt[];
  usage?: UsageSummary | null;
  delivery?: {
    filename?: string;
    sha256?: string;
    bytes?: number;
    candidateCommit?: string;
    sourceHash?: string;
  } | null;
  releaseVerification?: ReleaseVerification | null;
  durationMs?: number | null;
  error?: string | null;
  canRequestStop?: boolean;
  canRetryArchiveVerification?: boolean;
  downloadReady?: boolean;
  downloadAvailable?: boolean;
  updatedAt?: string;
}

export interface RunRecord {
  id: string;
  projectId: string;
  mode?: string;
  workflowVersion?: number;
  workflowTemplate?: 'standard' | 'fast';
  status: string;
  sourceRevision?: string;
  sourceGeneration?: number;
  specRevision?: string;
  planRevision?: string;
  createdAt: string;
  updatedAt?: string;
  stages?: RunStage[];
  spec?: RunSpec | null;
  tasks?: PlanTask[];
  artifacts?: RunArtifact[];
  events?: RunEvent[];
  review?: { passed?: boolean; summary?: string };
  automaticDelivery?: AutomaticDeliveryStatus | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt?: string;
  runCount?: number;
  latestRunStatus?: string;
  source?: { filename?: string; content?: string; text?: string };
}

export interface ProjectDetail extends ProjectSummary {
  currentSourceRevision?: string;
  sourceGeneration?: number;
  sourceVersion?: { revision: string; generation: number };
  runs: RunRecord[];
}

export type StudioViewId = 'requirements' | 'tasks' | 'execution' | 'trace';
