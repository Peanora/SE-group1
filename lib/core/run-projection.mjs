// @ts-check
import { resolveArtifactContent } from './artifact-blobs.mjs';

const INLINE_SUMMARY_NAMES = new Set(['DELIVERY-SUMMARY.md', 'srs.json', 'design-base.json']);
const MAX_INLINE_SUMMARY_BYTES = 24 * 1024;

function stripArtifactBody(item) {
  if (!item || typeof item !== 'object') return item;
  const { content, ...meta } = item;
  const bytes = Number.isFinite(meta.bytes)
    ? meta.bytes
    : (typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : 0);
  return { ...meta, bytes, contentOmitted: true };
}

function compactNodeTraceForSummary(trace) {
  if (!trace || typeof trace !== 'object') return trace;
  return {
    nodeId: trace.nodeId,
    title: trace.title,
    agentRole: trace.agentRole,
    mode: trace.mode,
    status: trace.status,
    attempt: trace.attempt,
    startedAt: trace.startedAt,
    finishedAt: trace.finishedAt,
    durationMs: trace.durationMs,
    summary: trace.summary,
  };
}

function compactAutomaticForList(ad) {
  if (!ad || typeof ad !== 'object') return ad;
  return {
    engine: ad.engine,
    executionMode: ad.executionMode,
    workflowTemplate: ad.workflowTemplate,
    requirePrdApproval: ad.requirePrdApproval,
    status: ad.status,
    phase: ad.phase,
    progress: ad.progress ?? null,
    usage: ad.usage ?? null,
    delivery: ad.delivery ? { sha256: ad.delivery.sha256, bytes: ad.delivery.bytes, filename: ad.delivery.filename } : null,
    releaseVerification: ad.releaseVerification ? { status: ad.releaseVerification.status, error: ad.releaseVerification.error ?? null } : null,
    error: ad.error ?? null,
    startedAt: ad.startedAt ?? null,
    updatedAt: ad.updatedAt ?? null,
    durationMs: ad.durationMs ?? null,
    prdApproval: ad.prdApproval ? { status: ad.prdApproval.status, round: ad.prdApproval.round, required: ad.prdApproval.required } : null,
  };
}

/**
 * Compact run representation for project overview endpoints so opening a project
 * with dozens of historical runs never transmits megabytes of old logs, prompts,
 * or full markdown reports.
 * @param {any} run
 */
export function summarizeRunForProject(run) {
  if (!run || typeof run !== 'object') return run;
  const nodeTraces = run.nodeTraces && typeof run.nodeTraces === 'object'
    ? Object.fromEntries(Object.entries(run.nodeTraces).map(([k, v]) => [k, compactNodeTraceForSummary(v)]))
    : run.nodeTraces;
  return {
    id: run.id,
    projectId: run.projectId,
    mode: run.mode,
    engine: run.engine,
    executionMode: run.executionMode,
    workflowVersion: run.workflowVersion,
    workflowVersionId: run.workflowVersionId,
    workflowVersionTag: run.workflowVersionTag,
    workflowTemplate: run.workflowTemplate,
    ...(run.modelSelection ? { modelSelection: run.modelSelection } : {}),
    requirePrdApproval: run.requirePrdApproval,
    status: run.status,
    currentNodeId: run.currentNodeId,
    pendingHumanNodeId: run.pendingHumanNodeId,
    gitBranch: run.gitBranch,
    targetRepoPath: run.targetRepoPath,
    baseCommitSha: run.baseCommitSha,
    parentRunId: run.parentRunId,
    sourceRevision: run.sourceRevision,
    sourceGeneration: run.sourceGeneration,
    sourceSuperseded: run.sourceSuperseded,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    summaryOnly: true,
    stages: run.stages,
    approvals: run.approvals,
    prdApproval: run.prdApproval ? { status: run.prdApproval.status, round: run.prdApproval.round, required: run.prdApproval.required } : run.prdApproval,
    deliverySummary: run.deliverySummary ?? null,
    contextTelemetry: run.contextTelemetry ?? null,
    automaticDelivery: compactAutomaticForList(run.automaticDelivery),
    nodeEvidenceVersion: run.nodeEvidenceVersion,
    nodeTraces,
    artifacts: Array.isArray(run.artifacts) ? run.artifacts.map(stripArtifactBody) : [],
    artifactCount: Array.isArray(run.artifacts) ? run.artifacts.length : 0,
  };
}

async function compactArtifactsForWire(items, blobStore) {
  const artifacts = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') {
      artifacts.push(item);
      continue;
    }
    const wantInline = INLINE_SUMMARY_NAMES.has(item.name) && (item.bytes ?? 0) <= MAX_INLINE_SUMMARY_BYTES;
    const content = wantInline ? await resolveArtifactContent(item, blobStore) : null;
    artifacts.push(content !== null ? { ...item, content, contentOmitted: false } : stripArtifactBody(item));
  }
  return artifacts;
}

function stripTraceRawLog(suite) {
  if (!suite || typeof suite !== 'object') return suite;
  if (typeof suite.rawLog === 'string' && suite.logArtifact) {
    const rest = { ...suite, rawLogRef: suite.logArtifact, rawLogBytes: Buffer.byteLength(suite.rawLog, 'utf8') };
    delete rest.rawLog;
    return rest;
  }
  return suite;
}

function compactTestSuiteForWire(suite) {
  if (!suite || typeof suite !== 'object') return suite;
  const failures = Array.isArray(suite.failures)
    ? suite.failures.slice(0, 5).map(f => ({
      name: f?.name ?? '',
      message: String(f?.message ?? '').slice(0, 240),
      location: f?.location ?? null,
    }))
    : [];
  return {
    kind: suite.kind ?? null,
    runner: suite.runner ?? null,
    ok: suite.ok,
    passed: suite.passed ?? 0,
    failed: suite.failed ?? 0,
    skipped: Boolean(suite.skipped),
    notRun: suite.notRun ?? 0,
    scriptArtifact: suite.scriptArtifact ?? null,
    logArtifact: suite.logArtifact ?? null,
    caseCount: Array.isArray(suite.cases) ? suite.cases.length : 0,
    cases: [],
    failures,
    casesOmitted: Array.isArray(suite.cases) && suite.cases.length > 0,
  };
}

function compactReviewSeatsForWire(rs) {
  if (!rs || typeof rs !== 'object') return rs;
  return {
    mode: rs.mode ?? 'single_agent',
    verdict: rs.verdict ?? null,
    routing: rs.routing ?? null,
    openBlockingIssues: rs.openBlockingIssues ?? 0,
    reportArtifact: rs.reportArtifact ?? null,
    seatCount: Array.isArray(rs.seats) ? rs.seats.length : 0,
    bugCount: Array.isArray(rs.bugTracker) ? rs.bugTracker.length : 0,
    seats: [],
    bugTracker: [],
    detailsOmitted: true,
  };
}

function compactMeetingAuditForWire(audit) {
  if (!audit || typeof audit !== 'object') return audit;
  const proposals = Array.isArray(audit.proposals)
    ? audit.proposals.map(p => ({
      seatId: p?.seatId ?? '',
      title: p?.title ?? '',
      stanceSummary: '',
      proposalCount: Array.isArray(p?.proposals) ? p.proposals.length : 0,
      proposals: [],
    }))
    : [];
  return {
    round: audit.round ?? 1,
    mode: audit.mode ?? 'meeting',
    summary: audit.summary ?? '',
    blockers: Array.isArray(audit.blockers) ? audit.blockers : [],
    seats: [],
    critiques: [],
    proposals,
    consensusVotes: [],
    sourceSegments: [],
    detailsOmitted: true,
  };
}

function compactSingleNodeTraceForWire(trace) {
  if (!trace || typeof trace !== 'object') return trace;
  const handoff = trace.handoffToNext
    ? {
      fromNode: trace.handoffToNext.fromNode,
      toNode: trace.handoffToNext.toNode,
      summary: trace.handoffToNext.summary,
      keyDecisions: [],
      ...(Array.isArray(trace.handoffToNext.constraints) ? { constraints: trace.handoffToNext.constraints } : {}),
    }
    : null;
  return {
    nodeId: trace.nodeId,
    title: trace.title,
    agentRole: trace.agentRole,
    mode: trace.mode,
    status: trace.status,
    attempt: trace.attempt,
    startedAt: trace.startedAt,
    finishedAt: trace.finishedAt,
    durationMs: trace.durationMs,
    summary: trace.summary,
    error: trace.error ?? null,
    testSuiteCurrent: trace.testSuiteCurrent,
    testSuiteAttempt: trace.testSuiteAttempt,
    evidence: trace.evidence,
    testSuite: trace.testSuite ? compactTestSuiteForWire(trace.testSuite) : null,
    reviewSeats: trace.reviewSeats ? compactReviewSeatsForWire(trace.reviewSeats) : null,
    meetingAudit: trace.meetingAudit ? compactMeetingAuditForWire(trace.meetingAudit) : null,
    handoffToNext: handoff,
    artifacts: Array.isArray(trace.artifacts) ? trace.artifacts : [],
    logCount: Array.isArray(trace.logs) ? trace.logs.length : 0,
    promptCount: Array.isArray(trace.promptIndex) ? trace.promptIndex.length : (Array.isArray(trace.prompts) ? trace.prompts.length : 0),
    traceCompacted: true,
  };
}

function stripTraceRawLogsForWire(nodeTraces, compactTraces = false, preserveNodeId = null) {
  if (!nodeTraces || typeof nodeTraces !== 'object') return nodeTraces;
  const next = {};
  for (const [id, trace] of Object.entries(nodeTraces)) {
    if (compactTraces && id !== preserveNodeId) {
      next[id] = compactSingleNodeTraceForWire(trace);
    } else if (trace?.testSuite) {
      next[id] = { ...trace, testSuite: stripTraceRawLog(trace.testSuite) };
    } else {
      next[id] = trace;
    }
  }
  return next;
}

/**
 * Hydrate a single node trace for `GET /api/projects/:id/runs/:runId/nodes/:nodeId`,
 * stripping only duplicated `testSuite.rawLog` when backed by a log artifact.
 * @param {any} trace
 */
export function projectSingleNodeTraceForWire(trace) {
  if (!trace || typeof trace !== 'object') return null;
  return {
    ...trace,
    ...(trace.testSuite ? { testSuite: stripTraceRawLog(trace.testSuite) } : {}),
    traceCompacted: false,
  };
}

/**
 * Compact active run payload for Studio UI: keeps structured RTM/PSP/summary
 * data, omits bulky artifact contents (except small DELIVERY-SUMMARY.md for instant
 * first paint), and optionally compacts per-node traces so detailed logs, prompt
 * indices, test cases, and seat transcripts load on demand per node.
 * @param {any} run
 * @param {import('./artifact-blobs.mjs').ArtifactBlobStore|null} [blobStore]
 * @param {{ compactTraces?: boolean }} [options]
 */
export async function compactRunForWire(run, blobStore = null, { compactTraces = false } = {}) {
  if (!run || typeof run !== 'object') return run;
  const artifacts = await compactArtifactsForWire(run.artifacts, blobStore);
  const decidingMeeting = run.status === 'awaiting_human' && (run.pendingHumanNodeId || run.currentNodeId) === 'meeting';
  const preserveNodeId = (decidingMeeting || run.status === 'awaiting_prd_approval' || run.automaticDelivery?.status === 'awaiting_prd_approval')
    ? 'meeting'
    : null;
  const nodeTraces = stripTraceRawLogsForWire(run.nodeTraces, compactTraces, preserveNodeId);
  return { ...run, artifacts, nodeTraces };
}

/**
 * Project a full Project record for `GET /api/projects/:id`.
 * When `compact` is true, every run is summarized to lightweight metadata.
 * Even when `compact` is false, historical runs beyond the latest active run
 * are summarized unless `full` is explicitly requested.
 * @param {any} project
 * @param {{ compact?: boolean, full?: boolean }} [options]
 */
export function projectDetailForApi(project, { compact = false, full = false } = {}) {
  if (!project || typeof project !== 'object' || full) return project;
  const runs = Array.isArray(project.runs) ? project.runs : [];
  if (!runs.length) return project;
  if (compact) {
    return { ...project, runs: runs.map(summarizeRunForProject) };
  }
  let latestIdx = runs.length - 1;
  let latestTs = '';
  for (let i = 0; i < runs.length; i += 1) {
    const ts = String(runs[i]?.createdAt || '');
    if (ts >= latestTs) {
      latestTs = ts;
      latestIdx = i;
    }
  }
  return {
    ...project,
    runs: runs.map((run, idx) => (idx === latestIdx ? run : summarizeRunForProject(run))),
  };
}
