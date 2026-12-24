/**
 * FROZEN v1.0 Shared Contracts for the 6-Member SE Final Project Upgrade.
 *
 * Single Source of Truth for backend modules (Members 1, 2, 3, 4, 6).
 * Mirror TypeScript types live in `frontend/studio/contracts.ts` (Member 5).
 *
 * Do NOT rename exported constants, event types, status enums, or field keys
 * without updating both files and `docs/tasks/final-team-plan.md` together.
 */

export const CONTRACT_VERSION = '1.0.0';
export { STAGE_POLICY_VERSION, STAGE_LIMITS, START_RULES, normalizeStagePolicy } from './stage-policy.mjs';

// ---------------------------------------------------------------------------
// Contract A: SQLite Storage & SSE Event Bus
// ---------------------------------------------------------------------------

export const RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'paused',
  'awaiting_prd_approval',
  'awaiting_human',
  'completed',
  'failed',
  'stopped',
  'interrupted_recoverable',
]);

export const NODE_STATUSES = Object.freeze([
  'pending',
  'running',
  'passed',
  'failed',
  'skipped',
  'waiting_human',
]);

export const SSE_EVENT_TYPES = Object.freeze({
  RUN_STATUS: 'run.status',
  NODE_STATUS: 'node.status',
  NODE_LOG: 'node.log',
  NODE_ARTIFACT: 'node.artifact',
  CHECKPOINT_CREATED: 'checkpoint.created',
  HEARTBEAT: 'heartbeat',
});

export const SSE_HEARTBEAT_MS = 15_000;

export function createSsePayload({
  seq,
  projectId,
  runId,
  nodeId = null,
  eventType,
  data = {},
  timestamp = new Date().toISOString(),
}) {
  return {
    seq: Number(seq) || 0,
    projectId: String(projectId || ''),
    runId: String(runId || ''),
    nodeId: nodeId ? String(nodeId) : null,
    eventType: String(eventType || SSE_EVENT_TYPES.NODE_LOG),
    timestamp,
    ...data,
  };
}

// ---------------------------------------------------------------------------
// Contract B: Editable Workflow Graph, Validation & Control API
// ---------------------------------------------------------------------------

export const EXECUTION_MODES = Object.freeze(['greenfield', 'brownfield']);

export const WORKFLOW_NODE_KINDS = Object.freeze([
  'stage',
  'task',
  'human_gate',
  'checkpoint',
]);

export const WORKFLOW_ROLES = Object.freeze([
  'product',
  'architect',
  'spec',
  'planning',
  'coding',
  'testing',
  'review',
]);

export const VALIDATION_LEVELS = Object.freeze(['error', 'warning', 'info']);
export const VALIDATION_LAYERS = Object.freeze(['structure', 'contract', 'conflict']);

export const HUMAN_DECISION_ACTIONS = Object.freeze(['approve', 'revise', 'reject']);
export const LOG_LEVELS = Object.freeze(['info', 'warn', 'error', 'success']);
export const CRITIQUE_SEVERITIES = Object.freeze(['blocking', 'advisory']);
export const PARALLEL_WORKER_STATUSES = Object.freeze(['passed', 'merged', 'conflict', 'failed']);
export const VERIFICATION_LEVELS = Object.freeze([
  'L1_EXECUTION',
  'L2_ENGINEERING',
  'L3_DOMAIN_ACCEPTANCE',
]);
export const ASSERTION_SCOPES = Object.freeze(['invariant', 'stage_scoped']);
export const TOPOLOGY_MODES = Object.freeze([
  'single_agent',
  'parallel_recon',
  'contract_first',
  'parallel_worktree',
  'serial_conflict_recovery',
  'diagnostic_assist',
  'roundtable_review',
]);
export const WORKFLOW_PRESETS = Object.freeze([
  'standard',
  'single_dev_mvp',
]);

/**
 * Core stages that cannot be deleted or disabled when validating a standard workflow.
 * Optional stages (e.g. `design_review`, `e2e_test` in brownfield) may be toggled.
 */
export const REQUIRED_CORE_NODE_IDS = Object.freeze([
  'intake',
  'coding',
  'release',
]);

/** Canonical API route builders shared by backend router and frontend client. */
export const WORKFLOW_API_ROUTES = Object.freeze({
  runEvents: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/events`,
  workflowDraft: projectId =>
    `/api/projects/${encodeURIComponent(projectId)}/workflow-draft`,
  workflowLock: projectId =>
    `/api/projects/${encodeURIComponent(projectId)}/workflow-versions/lock`,
  repoInspect: () => '/api/git-repos/inspect',
  controlPause: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/pause`,
  controlResume: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/resume`,
  controlHumanDecision: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/human-decision`,
  // Optional reportSelection { revision, keys } scopes a retry to current failed tests.
  controlRetryNode: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/retry-node`,
  controlRollback: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/rollback`,
  controlMergeBranch: (projectId, runId) =>
    `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/control/merge-branch`,
});

/**
 * Default 10-node editable workflow graph aligned with `PIPELINE_NODES`.
 * @param {any} [options]
 */
export function createDefaultWorkflowGraphDraft({
  projectId,
  executionMode = 'greenfield',
  targetRepoPath = null,
  sourceCommit = null,
  requirePrdApproval = false,
} = {}) {
  const isBrownfield = executionMode === 'brownfield';
  return {
    contractVersion: CONTRACT_VERSION,
    projectId: String(projectId || ''),
    baseVersionTag: null,
    executionMode: isBrownfield ? 'brownfield' : 'greenfield',
    enableCrossCritique: true,
    targetRepoPath: targetRepoPath ? String(targetRepoPath) : null,
    sourceCommit: sourceCommit ? String(sourceCommit) : null,
    maxReworkRounds: 3,
    nodes: [
      {
        id: 'intake',
        kind: 'stage',
        title: '需求录入',
        enabled: true,
        assignedRole: 'product',
        requireHumanApproval: false,
        dependsOn: [],
        writePaths: [],
        maxRetries: 1,
      },
      {
        id: 'meeting',
        kind: 'stage',
        title: '多角色需求会议',
        enabled: true,
        assignedRole: 'product',
        requireHumanApproval: Boolean(requirePrdApproval),
        dependsOn: ['intake'],
        writePaths: [],
        maxRetries: 3,
      },
      {
        id: 'spec',
        kind: 'stage',
        title: '设计规格生成',
        enabled: true,
        assignedRole: 'spec',
        requireHumanApproval: false,
        dependsOn: ['meeting'],
        writePaths: [],
        maxRetries: 2,
      },
      {
        id: 'planning',
        kind: 'stage',
        title: 'PM 任务编排',
        enabled: true,
        assignedRole: 'planning',
        requireHumanApproval: false,
        dependsOn: ['spec'],
        writePaths: [],
        maxRetries: 2,
      },
      {
        id: 'design_review',
        kind: 'stage',
        title: '前置设计评审',
        enabled: true,
        assignedRole: 'review',
        requireHumanApproval: false,
        dependsOn: ['planning'],
        writePaths: [],
        maxRetries: 2,
      },
      {
        id: 'coding',
        kind: 'stage',
        title: isBrownfield ? 'Worktree 增量编码' : '分层增量编码与自测',
        enabled: true,
        assignedRole: 'coding',
        requireHumanApproval: false,
        dependsOn: ['design_review'],
        writePaths: isBrownfield ? [] : ['src/', 'public/', 'tests/'],
        maxRetries: 3,
      },
      {
        id: 'api_test',
        kind: 'stage',
        title: isBrownfield ? '目标仓库测试门禁' : '自动化接口测试',
        enabled: true,
        assignedRole: 'testing',
        requireHumanApproval: false,
        dependsOn: ['coding'],
        writePaths: [],
        maxRetries: 2,
      },
      {
        id: 'e2e_test',
        kind: 'stage',
        title: '端到端集成验收',
        enabled: !isBrownfield,
        assignedRole: 'testing',
        requireHumanApproval: false,
        dependsOn: ['api_test'],
        writePaths: [],
        maxRetries: 2,
      },
      {
        id: 'review',
        kind: 'stage',
        title: '独立代码审查',
        enabled: true,
        assignedRole: 'review',
        requireHumanApproval: false,
        dependsOn: [isBrownfield ? 'api_test' : 'e2e_test'],
        writePaths: [],
        maxRetries: 2,
      },
      {
        id: 'release',
        kind: 'stage',
        title: isBrownfield ? '候选分支与 Diff 交付' : 'ZIP 封存与冷启复验',
        enabled: true,
        assignedRole: 'review',
        requireHumanApproval: false,
        dependsOn: ['review'],
        writePaths: [],
        maxRetries: 1,
      },
    ],
  };
}

function applySingleDevNodeOverrides(nodes, { isBrownfield, enableSpec, enableE2e, enableReview }) {
  const preCodingDep = isBrownfield && !enableSpec ? 'intake' : 'spec';
  const reviewDep = isBrownfield && !enableE2e ? 'api_test' : 'e2e_test';
  const releaseDep = isBrownfield && !enableReview ? reviewDep : 'review';
  const overrides = {
    meeting: { enabled: false, requireHumanApproval: false },
    spec: { enabled: !isBrownfield || enableSpec, dependsOn: ['intake'] },
    planning: { enabled: false },
    design_review: { enabled: false },
    coding: { enabled: true, dependsOn: [preCodingDep] },
    api_test: { enabled: true, dependsOn: ['coding'] },
    e2e_test: { enabled: !isBrownfield || enableE2e, dependsOn: ['api_test'] },
    review: { enabled: !isBrownfield || enableReview, dependsOn: [reviewDep] },
    release: { enabled: true, dependsOn: [releaseDep] },
  };
  return nodes.map(node => (overrides[node.id] ? { ...node, ...overrides[node.id] } : node));
}

/**
 * Lean single-Dev MVP workflow graph preset that skips heavy ceremony nodes
 * while preserving independent verification and release gates.
 * @param {any} [options]
 */
export function createSingleDevMvpWorkflowGraphDraft(options = {}) {
  const isBrownfield = options.executionMode !== 'greenfield';
  const base = createDefaultWorkflowGraphDraft({
    projectId: options.projectId,
    executionMode: isBrownfield ? 'brownfield' : 'greenfield',
    targetRepoPath: options.targetRepoPath ?? null,
    sourceCommit: options.sourceCommit ?? null,
    requirePrdApproval: false,
  });
  return {
    ...base,
    workflowPreset: 'single_dev_mvp',
    enableCrossCritique: false,
    maxReworkRounds: Number.isInteger(options.maxReworkRounds) ? options.maxReworkRounds : 2,
    nodes: applySingleDevNodeOverrides(base.nodes, {
      isBrownfield,
      enableSpec: Boolean(options.enableSpec),
      enableE2e: Boolean(options.enableE2e) && !isNativeEngine(options.repositoryProfile),
      enableReview: options.enableReview !== false,
    }),
  };
}

// ---------------------------------------------------------------------------
// Contract C: Requirements Evidence & Git Worktree
// ---------------------------------------------------------------------------

export const SOURCE_SEGMENT_ID_RE = /^SRC-\d{2,}$/u;
export const GIT_COMMIT_SHA_RE = /^[a-f0-9]{40,64}$/u;
export const RESCUE_REF_PREFIX = 'refs/taskflow-rescue/';

/**
 * Split raw requirements text into deterministic traceable evidence segments
 * (`SRC-01`, `SRC-02`, ...) for Member 2's fail-closed citation checking.
 */
export function buildSourceEvidenceSegments(rawText) {
  const blocks = String(rawText ?? '')
    .replace(/\r\n/gu, '\n')
    .split(/\n{2,}/u)
    .map(chunk => chunk.trim())
    .filter(Boolean);
  const segments = blocks.length ? blocks : [String(rawText ?? '').trim()].filter(Boolean);
  return segments.map((text, index) => ({
    id: `SRC-${String(index + 1).padStart(2, '0')}`,
    index: index + 1,
    text,
  }));
}

// ---------------------------------------------------------------------------
// Contract D: Delivery Stability Evidence, Fault Ownership & Blocker Ledger
// ---------------------------------------------------------------------------

export const EVIDENCE_PURPOSES = Object.freeze([
  'readiness',
  'business',
  'regression',
  'persistence',
  'concurrency',
  'security',
]);

export const REQUEST_PHASES = Object.freeze([
  'setup',
  'action',
  'readback',
  'cleanup',
]);

export const FAULT_OWNERSHIPS = Object.freeze([
  'application',
  'verification',
  'environment',
  'contract_conflict',
  'needs_triage',
]);

export const BLOCKER_STATUSES = Object.freeze([
  'open',
  'needs_triage',
  'oscillating',
  'resolved',
  'superseded',
]);

const optText = value => (value ? String(value).trim() || null : null);
const nonNegInt = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback);
const posInt = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);

/**
 * Normalize a sanitized HTTP/step evidence record without retaining secrets,
 * passwords, tokens, or raw cookies.
 * @param {any} [raw]
 */
export function createStepEvidenceRecord(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const phase = REQUEST_PHASES.includes(input.phase) ? input.phase : 'action';
  const duration = Number(input.durationMs);
  return {
    stepIndex: nonNegInt(input.stepIndex, 0),
    phase,
    method: String(input.method || 'GET').toUpperCase(),
    path: String(input.pathTemplate || '/'),
    principalAlias: optText(input.principalAlias),
    hasAuth: Boolean(input.hasAuth),
    ...(typeof input.authConfirmed === 'boolean' ? { authConfirmed: input.authConfirmed } : {}),
    status: Number.isInteger(input.status) ? input.status : null,
    durationMs: Number.isFinite(duration) ? duration : 0,
    ...(input.sideEffects && typeof input.sideEffects === 'object' ? { sideEffects: input.sideEffects } : {}),
  };
}

/**
 * Build a version-bound blocker ledger entry that survives pause, restart,
 * and rewind so recovery can track per-blocker progress and A->B->A cycles.
 * @param {any} [raw]
 */
export function createBlockerLedgerEntry(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const ownership = FAULT_OWNERSHIPS.includes(input.ownership) ? input.ownership : 'needs_triage';
  const status = BLOCKER_STATUSES.includes(input.status) ? input.status : 'open';
  const businessKey = String(input.businessKey || input.blockerId || 'unknown');
  const excludedCauses = Array.isArray(input.excludedCauses)
    ? input.excludedCauses.map(String).filter(Boolean)
    : [];
  return {
    blockerId: String(input.blockerId || businessKey),
    businessKey,
    ownership,
    status,
    candidateCommit: optText(input.candidateCommit),
    sourceHash: optText(input.sourceHash),
    scriptHash: optText(input.scriptHash),
    firstAssertion: String(input.firstAssertion || '').slice(0, 320),
    stepIndex: Number.isInteger(input.stepIndex) ? input.stepIndex : null,
    target: String(input.target || ''),
    excludedCauses,
    nextCheck: String(input.nextCheck || '').slice(0, 240),
    attempt: posInt(input.attempt, 1),
  };
}

function normalizeSharedEntity(entry, defaultFrozen) {
  if (typeof entry === 'string') return { name: entry.trim(), frozen: defaultFrozen, invariants: [] };
  const invariants = Array.isArray(entry?.invariants) ? entry.invariants.map(String).filter(Boolean) : [];
  return {
    name: String(entry?.name || '').trim(),
    frozen: Boolean(entry?.frozen ?? defaultFrozen),
    invariants,
  };
}

function uniqueStrings(list) {
  return Array.isArray(list) ? [...new Set(list.map(r => String(r || '').trim()).filter(Boolean))] : [];
}

/**
 * Normalize a frozen cross-module business contract used to align auth error
 * codes, shared mutable entities, and required evidence channels before coding.
 * @param {any} [raw]
 */
export function normalizeCrossModuleContract(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const codes = src.errorCodeMap && typeof src.errorCodeMap === 'object' ? src.errorCodeMap : {};
  const frozen = Boolean(src.frozen);
  return {
    frozen,
    contractHash: optText(src.contractHash),
    authRoutes: uniqueStrings(src.authRoutes),
    publicRoutes: uniqueStrings(src.publicRoutes),
    protectedRoutes: uniqueStrings(src.protectedRoutes),
    errorCodeMap: {
      missingField: posInt(codes.missingField, 400),
      invalidCredentials: posInt(codes.invalidCredentials, 401),
      unauthenticated: posInt(codes.unauthenticated, 401),
      forbidden: posInt(codes.forbidden, 403),
      conflict: posInt(codes.conflict, 409),
    },
    sharedEntities: Array.isArray(src.sharedEntities)
      ? src.sharedEntities.map(e => normalizeSharedEntity(e, frozen)).filter(e => e.name)
      : [],
    channelRequirements: Array.isArray(src.channelRequirements) ? src.channelRequirements : [],
  };
}

export function isNativeEngine(profile) {
  return Boolean(profile?.isUnity || profile?.isUnreal || /^(unity|unreal)/iu.test(profile?.engine || profile?.techStack));
}
