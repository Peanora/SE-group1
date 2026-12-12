export * from './contracts';
import type {
  CheckpointRecord,
  ExecutionMode,
  ParallelIntegrationSummary,
  WorkflowGraphDraft,
  WorktreeDiffSummary,
} from './contracts';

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

export interface TaskEstimate {
  optimisticHours: number;
  mostLikelyHours: number;
  pessimisticHours: number;
  storyPoints: number;
}

export interface TaskCpmMetrics {
  expectedHours: number;
  stdDevHours: number;
  es: number;
  ef: number;
  ls: number;
  lf: number;
  totalFloat: number;
  freeFloat: number;
  isCritical: boolean;
  layer: number;
}

export interface ScheduledTaskNode extends TaskCpmMetrics {
  id: string;
  title: string;
  phase?: string;
  owner?: string;
  dependsOn: string[];
  estimate: TaskEstimate;
  variance?: number;
}

export interface PlanSchedule {
  tasks: ScheduledTaskNode[];
  layers: { layer: number; taskIds: string[] }[];
  totalExpectedHours: number;
  totalStoryPoints: number;
  criticalPaths: string[][];
  criticalTaskIds: string[];
  criticalEdges: string[];
  criticalPathStdDev: number;
  confidence95Range?: [number, number];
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
  estimate?: TaskEstimate;
  cpm?: TaskCpmMetrics;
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
  nodeId?: string;
  kind?: string;
  sha256?: string;
  bytes?: number;
  content: string;
}

export interface NodeTraceLog {
  time: string;
  level: string;
  category: string;
  message: string;
  detail?: string;
}

export interface NodePromptEntry {
  callIndex: number;
  time: string;
  role: string;
  purpose: string;
  model?: string | null;
  systemPrompt: string;
  userPrompt: string;
  responsePreview?: string;
  durationMs?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  error?: string | null;
}

export interface NodeHandoffContract {
  fromNode: string;
  toNode: string;
  createdAt?: string;
  summary: string;
  artifactHashes?: Record<string, string>;
  keyDecisions?: string[];
  constraints?: string[];
  nextPromptPreview?: string;
}

export interface NodeTestSuite {
  kind: string;
  scriptArtifact?: string | null;
  logArtifact?: string | null;
  passed: number;
  failed: number;
  cases?: AttemptCase[];
  failures?: { name: string; message: string; stack?: string; observations?: unknown[] }[];
  rawLog?: string;
}

export interface ReviewChecklistItem {
  item: string;
  status: 'pass' | 'fail' | 'na' | string;
  note?: string;
}

export interface ReviewQualityMetrics {
  sloc: number;
  kloc: number;
  errSev1?: number;
  errSev2?: number;
  errSev3?: number;
  errMajor: number;
  errMinor: number;
  errTotal: number;
  defectDensity: number;
}

export interface BugLifecycleRecord {
  bugId: string;
  key: string;
  sev: 'Sev1' | 'Sev2' | 'Sev3' | string;
  category: string;
  severity: string;
  title: string;
  target?: string;
  symptom?: string;
  fault?: string;
  rootCause?: string;
  status: 'open' | 'resolved' | 'closed' | 'reopened' | string;
  openedInAttempt?: number;
  resolvedInAttempt?: number | null;
  closedInAttempt?: number | null;
  history?: { attempt: number; status: string; note?: string }[];
}

export interface ReviewSeatResult {
  seatId: string;
  title: string;
  verdict: string;
  summary: string;
  checklist?: ReviewChecklistItem[];
  issueCount: number;
  blockingCount: number;
  durationMs?: number | null;
  issues?: AttemptIssue[];
}

export interface NodeReviewSeats {
  mode: string;
  reportArtifact?: string | null;
  verdict: string;
  routing: string;
  openBlockingIssues: number;
  metrics?: ReviewQualityMetrics | null;
  bugTracker?: BugLifecycleRecord[];
  seats: ReviewSeatResult[];
}

export interface MeetingAuditInfo {
  enableCrossCritique?: boolean;
  critiques?: {
    fromSeat: string;
    targetSeat: string;
    topic: string;
    challenge: string;
    severity?: string;
    resolution?: string;
  }[];
  evidenceAudit?: {
    totalSegments: number;
    validCitations: number;
    invalidCitationsRemoved: number;
    warnings?: string[];
  } | null;
  baseline?: {
    baselineId: string;
    round: number;
    sha256: string;
    parentBaselineId?: string | null;
  } | null;
}

export interface NodeTrace {
  nodeId: string;
  title: string;
  agentRole: string;
  mode: 'single_agent' | 'multi_agent_parallel' | 'platform_gate' | string;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | string;
  attempt: number;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  summary?: string;
  inputContext?: Record<string, unknown> | null;
  promptsSent?: NodePromptEntry[];
  handoffToNext?: NodeHandoffContract | null;
  logs?: NodeTraceLog[];
  artifacts?: { name: string; title?: string; kind?: string; sha256?: string; bytes?: number }[];
  testSuite?: NodeTestSuite | null;
  reviewSeats?: NodeReviewSeats | null;
  meetingAudit?: MeetingAuditInfo | null;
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
  bugId?: string;
  category?: string;
  severity?: string;
  sev?: 'Sev1' | 'Sev2' | 'Sev3' | string;
  key?: string;
  title?: string;
  detail?: string;
  target?: string;
  symptom?: string;
  fault?: string;
  rootCause?: string;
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
  coldStartSkipped?: boolean;
  coldStartVerified?: boolean;
  coldStart?: {
    passed?: boolean | null;
    skipped?: boolean;
    status?: string;
    httpStatus?: number | null;
    stopAcknowledged?: boolean;
    portClosed?: boolean;
    terminationConfirmed?: boolean | null;
    error?: string | null;
  };
  http?: { ok?: boolean; passed: number; failed: number; cases?: AttemptCase[]; failures?: { name: string; message: string }[] };
  browserSuite?: { ok?: boolean; passed: number; failed: number; cases?: AttemptCase[]; failures?: { name: string; message: string }[] };
  sourceUnchanged?: boolean;
  terminationConfirmed?: boolean;
  durationMs?: number;
  error?: string | null;
}

export interface ReleaseGate {
  status: 'passed' | 'conditional_passed' | 'blocked' | string;
  untestedReqIds?: string[];
  integrationStatus?: string;
  coldStartSkipped?: boolean;
  warnings?: string[];
}

export interface PrdApprovalHistoryEntry {
  round: number;
  action: 'approve' | 'revise';
  feedback?: string;
  note?: string | null;
  prdHash?: string | null;
  at: string;
  actor?: string;
}

export interface PrdApprovalState {
  required: boolean;
  status: 'pending' | 'revising' | 'approved' | string;
  round: number;
  revisionCount: number;
  maxRevisions: number;
  prdHash?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
  note?: string | null;
  history?: PrdApprovalHistoryEntry[];
}

export interface MeetingPrd {
  projectTitle?: string;
  executiveSummary?: string;
  roles?: string[];
  nabcd?: {
    need: string;
    approach: string;
    benefit: string;
    competitors: string;
    delivery: string;
  };
  personas?: {
    id: string;
    name: string;
    role: string;
    background: string;
    painPoints: string[];
    goals: string[];
  }[];
  scenarios?: {
    id: string;
    personaId: string;
    title: string;
    context: string;
    steps: string[];
    expectedOutcome: string;
    relatedPrdIds: string[];
  }[];
  inScope?: {
    id: string;
    title: string;
    priority?: 'P0' | 'P1' | 'P2' | string;
    personaIds?: string[];
    requirement: string;
    sourceBasis?: string;
  }[];
  nonFunctionalRequirements?: {
    id: string;
    category: string;
    requirement: string;
    metric: string;
  }[];
  outOfScope?: string[];
  decisions?: { topic: string; resolution: string; rationale?: string }[];
  acceptanceCriteria?: { id: string; given: string; when: string; then: string }[];
}

export interface RtmRow {
  prdId: string;
  reqId: string;
  reqTitle: string;
  priority: string;
  taskIds: string[];
  sourceFiles: string[];
  testMatrixIds: string[];
  executionSummary: string;
  status: 'verified' | 'failed' | 'uncovered' | string;
}

export interface RtmReport {
  rows: RtmRow[];
  summary: {
    totalReqs: number;
    designCovered: number;
    implCovered: number;
    verifiedCount: number;
    designCoveragePct: number;
    implCoveragePct: number;
    verificationPassPct: number;
    uncoveredReqIds: string[];
    failedReqIds?: string[];
  };
}

export interface PspMetricsReport {
  size: {
    requirementCount: number;
    taskCount: number;
    sourceFiles: number;
    totalLoc: number;
    totalSloc: number;
    kloc: number;
    testSloc: number;
    testToCodeRatio: number;
  };
  effort: {
    totalDurationMs: number;
    tracedTotalMs: number;
    analysisDesignMs: number;
    codingMs: number;
    verificationReviewMs: number;
    analysisDesignPct: number;
    codingPct: number;
    verificationReviewPct: number;
  };
  quality: {
    totalDefects: number;
    closedDefects: number;
    openDefects: number;
    sev1Count: number;
    sev2Count: number;
    sev3Count: number;
    defectDensity: number;
    reworkRounds: number;
    firstPassSuccess: boolean;
  };
  scheduleCost: {
    pertExpectedHours: number;
    pertStdDevHours: number;
    totalStoryPoints: number;
    actualDurationSeconds: number;
    llmCalls: number;
    inputTokens?: number | null;
    outputTokens?: number | null;
    unknownUsageCalls: number;
  };
  pipRecommendations: string[];
}

export interface TaskExecutionStatus {
  status: 'pending' | 'running' | 'passed' | 'failed' | string;
  layer: number;
  commitSha?: string | null;
  writtenFiles?: string[];
  durationMs?: number | null;
}

export interface LayerCommitRecord {
  layer: number;
  taskIds: string[];
  commitSha: string;
  message: string;
  fileCount: number;
  durationMs?: number;
}

export type ComplexityTier = 'simple' | 'complex';
export type ComplexityTrackOption = 'auto' | ComplexityTier;

export interface ComplexitySignal {
  key: string;
  label: string;
  score: number;
  maxScore: number;
  matched: boolean;
  evidence: string[];
}

export interface BudgetLimits {
  maxTotalCalls: number;
  maxCoderTurnsPerAttempt: number;
  maxCodeAttempts: number;
  timeoutMs: number;
  maxSpecCalls?: number;
  maxTestRoundsPerCandidate?: number;
}

export interface ComplexityAssessment {
  score: number;
  threshold: number;
  signals: ComplexitySignal[];
  forceComplexReasons: string[];
  assessedTier: ComplexityTier;
  selectedTier: ComplexityTier;
  requestedTrack?: ComplexityTrackOption | null;
  requestedProfile?: string | null;
  executionMode?: ExecutionMode | string;
  mode: 'auto' | 'auto_confirmed' | 'manual_override' | string;
  reasons: string[];
  downgradedWarning: boolean;
  recommendedProfile: string;
  profileId: string;
  codingMode: 'single_dev_direct' | 'multi_dev_parallel' | string;
  enableParallelSubWorkflows: boolean;
  useLayeredCoding: boolean;
  label: string;
  budget: BudgetLimits;
  nodes?: Record<string, boolean | string>;
}

export interface AutomaticDeliveryStatus {
  actualCodingMode?: string;
  enabled?: boolean;
  engine?: string;
  workflowTemplate?: 'standard' | 'fast';
  complexityAssessment?: ComplexityAssessment | null;
  executionTrack?: ComplexityTier | null;
  codingMode?: 'single_dev_direct' | 'multi_dev_parallel' | string | null;
  budgetLimits?: BudgetLimits | null;
  requirePrdApproval?: boolean;
  prdApproval?: PrdApprovalState | null;
  meeting?: {
    round?: number;
    prd?: MeetingPrd | null;
    prdHash?: string | null;
  } | null;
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
  schedule?: PlanSchedule | null;
  rtm?: RtmReport | null;
  psp?: PspMetricsReport | null;
  taskStatuses?: Record<string, TaskExecutionStatus> | null;
  layerCommits?: LayerCommitRecord[];
  taskCount?: number;
  specRevision?: string | null;
  planRevision?: string | null;
  nodeTraces?: Record<string, NodeTrace> | null;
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
  releaseGate?: ReleaseGate | null;
  durationMs?: number | null;
  error?: string | null;
  canRequestStop?: boolean;
  canRetryArchiveVerification?: boolean;
  downloadReady?: boolean;
  downloadAvailable?: boolean;
  previewAvailable?: boolean;
  preview?: {
    active: boolean;
    url: string | null;
    startedAt?: string | null;
    candidateCommit?: string | null;
    archiveHash?: string | null;
  } | null;
  manifestAvailable?: boolean;
  canIterate?: boolean;
  parentRunId?: string | null;
  iterationFeedback?: string | null;
  updatedAt?: string;
}

export interface ArchiveManifestFile {
  path: string;
  bytes: number;
  sha256: string;
  category: 'source' | 'runtime' | 'delivery';
}

export interface ArchiveManifest {
  archiveHash: string;
  sourceHash: string;
  totalFiles: number;
  totalBytes: number;
  counts: { source: number; runtime: number; delivery: number };
  files: ArchiveManifestFile[];
  verifyCommand: string;
}

export interface RunRecord {
  id: string;
  projectId: string;
  mode?: string;
  executionMode?: ExecutionMode;
  workflowVersion?: number;
  workflowVersionId?: string | null;
  workflowVersionTag?: string | null;
  actualCodingMode?: string;
  workflowGraph?: WorkflowGraphDraft | null;
  workflowTemplate?: 'standard' | 'fast';
  complexityAssessment?: ComplexityAssessment | null;
  executionTrack?: ComplexityTier | null;
  codingMode?: 'single_dev_direct' | 'multi_dev_parallel' | string | null;
  budgetLimits?: BudgetLimits | null;
  requirePrdApproval?: boolean;
  prdApproval?: PrdApprovalState | null;
  pendingHumanNodeId?: string | null;
  currentNodeId?: string | null;
  targetRepoPath?: string | null;
  worktreePath?: string | null;
  gitBranch?: string | null;
  baseCommitSha?: string | null;
  brownfieldDiff?: WorktreeDiffSummary | null;
  brownfieldTechStack?: string | null;
  parallelIntegration?: ParallelIntegrationSummary | null;
  mergedBranchInfo?: {
    merged: boolean;
    mergeCommitSha: string;
    targetBranch: string;
    branchName: string;
    mergedAt: string;
  } | null;
  checkpoints?: CheckpointRecord[];
  controlMetrics?: { humanGates: number; pauses: number; retries: number; rollbacks: number } | null;
  lastRollback?: { checkpointId: string; rescueRef: string; restoredCommitSha: string; at: string } | null;
  status: string;
  sourceRevision?: string;
  sourceGeneration?: number;
  specRevision?: string;
  planRevision?: string;
  createdAt: string;
  updatedAt?: string;
  stages?: RunStage[];
  nodeTraces?: Record<string, NodeTrace> | null;
  spec?: RunSpec | null;
  tasks?: PlanTask[];
  schedule?: PlanSchedule | null;
  rtm?: RtmReport | null;
  psp?: PspMetricsReport | null;
  taskStatuses?: Record<string, TaskExecutionStatus> | null;
  layerCommits?: LayerCommitRecord[];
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
