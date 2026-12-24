export * from './contracts';
import type {
  CheckpointRecord,
  ExecutionMode,
  ParallelIntegrationSummary,
  WorkflowGraphDraft,
  WorktreeDiffSummary,
  WorkflowModelPlan,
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
      maxCoderTurnsPerTask?: number;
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
  multiStack?: {
    enabled: boolean;
    dualMode: boolean;
    defaultArchetypeId: string;
    defaultStackId: string;
    archetypeCount: number;
    stackCount: number;
  };
}

export interface AppProfile {
  archetypeId: string;
  stackId: string;
  runtimeMode: 'auto' | 'native' | 'docker';
  effectiveRuntimeMode?: 'native' | 'docker';
}

export interface VerificationEngineInfo {
  id: string;
  label: string;
  description: string;
}

export interface AppArchetypeItem {
  id: string;
  name: string;
  shortLabel: string;
  category: string;
  description: string;
  verificationEngines: string[];
  previewKind: string;
  defaultStackId: string;
  sampleName: string;
  sampleRequirement: string;
}

export interface StackCatalogItem {
  id: string;
  name: string;
  shortName: string;
  language: string;
  ecosystem: string;
  archetypes: string[];
  defaultArchetype: string;
  supportsNative: boolean;
  requiresDocker: boolean;
  dockerBaseId: string;
  runtimeAdapter: string;
  summary: string;
}

export interface DockerBaseImageStatus {
  id: string;
  tag: string;
  upstream: string;
  label: string;
  ready?: boolean;
  imageId?: string | null;
}

export interface StackCatalogSnapshot {
  defaultArchetypeId: string;
  defaultStackId: string;
  verificationEngines: VerificationEngineInfo[];
  archetypes: AppArchetypeItem[];
  stacks: StackCatalogItem[];
  dockerBaseImages: DockerBaseImageStatus[];
}

export interface RuntimeEnvironmentInfo {
  checkedAt: string;
  platform: string;
  nodeVersion: string;
  dualModeStatus: 'docker_ready' | 'native_only_docker_stopped' | 'native_only_docker_missing';
  nativeMode: {
    ready: boolean;
    sandboxSupported: boolean;
    sandboxConfigured: boolean;
    description: string;
  };
  dockerMode: {
    installed: boolean;
    version: string | null;
    daemonRunning: boolean;
    error: string | null;
    wingetAvailable: boolean;
    readyImageCount: number;
    totalImageCount: number;
    baseImages: DockerBaseImageStatus[];
    installPlan: {
      platform: string;
      automatedTriggerAvailable: boolean;
      command: string;
      requiresManualApproval: boolean;
      notes: string[];
    };
  };
}

export interface SpecRequirement {
  id: string;
  prdId?: string;
  title: string;
  description: string;
  sourceQuote?: string;
}

export type PresentationProfile = 'none' | 'minimal' | 'standard' | 'rich';

export interface PresentationSurface {
  id: string;
  kind?: string;
  purpose?: string;
  parentId?: string;
  experienceIds?: string[];
}

export interface PresentationInteractionMode {
  id: string;
  inputOwner?: string;
  focusPolicy?: string;
  allowedActions?: string[];
}

export interface PresentationTransition {
  from: string;
  action: string;
  to: string;
  effects?: string[];
  experienceIds?: string[];
}

export interface PresentationAssetRule {
  id: string;
  sourceRef?: string;
  intendedUse?: string;
  preserve?: string[];
  allowedTransforms?: string[];
  fallback?: string;
  verificationScenarioId?: string;
}

export interface PresentationStateBinding {
  stateRef: string;
  surfaceId: string;
  observableResult?: string;
  experienceIds?: string[];
}

export interface PresentationScenario {
  id: string;
  milestone?: string;
  core?: boolean;
  experienceIds?: string[];
  preconditions?: string[];
  actions?: string[];
  expectedObservations?: string[];
  requiredEvidence?: string[];
}

export interface PresentationSpec {
  version?: number;
  profile: PresentationProfile;
  visualSystem?: {
    direction?: string;
    hierarchy?: unknown;
    tokens?: unknown;
    references?: unknown[];
    consistencyRules?: string[];
  };
  spatialOrLayoutArchitecture?: Array<{
    surfaceId: string;
    composition?: unknown;
    regions?: unknown[];
    scaleAndConstraints?: unknown;
    adaptation?: unknown;
  }>;
  interactionModel?: {
    initialMode?: string;
    modes?: PresentationInteractionMode[];
    transitions?: PresentationTransition[];
  };
  renderingAndAssetIdiom?: {
    renderingPath?: string;
    compositionStrategy?: string;
    assets?: PresentationAssetRule[];
    deviations?: Array<{ decision?: string; rationale?: string; validation?: string }>;
  };
  surfaces?: PresentationSurface[];
  stateToViewBindings?: PresentationStateBinding[];
  scenarios?: PresentationScenario[];
}

export type EvidenceLevel =
  | 'L0_STATIC'
  | 'L1_PROGRAMMATIC'
  | 'L2_RENDER_CAPTURE'
  | 'L3_COMPOSITED_INTERACTIVE'
  | 'L4_HUMAN_REVIEW'
  | string;

export interface ExperienceEvidenceArtifact {
  type?: string;
  path?: string;
  sha256?: string;
  captureSource?: string;
  evidenceLevel?: EvidenceLevel;
  width?: number;
  height?: number;
  frameCount?: number;
  notes?: string;
}

export interface ExperienceEvidenceEntry {
  id: string;
  scenarioId?: string;
  experienceIds?: string[];
  surfaceIds?: string[];
  evidenceLevel?: EvidenceLevel;
  captureSource?: string;
  composited?: boolean;
  artifacts?: ExperienceEvidenceArtifact[];
  observations?: Record<string, unknown>;
  verdict?: 'pass' | 'fail' | 'inconclusive' | 'invalidated' | string;
  invalidationReason?: string;
}

export interface ExperienceEvidenceManifest {
  version?: number;
  executionId?: string;
  adapterId?: string;
  candidateCommit?: string;
  buildHash?: string;
  contractHash?: string;
  milestone?: string;
  capturedAt?: string;
  entries?: ExperienceEvidenceEntry[];
  summary?: {
    total?: number;
    passed?: number;
    failed?: number;
    inconclusive?: number;
    invalidated?: number;
    highestLevel?: EvidenceLevel | null;
    hasCompositedVisual?: boolean;
  };
}

export interface ExperienceScenarioVerdict {
  scenarioId: string;
  milestone?: string;
  core?: boolean;
  experienceIds?: string[];
  verdict: 'pass' | 'fail' | 'inconclusive' | 'invalidated' | string;
  requiredEvidence?: string[];
  satisfiedEvidence?: string[];
  missingEvidence?: string[];
  reasons?: string[];
  highestEvidenceLevel?: EvidenceLevel | null;
  captureSources?: string[];
}

export interface ExperienceScenarioEvaluation {
  ok: boolean;
  profile?: PresentationProfile | string;
  evaluatedAt?: string;
  scenarioResults?: ExperienceScenarioVerdict[];
  blockingFailures?: Array<{ scenarioId?: string; reason?: string; reasons?: string[] }>;
  summary?: {
    total?: number;
    passed?: number;
    failed?: number;
    inconclusive?: number;
  };
}

export interface RevisionImpactSummary {
  impactedDecisionIds?: string[];
  affectedTaskIds?: string[];
  invalidatedEvidenceIds?: string[];
  invalidatedScenarioIds?: string[];
  reasonsByTask?: Record<string, string[]>;
  reasonsByEvidence?: Record<string, string[]>;
}

export interface MilestoneGateRecord {
  id?: string;
  milestoneId?: string;
  milestone?: string;
  title?: string;
  status?: 'passed' | 'blocked' | 'failed' | 'pending' | 'awaiting_human' | string;
  blockingReasons?: string[];
  reasons?: string[];
  reason?: string;
  humanReviewStatus?: 'approved' | 'rejected' | 'pending' | string;
  checkedAt?: string;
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
  presentationSpec?: PresentationSpec | null;
  designBasis?: { sha256: string; links: { prdId: string; moduleId: string; requirementIds: string[] }[] };
}

export interface TaskEstimateMetric {
  source?: 'provided' | 'delphi' | 'omitted' | string;
  optimistic?: number;
  mostLikely?: number;
  pessimistic?: number;
  expected?: number;
  stdDev?: number;
}

export interface TaskEstimate {
  optimisticHours: number;
  mostLikelyHours: number;
  pessimisticHours: number;
  hoursSource?: 'provided' | 'duration' | 'fallback' | string;
  storyPoints?: number;
  storyPointsProvided?: boolean;
  metrics?: {
    modelCalls?: TaskEstimateMetric;
    codingRounds?: TaskEstimateMetric;
    changedLoc?: TaskEstimateMetric;
  };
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
  versionOf?: string;
  revision?: number;
  name: string;
  title?: string;
  stageId?: string;
  nodeId?: string;
  kind?: string;
  tier?: 'summary' | 'appendix' | 'evidence' | string;
  sha256?: string;
  blobRef?: string;
  bytes?: number;
  contentOmitted?: boolean;
  content?: string;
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
  fullPrompt?: boolean;
  messageCount?: number;
  totalChars?: number;
  truncated?: boolean;
  tools?: string[];
  exchanges?: { role: string; name?: string; preview: string; chars: number }[];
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
  constraints?: (string | { key: string; criterion: string })[];
  nextPromptPreview?: string;
}

export interface SessionTiming {
  ok: boolean;
  delayedReads?: number;
  returnDelayedReads?: number;
  changedFilter?: boolean;
  roundTrip?: boolean;
  reload?: boolean;
}

export interface SessionSwitchEvidence {
  replayed?: boolean;
  windows?: { overlap: SessionTiming; gap?: SessionTiming };
  returnDelayedReads?: number;
  ok: boolean;
  viewport?: string;
  sourceHash?: string;
  initialDelayMs?: number;
  initialOverlap?: boolean;
  delayedReads?: number;
  latencyMs?: number;
  error?: string;
}

export interface NodeTestSuite {
  sessionSwitch?: SessionSwitchEvidence;
  skipped?: boolean;
  notRun?: number;
  latencyStats?: { count?: number; p95Ms?: number; maxMs?: number } | null;
  kind: string;
  scriptArtifact?: string | null;
  logArtifact?: string | null;
  passed: number;
  failed: number;
  cases?: AttemptCase[];
  failures?: { name: string; message: string; stack?: string }[];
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

export interface SeatProposal {
  seatId: string;
  title: string;
  stanceSummary?: string;
  proposalCount?: number;
  proposals?: { topic: string; detail: string; sourceBasis?: string; sourceIds?: string[] }[];
  risksAndQuestions?: { issue: string; recommendation?: string; severity: string }[];
  nonGoals?: string[];
}

export type EvidenceStatus =
  | 'verified'
  | 'conflicted'
  | 'unsupported'
  | 'needs_review'
  | 'unverified'
  | 'inferred'
  | string;

export type EvidenceReasonKind =
  | 'polarity_conflict'
  | 'permission_conflict'
  | 'actor_conflict'
  | 'quantity_conflict'
  | 'scope_conflict'
  | 'order_conflict'
  | 'extraneous_addition'
  | 'unsupported_intent'
  | 'partial_support'
  | 'missing_citation'
  | string;

export interface EvidenceCheckReason {
  kind: EvidenceReasonKind;
  message: string;
  claimClause?: string;
  sourceClause?: string;
  details?: Record<string, unknown>;
}

export interface EvidenceCheckClause {
  text: string;
  status: 'supported' | 'conflicted' | 'unsupported' | 'uncertain' | string;
  matchedBy?: 'source' | 'revision' | 'source_and_revision' | 'none' | string;
  supportScore?: number;
  conflictKinds?: EvidenceReasonKind[];
}

export interface EvidenceCheckResult {
  status: EvidenceStatus;
  verified: boolean;
  basis?: 'source' | 'revision' | 'source_and_revision' | 'none' | string;
  citedSourceIds?: string[];
  usedSourceBasisForVerification?: boolean;
  reasons?: EvidenceCheckReason[];
  clauses?: EvidenceCheckClause[];
}

export interface EvidenceAuditItemResult {
  prdId: string;
  status: EvidenceStatus;
  verified: boolean;
  basis?: string;
  citedSourceIds?: string[];
  reasonKinds?: EvidenceReasonKind[];
}

export interface MeetingEvidenceAudit {
  totalSegments: number;
  validCitations: number;
  invalidCitationsRemoved: number;
  unverifiedItems?: number;
  verifiedItems?: number;
  conflictedItems?: number;
  unsupportedItems?: number;
  needsReviewItems?: number;
  missingCitationItems?: number;
  itemResults?: EvidenceAuditItemResult[];
  warnings?: string[];
}

export interface ConsensusVote {
  prdId: string;
  title?: string;
  votes: Record<string, string>;
  reasons: Record<string, string>;
  hasOpposition: boolean;
  opposedSeats?: string[];
  outcome?: 'agreed' | 'reserved' | 'opposed' | 'incomplete' | string;
  agreeCount: number;
  reserveCount: number;
  notProvidedCount: number;
  opposeCount: number;
}

export interface MeetingAuditInfo {
  round?: number;
  mode?: string;
  prd?: MeetingPrd | null;
  proposals?: SeatProposal[];
  sourceSegments?: { id: string; text: string }[];
  blockers?: string[];
  consensusVotes?: ConsensusVote[];
  enableCrossCritique?: boolean;
  critiques?: {
    fromRole?: string;
    targetRole?: string;
    issue?: string;
    sourceIds?: string[];
    fromSeat?: string;
    targetSeat?: string;
    topic?: string;
    challenge?: string;
    severity?: string;
    resolution?: string;
  }[];
  evidenceAudit?: MeetingEvidenceAudit | null;
  baseline?: {
    baselineId: string;
    round?: number;
    sha256: string;
    sourceHash?: string;
    parentBaselineId?: string | null;
  } | null;
}

export type NodeEvidenceStatus = 'passed' | 'failed' | 'missing' | 'awaiting_human' | 'not_applicable';
export interface NodeReceipt {
  version: number;
  status: NodeEvidenceStatus;
  reason: string;
  attempt: number;
  requirementsHash: string;
  workflowHash: string;
  candidateCommit?: string | null;
  sourceHash?: string | null;
  archiveHash?: string;
  approvalHash?: string | null;
  verifier?: string;
  clauseIds?: string[];
  inputs?: { name: string; sha256: string }[];
  checks: { id: string; label: string; detail: string; status: NodeEvidenceStatus }[];
}

export interface NodeTrace {
  evidence?: NodeReceipt;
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
  promptIndex?: Pick<NodePromptEntry, 'callIndex' | 'purpose' | 'time' | 'model'>[];
  promptCount?: number;
  promptsSent?: NodePromptEntry[];
  handoffToNext?: NodeHandoffContract | null;
  logs?: NodeTraceLog[];
  logCount?: number;
  traceCompacted?: boolean;
  artifacts?: { name: string; title?: string; kind?: string; sha256?: string; bytes?: number }[];
  testSuite?: NodeTestSuite | null;
  testSuiteCurrent?: boolean;
  testSuiteAttempt?: number;
  reviewSeats?: NodeReviewSeats | null;
  meetingAudit?: MeetingAuditInfo | null;
  evidenceManifest?: ExperienceEvidenceManifest | null;
  experienceEvaluation?: ExperienceScenarioEvaluation | null;
  impactAnalysis?: RevisionImpactSummary | null;
}

export interface RunEvent {
  retryFrom?: string | null;
  sequence?: number;
  time: string;
  level: string;
  stageId?: string | null;
  message: string;
}

export interface AttemptCase {
  status?: string;
  skipped?: boolean;
  notRun?: boolean;
  reqIds?: string[];
  requestDurationsMs?: number[];
  requestLog?: { method: string; path: string; status: number | null; durationMs: number }[];
  omittedRequests?: number;
  project?: string;
  line?: number;
  caseId?: string;
  assertions?: number;
  pageChecked?: boolean;
  replayPassed?: boolean;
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
    sessionSwitch?: SessionSwitchEvidence;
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
  byRoute?: Array<{
    stage: string; label: string; executor: string; targetId: string; model: string; calls: number;
    commands?: number; failedCommands?: number; unknownUsageCalls: number;
  }>;
  nativeTurns?: number;
  modelRequests?: number;
  peakContextTokens?: number;
  commands?: number;
  failedCommands?: number;
  byStage?: Array<{
    stage: string; label: string; calls: number; inputTokens: number | null; outputTokens: number | null;
    modelRequests?: number; measuredTurns?: number; peakContextTokens?: number;
    cachedInputTokens?: number | null; durationMs?: number; sharePct: number | null; unknownUsageCalls: number;
  }>;
  calls: number;
  cachedInputTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  unknownUsageCalls?: number;
  totalDurationMs?: number;
  byRole?: Record<string, { calls: number; cachedInputTokens?: number | null; inputTokens?: number | null; outputTokens?: number | null; durationMs?: number }>;
}

export interface ReleaseVerification {
  archiveHash?: string;
  sourceHash?: string;
  candidateCommit?: string;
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
  challengeId?: string | null;
  workflowGraphHash?: string | null;
  workflowVersionId?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
  note?: string | null;
  history?: PrdApprovalHistoryEntry[];
}

export interface PendingGateChallenge {
  challengeId: string;
  nodeId: string;
  workflowGraphHash?: string | null;
  workflowVersionId?: string | null;
  workflowVersionTag?: string | null;
  attemptNumber?: number;
  createdAt?: string;
}

export interface MeetingPrdItem {
  id: string;
  title: string;
  priority?: 'P0' | 'P1' | 'P2' | string;
  personaIds?: string[];
  requirement: string;
  originalReqId?: string;
  sourceBasis?: string;
  sourceIds?: string[];
  evidenceVerified?: boolean;
  evidenceStatus?: EvidenceStatus;
  evidenceCheck?: EvidenceCheckResult | null;
}

export interface MeetingPrd {
  openIssues?: { id: string; source?: string; field?: string; title: string; detail: string }[];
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
  inScope?: MeetingPrdItem[];
  nonFunctionalRequirements?: {
    id: string;
    category: string;
    requirement: string;
    metric: string;
    testableClause?: string;
    relatedPrdIds?: string[];
  }[];
  outOfScope?: string[];
  decisions?: { topic: string; resolution: string; rationale?: string }[];
  acceptanceCriteria?: { id: string; given: string; when: string; then: string; relatedPrdIds?: string[] }[];
}

export interface RtmRow {
  isNfr?: boolean;
  caseNames?: string[];
  channels?: string[];
  prdId: string;
  reqId: string;
  reqTitle: string;
  priority: string;
  taskIds: string[];
  sourceFiles: string[];
  testMatrixIds: string[];
  executionSummary: string;
  status: 'verified' | 'failed' | 'uncovered' | 'untested' | 'unmapped_in_spec' | string;
}

export interface RtmReport {
  suiteSummary?: string;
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
    unmappedPrdIds?: string[];
  };
}

export interface DiagnosticItem {
  id: string;
  severity: 'blocking' | 'warning' | string;
  stageId: string;
  attribution: string;
  title: string;
  expected: string;
  actual: string;
  evidenceSnippet?: string;
  recommendedRetryNode: string;
  blastRadius: string[];
}

export interface DeliveryGateRow {
  id: string;
  label: string;
  status: 'passed' | 'failed' | 'pending' | 'skipped' | string;
  detail: string;
}

export interface ContextTelemetry {
  requestPeaks?: boolean;
  matchedReceipts?: number;
  totalCalls?: number;
  totalEstimatedInputTokens?: number;
  totalActualInputTokens?: number;
  totalCachedInputTokens?: number | null;
  cacheHitRatio?: number | null;
  peakCallTokens?: number;
  compactedCount?: number;
  shardedCalls?: number;
  duplicatePrefixRatio?: number | null;
  droppedItems?: { slot?: string; reason?: string; savedTokens?: number }[];
  byPurpose?: Record<string, { calls: number; estimatedInputTokens: number; actualInputTokens: number; peakTokens: number }>;
}

export interface DeliverySummary {
  title: string;
  executionMode: ExecutionMode | string;
  verdict: 'passed' | 'pending' | 'failed' | 'stopped' | string;
  headline: string;
  gates: DeliveryGateRow[];
  requirements: {
    total: number;
    verified: number;
    passPct: number;
    unmapped: number;
    untested: number;
    failed: number;
    suiteSummary: string;
  };
  diagnostics: DiagnosticItem[];
  governance: {
    durationMs: number;
    durationLabel: string;
    llmCalls: number;
    unknownUsageCalls: number;
    inputTokens: number | null;
    cachedInputTokens?: number | null;
    cacheHitRatio?: number | null;
    outputTokens: number | null;
    peakCallTokens: number | null;
    compactedCalls: number;
    shardedCalls: number;
    duplicatePrefixRatio: number | null;
  };
  archive?: {
    sha256?: string;
    bytes?: number;
    verified?: boolean;
    coldStartStatus?: string;
    gitBranch?: string | null;
    headCommitSha?: string | null;
    changedFilesCount?: number;
    merged?: boolean;
  } | null;
  markdown?: string;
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
  owner?: string;
  reason?: string;
  status: 'pending' | 'running' | 'passed' | 'failed' | string;
  layer: number;
  commitSha?: string | null;
  writtenFiles?: string[];
  durationMs?: number | null;
  modelCalls?: number | null;
  codingRounds?: number | null;
  changedLoc?: number | null;
}

export interface LayerCommitRecord {
  layer: number;
  taskIds: string[];
  commitSha: string;
  message: string;
  fileCount: number;
  durationMs?: number;
}

export interface AutomaticDeliveryStatus {
  enabled?: boolean;
  engine?: string;
  workflowTemplate?: 'standard' | 'fast';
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
  planningStrategy?: string | null;
  milestones?: MilestoneGateRecord[] | null;
  blockedMilestone?: MilestoneGateRecord | null;
  evidenceManifest?: ExperienceEvidenceManifest | null;
  experienceEvaluation?: ExperienceScenarioEvaluation | null;
  impactAnalysis?: RevisionImpactSummary | null;
  schedule?: PlanSchedule | null;
  rtm?: RtmReport | null;
  psp?: PspMetricsReport | null;
  deliverySummary?: DeliverySummary | null;
  contextTelemetry?: ContextTelemetry | null;
  taskStatuses?: Record<string, TaskExecutionStatus> | null;
  layerCommits?: LayerCommitRecord[];
  taskCount?: number;
  specRevision?: string | null;
  planRevision?: string | null;
  nodeEvidenceVersion?: number | null;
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

export interface ProjectManifestSummary {
  version?: number;
  name?: string;
  archetype?: string;
  languages?: string[];
  frameworks?: string[];
  commands?: Record<string, string | number | null | undefined>;
  commandsFingerprint?: string;
  mcpTools?: string[];
  mcpVerifiers?: Array<{ id: string; serverId: string; tool: string; level?: string }>;
  unverifiedScopes?: string[];
}

export interface CommandTrustStatus {
  approved: boolean;
  reason?: string;
  currentFingerprint: string;
  approval?: { repoPath: string; fingerprint: string; approvedBy: string; approvedAt: string } | null;
}

export interface ProjectMemoryEntry {
  id: string;
  projectId: string;
  role: string;
  category: string;
  modulePath: string;
  title: string;
  content: string;
  sourceRunId?: string | null;
  createdAt: string;
}

export interface RoleSessionRecord {
  projectId: string;
  role: string;
  executor: string;
  sessionId: string;
  model: string;
  turnCount: number;
  contextTokens: number;
  lastCommit: string;
  updatedAt: string;
}

export interface McpVerificationSummary {
  ok: boolean;
  skipped?: boolean;
  executed: number;
  passedCount: number;
  failedCount: number;
  highestLevel?: string | null;
  results: Array<{ id: string; serverId: string; tool: string; level: string; ok: boolean; summary: string }>;
}

export interface ResidentBotSessionHealth {
  state: 'fresh' | 'warm' | 'rot_guard';
  sessionId?: string;
  executor?: string;
  model?: string;
  turnCount: number;
  contextTokens: number;
  needsHandoff: boolean;
  updatedAt?: string;
}

export interface ResidentBotSeat {
  projectId: string;
  botId: string;
  role: string;
  displayName: string;
  specialty: string;
  modulePaths: string[];
  executor: string;
  model: string;
  systemPersona: string;
  status: string;
  handoffCount: number;
  lastSummary: string;
  updatedAt: string;
  sessionHealth: ResidentBotSessionHealth;
  memoryCount: number;
  openTicketCount: number;
}

export interface ResidentBotMessage {
  id: string;
  projectId: string;
  botId: string;
  sender: string;
  content: string;
  sessionId: string;
  usage: Record<string, unknown>;
  createdAt: string;
}

export interface CollaborationTicket {
  id: string;
  projectId: string;
  runId: string;
  kind: string;
  fromRole: string;
  toRole: string;
  taskId: string;
  body: string;
  replyBody: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationBoard {
  openTickets: CollaborationTicket[];
  answeredTickets: CollaborationTicket[];
  notifications: CollaborationTicket[];
  blockedBots: ResidentBotSeat[];
}

export interface RunRecord {
  stagePolicy?: import('./contracts').StagePolicy;
  coordination?: import('./contracts').StageCoordination;
  stageHistory?: import('./contracts').StageCoordination[];
  stageCommands?: (import('./contracts').StageCommand & { id: string; error?: string; receivedAt?: string })[];
  modelSelection?: WorkflowModelPlan;
  verificationLevel?: import('./contracts').VerificationLevelAssessment | null;
  topologyDecision?: { mode: string; action?: string; maxConcurrency?: number; reason?: string } | null;
  projectManifest?: ProjectManifestSummary | null;
  mcpVerification?: McpVerificationSummary | null;
  autoReworkCount?: number;
  id: string;
  projectId: string;
  mode?: string;
  executionMode?: ExecutionMode;
  workflowVersion?: number;
  workflowVersionId?: string | null;
  workflowVersionTag?: string | null;
  workflowGraph?: WorkflowGraphDraft | null;
  workflowTemplate?: 'standard' | 'fast';
  requirePrdApproval?: boolean;
  prdApproval?: PrdApprovalState | null;
  pendingHumanNodeId?: string | null;
  pendingGateChallenge?: PendingGateChallenge | null;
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
  pauseRequested?: boolean;
  sourceRevision?: string;
  sourceGeneration?: number;
  specRevision?: string;
  planRevision?: string;
  createdAt: string;
  updatedAt?: string;
  summaryOnly?: boolean;
  releaseReceipt?: Record<string, unknown> | null;
  stages?: RunStage[];
  nodeEvidenceVersion?: number | null;
  nodeTraces?: Record<string, NodeTrace> | null;
  spec?: RunSpec | null;
  planningStrategy?: string | null;
  milestones?: MilestoneGateRecord[] | null;
  blockedMilestone?: MilestoneGateRecord | null;
  evidenceManifest?: ExperienceEvidenceManifest | null;
  experienceEvaluation?: ExperienceScenarioEvaluation | null;
  impactAnalysis?: RevisionImpactSummary | null;
  tasks?: PlanTask[];
  schedule?: PlanSchedule | null;
  rtm?: RtmReport | null;
  psp?: PspMetricsReport | null;
  deliverySummary?: DeliverySummary | null;
  contextTelemetry?: ContextTelemetry | null;
  taskStatuses?: Record<string, TaskExecutionStatus> | null;
  layerCommits?: LayerCommitRecord[];
  artifacts?: RunArtifact[];
  events?: RunEvent[];
  integrationReport?: { overallPassed?: boolean; exitCriteria?: Record<string, boolean>; exitEvaluations?: { criterion: string; passed: boolean }[] };
  review?: { passed?: boolean; summary?: string };
  automaticDelivery?: AutomaticDeliveryStatus | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt?: string;
  appProfile?: AppProfile;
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

export interface BotGroupMessage {
  id: string;
  projectId: string;
  roomId: string;
  senderType: 'user' | 'bot' | 'system' | string;
  senderId: string;
  senderName: string;
  content: string;
  mentions: string[];
  replyToId: string | null;
  usage: Record<string, unknown>;
  createdAt: string;
}

export interface WorkbenchInboxItem {
  id: string;
  kind: 'approval' | 'failed' | 'paused' | 'ticket' | 'merge' | string;
  priority: 'urgent' | 'high' | 'normal' | 'info' | string;
  projectId: string;
  projectName: string;
  runId: string | null;
  stageId: string | null;
  ticketId: string | null;
  title: string;
  summary: string;
  status: string;
  actionLabel: string;
  updatedAt: string;
}

export interface WorkbenchInboxResponse {
  generatedAt: string;
  counts: { total: number; urgent: number; approval: number; failed: number; ticket: number; merge: number };
  items: WorkbenchInboxItem[];
}

export interface WorkbenchOpsResponse {
  generatedAt: string;
  summary: {
    totalProjects: number;
    totalRuns: number;
    activeRuns: number;
    completedRuns: number;
    deliveredRuns: number;
    failedRuns: number;
    deliveryRatePct: number | null;
    unattendedDeliveredRuns: number;
    unattendedRatePct: number | null;
    reworkedRuns: number;
    autoReworkRecovered: number;
    autoReworkSuccessPct: number | null;
    humanInterventions: number;
    avgDurationMs: number | null;
    totalCalls: number;
    knownInputTokens: number;
    knownOutputTokens: number;
    cachedInputTokens: number;
    cacheHitPct: number | null;
    unknownUsageCalls: number;
  };
  gates: {
    absolute: { status: 'healthy' | 'warning' | 'below_bar' | 'no_data' | string; targetPct: number; actualPct: number | null };
    regression: { status: 'stable' | 'regressed' | 'no_baseline' | string; deltaPct: number | null; recentPct: number | null; baselinePct: number | null };
  };
  recentRuns: Array<{
    projectId: string;
    projectName: string;
    runId: string;
    status: string;
    delivered: boolean;
    unattended: boolean;
    reworkRounds: number;
    durationMs: number | null;
    calls: number | null;
    createdAt: string;
  }>;
}

export interface VisualQaScreenshot {
  path: string;
  bytes: number;
  sha256: string;
  valid: boolean;
  width: number;
  height: number;
  meanLuma: number;
  lumaStdDev: number;
  isBlankOrUniform: boolean;
  dataUrl: string | null;
}

export interface VisualQaResponse {
  available: boolean;
  ok?: boolean;
  reason?: string;
  blankCount: number;
  blockingIssues: string[];
  screenshots: VisualQaScreenshot[];
}

export interface MergeQueueItem {
  id: string;
  projectId: string;
  runId: string;
  candidateRevisionId: string;
  candidateCommitSha: string;
  branchName: string;
  targetBranch: string;
  status: string;
  fencingToken?: string;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationPolicy {
  projectId?: string;
  enabled: boolean;
  killSwitch: boolean;
  allowedEvents?: string[];
  maxDailyRuns?: number;
  requireHumanBeforeMerge?: boolean;
}

export interface AutomationSchedule {
  id: string;
  projectId: string;
  name: string;
  intervalSec: number;
  requestedAction: string;
  estimatedTokens?: number;
  enabled: boolean;
  lastRunAt?: string | null;
  createdAt?: string;
}

export interface AutomationIntent {
  id: string;
  projectId: string;
  source: string;
  status: string;
  summary?: string;
  createdAt: string;
}

export interface AutomationHubResponse {
  policy: AutomationPolicy;
  schedules: AutomationSchedule[];
  intents: AutomationIntent[];
}

export interface MicroIterateScopeResponse {
  confirmedScopeId: string;
  allowedWritePaths: string[];
  expiresAt?: string;
  invalidatesDownstream?: string[];
}

export type WorkspaceId = 'design' | 'orchestration' | 'verification' | 'delivery';
export type StudioViewId =
  | 'overview'
  | 'requirements'
  | 'meeting'
  | 'prd'
  | 'spec'
  | 'tasks'
  | 'matrix'
  | 'automation'
  | 'workflow'
  | 'execution'
  | 'testing'
  | 'delivery'
  | 'trace'
  | 'ops';
