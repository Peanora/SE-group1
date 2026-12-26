import { missingSource, referencedEvidencePaths } from './referenced-evidence.mjs';
import { classifyFailureAttribution, failureKey as stableFailureKey } from './supervisor-recovery.mjs';
import { evaluateReworkCircuitBreaker } from './topology-router.mjs';
import {queueFollowUpWave} from './follow-up-waves.mjs';
import { checkSpecAttempt, formatSpecCoverageDetail } from '../spec/coverage-repair.mjs';
import { buildRepositoryProfile, resolvePreparationPolicy } from './repository-profile.mjs';
import { assessAutoMilestonePolicy } from './auto-milestone.mjs';
import { automaticRepository, directRepair, hasVerificationChoice, investigateFailure, superviseDelivery, optionalStages, pendingFrom } from './director.mjs';
import { randomUUID } from 'node:crypto';
import { inspectLocalGitRepo } from '../../runtime/git-worktree.mjs';
import { SSE_EVENT_TYPES, createDefaultWorkflowGraphDraft, createSingleDevMvpWorkflowGraphDraft } from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { createPipelineTracer, digestText } from '../context.mjs';
import { assertCurrentNodeEvidence, NODE_EVIDENCE_VERSION } from './node-evidence.mjs';
import { createContextTelemetry, estimateMessagesTokens, estimateTokens } from '../context-budget.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { buildDeliverySummary } from '../reports.mjs';
import { normalizeWorkflowGraphDraft, validateWorkflowGraph } from '../workflow-validator.mjs';
import { executeBrownfieldNode, designSnapshot } from './brownfield-nodes.mjs';
import { catalogPath } from './referenced-evidence.mjs';
import { recomputeRuntimeTopology } from './topology-router.mjs';
import { draftForRepository } from './repository-defaults.mjs';
import { bootstrapUnity } from '../../runtime/unity-bootstrap.mjs';
import { bootstrapUnreal } from '../../runtime/unreal-adapter.mjs';
import { recordWaveRecovery, collectUniqueReviewBlockers, continuous, designEvidenceKey, mcpCompileErrors, recoveryDecision, recordRecovery, testOutput } from './supervisor-recovery.mjs';
import { resolveScheduledLayers, runWorkflowSchedule } from './scheduler.mjs';

const BROWNFIELD_RETRY_GRANT_TOKENS = 4_000_000;

function buildBrownfieldTelemetryEntry(opts, estimatedInputTokens) {
  const first = Array.isArray(opts?.messages) ? opts.messages[0] : null;
  const prefixText = first?.role === 'system' && first.content ? String(first.content) : '';
  const purpose = opts?.purpose || 'brownfield_chat';
  return {
    purpose,
    estimatedInputTokens,
    compacted: Boolean(opts?._compacted),
    sharded: /_shard_\d+$/u.test(purpose),
    systemPrefixHash: prefixText ? digestText(prefixText) : null,
    systemPrefixTokens: prefixText ? estimateTokens(prefixText) : 0,
  };
}

function receiptUsageFields(receipt) {
  return {
    native: receipt?.executor === 'native' || receipt?.transport === 'codex-app-server',
    peakContextTokens: receipt?.peakContextTokens,
    actualInputTokens: receipt?.inputTokens ?? null,
    cachedInputTokens: receipt?.cachedInputTokens ?? null,
  };
}

function scopedModel(ctx,role,scope,task){
  if(Array.isArray(task)) return ctx.guardedResolveLlm(role,{...scope,evidencePaths:task});
  const routing=task ? {taskId:task.id || task.taskId,owner:task.owner,capability:task.capability,writePaths:task.writePaths} : {};
  const model=ctx.guardedResolveLlm(role,{...scope,...routing});
  if(role==='coding' && ctx.run.dispatchPolicy==='supervisor-v1' && model.nativeAgent) return {...model,reuseSession:true};
  return model;
}
function createBrownfieldGuardedResolver(resolveLlm, contextTelemetry, maxTotalInputTokens, observed) {
  return (role, scope) => {
    const base = resolveLlm(role, scope);
    return {
      ...base,
      async chat(opts) {
        const estimatedInputTokens = estimateMessagesTokens(opts?.messages, opts?.tools);
        const reservation = contextTelemetry.reserveInputBudget(estimatedInputTokens, maxTotalInputTokens);
        const baseEntry = buildBrownfieldTelemetryEntry(opts, estimatedInputTokens);
        try {
          const result = await base.chat(opts);
          if (result?.receipt) observed.push(result.receipt);
          contextTelemetry.settleReservation(reservation, { ...baseEntry, ...receiptUsageFields(result?.receipt) });
          return result;
        } catch (err) {
          if (err?.receipt) observed.push(err.receipt);
          contextTelemetry.releaseReservation(reservation, err?.receipt ? { ...baseEntry, ...receiptUsageFields(err.receipt) } : null);
          throw err;
        }
      },
    };
  };
}

export function orderedNodeIds(draft) {
  return resolveScheduledLayers(draft).orderedIds;
}

function sliceLayersFromNode(layers, startFromNodeId) {
  if (!startFromNodeId) return layers;
  const flat = layers.flat();
  const idx = flat.indexOf(startFromNodeId);
  if (idx <= 0) return layers;
  const remaining = new Set(flat.slice(idx));
  return layers.map(layer => layer.filter(id => remaining.has(id))).filter(layer => layer.length > 0);
}

async function handleBrownfieldRunError(engine, projectId, runId, tracer, error, contextTelemetry = null) {
  const msg = error?.message || String(error);
  const telSnapshot = contextTelemetry?.snapshot?.() ?? null;
  await engine.persistRun(projectId, runId, r => {
    r.status = 'failed';
    if (telSnapshot) r.contextTelemetry = telSnapshot;
    const summary = buildDeliverySummary({
      status: 'failed',
      phase: r.currentNodeId || 'coding',
      error: msg,
      errorCode: error?.code ?? null,
      executionMode: 'brownfield',
      spec: r.spec ?? null,
      nodeTraces: tracer.snapshot(),
      artifacts: tracer.listArtifacts(),
      brownfieldState: r.brownfieldState ?? null,
      gitBranch: r.gitBranch || null,
      usage: r.automaticDelivery?.usage ?? null,
      contextTelemetry: telSnapshot ?? r.contextTelemetry ?? null,
    });
    const { markdown: summaryMd, ...summaryData } = summary;
    r.deliverySummary = summaryData;
    tracer.registerArtifact({ nodeId: 'release', name: 'DELIVERY-SUMMARY.md', title: '交付总览报告（1+3 主入口）', stageId: 'export', kind: 'markdown', tier: 'summary', content: summaryMd });
    r.nodeTraces = tracer.snapshot();
    r.artifacts = tracer.listArtifacts();
    r.automaticDelivery = {
      ...(r.automaticDelivery || {}),
      engine: 'agentic',
      executionMode: 'brownfield',
      status: 'failed',
      error: msg,
      ...(error?.faultOwner ? {faultOwner:error.faultOwner,errorCode:error.code} : {}),
    };
  });
  engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'failed', message: msg } });
  return engine.store.getRun(projectId, runId).run;
}

function engineHookOptions(ctx) {
  const { engine, runId } = ctx;
  return {
    memoryStore: engine.memoryStore || null,
    commandTrustStore: engine.commandTrustStore || null,
    mcpStore: engine.mcpStore || null,
    unityHotRunner: engine.unityHotRunnerForRun?.(runId),
    buildWindowsPlayer: engine.buildWindowsPlayer || undefined,
    runRepoVerify: engine.runRepoVerify || null,
    inspectWorktree: engine.inspectWorktree || null,
  };
}

function nodeOptions(ctx, nodeId) {
  const candidate = nodeId === 'review' ? ctx.state.brownfield : null;
  const scope = {
    nodeId,
    repoPath: candidate?.worktreePath || ctx.graph.targetRepoPath,
    commit: candidate?.headCommitSha || ctx.graph.sourceCommit,
    ...(nodeId === 'design_review' ? { requestedSources: requestedSources(ctx.state.designReview,ctx.state.evidenceMounts) } : {}),
  };
  return {
    projectId: ctx.projectId, runId: ctx.runId, project: ctx.project, run: ctx.run, graph: ctx.graph,
    state: ctx.state, requirements: ctx.requirements, startFromNodeId: ctx.startFromNodeId, humanFeedback: ctx.humanFeedback,
    polishReworkAvailable: nodeId === 'review' && polishReworkAvailable(ctx),
    reworkFeedbackByNode: ctx.reworkFeedbackByNode || null,
    tracer: ctx.tracer, ac: ctx.ac, receipts: ctx.receipts, store: ctx.engine.store, emitSse: ctx.engine.emitSse,
    resolveDiagnosticReview: head => ctx.guardedResolveLlm('review', {
      nodeId:'review', repoPath:ctx.state.brownfield.worktreePath, commit:head,
    }),
    resolveSupervisor: head => ctx.guardedResolveLlm('planning', {
      nodeId:'planning', repoPath:ctx.graph.targetRepoPath, commit:head || ctx.graph.sourceCommit,
    }),
    pausing:()=>ctx.engine.pauseRequested.has(ctx.runId),
    pauseTeam:()=>{ throw Object.assign(Error('主管已暂停派单，已完成任务已保存。'),{code:'team_paused'}); },
    requestedSources: scope.requestedSources, supplement:ctx.supplement,
    resolveLlm: (role, task) => scopedModel(ctx,role,scope,task), contextTelemetry: ctx.contextTelemetry, worktreesRoot: ctx.engine.worktreesRoot,
    ...engineHookOptions(ctx),
    saveMeetingDraft: () => ctx.syncNow('running', 'meeting'),
    saveCodingProgress: () => ctx.syncNow('running', 'coding'),
    saveTestPlan: () => ctx.syncNow('running', 'api_test'),
  };
}

function recordNodeAttemptFailure(ctx, { attemptId, nodeId, attemptNo, attemptStartedAt, t0 }, error) {
  ctx.lastFailedNodeId = nodeId;
  const status = error.code === 'team_paused' ? 'paused' : ctx.ac.signal.aborted ? 'stopped' : 'failed';
  const summary = status === 'stopped' ? '执行已中断。' : (error?.message || String(error));
  if (ctx.tracer.snapshot()[nodeId]?.status !== 'failed') ctx.tracer.finishNode(nodeId, { status, summary });
  ctx.engine.store.recordNodeAttempt?.(ctx.runId, {
    id: attemptId, nodeId, attemptNo, status, startedAt: attemptStartedAt,
    finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, summary,
  });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status, summary } });
}

async function executeNodeAttempt(ctx, nodeId, cfg) {
  const attemptStartedAt = new Date().toISOString();
  const attemptId = `att-${randomUUID().slice(0, 8)}`;
  const t0 = Date.now();
  const attemptNo = (ctx.tracer.snapshot()[nodeId]?.attempt || 0) + 1;
  ctx.engine.store.recordNodeAttempt?.(ctx.runId, { id: attemptId, nodeId, attemptNo, status: 'running', startedAt: attemptStartedAt });
  ctx.tracer.startNode(nodeId, { attempt: attemptNo });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'running', title: cfg.title } });
  try {
    await ctx.syncNow('running', nodeId);
    ctx.ac.signal.throwIfAborted();
    await executeBrownfieldNode(nodeId, cfg, nodeOptions(ctx, nodeId));
    assertCurrentNodeEvidence(ctx, nodeId);
    ctx.ac.signal.throwIfAborted();
  } catch (error) {
    recordNodeAttemptFailure(ctx, { attemptId, nodeId, attemptNo, attemptStartedAt, t0 }, error);
    throw error;
  }
  const trace = ctx.tracer.snapshot()[nodeId];
  const summary = trace?.summary || '';
  if (ctx.reworkFeedbackByNode?.[nodeId]) delete ctx.reworkFeedbackByNode[nodeId];
  if (ctx.state.pendingRecovery?.target === nodeId) delete ctx.state.pendingRecovery;
  ctx.engine.store.recordNodeAttempt?.(ctx.runId, { id: attemptId, nodeId, attemptNo, status: 'passed', startedAt: attemptStartedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, summary });
  return trace;
}

async function waitForDecision(ctx, nodeId, summary, title) {
  await ctx.syncNow('awaiting_human', nodeId, r => {
    r.controlMetrics = {
      ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
      humanGates: (r.controlMetrics?.humanGates || 0) + 1,
    };
    r.pauseRequested = false;
    r.pendingHumanNodeId = nodeId;
  });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'passed', summary } });
  ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'awaiting_human', pendingNodeId: nodeId, message: `节点「${title}」已完成，等待人工确认或提出修订意见。` } });
  ctx.terminalResult = ctx.engine.store.getRun(ctx.projectId, ctx.runId).run;
  return ctx;
}

function createBrownfieldNodeHandlers(nodeById) {
  const handlers = new Map();
  for (const [nodeId, cfg] of nodeById.entries()) {
    handlers.set(nodeId, {
      id: nodeId,
      shouldRun(ctx) {
        if (cfg.enabled === false) return false;
        const existingTrace = ctx.tracer.snapshot()[nodeId];
        return !(!ctx.startFromNodeId && existingTrace?.status === 'passed' && nodeId !== 'intake');
      },
      async onSkip(ctx) {
        if (cfg.enabled === false) {
          ctx.tracer.finishNode(nodeId, { status: 'skipped', summary: '当前工作流未启用此节点。' });
          ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'skipped' } });
          await ctx.syncNow('running', nodeId);
        }
        return ctx;
      },
      async run(ctx) {
        const trace = await executeNodeAttempt(ctx, nodeId, cfg);
        const summary = trace?.summary || '';
        const needsHuman = Boolean(cfg.requireHumanApproval || cfg.kind === 'human_gate' || trace?.meetingAudit?.blockers?.length);
        if (needsHuman) return waitForDecision(ctx, nodeId, summary, cfg.title);
        await ctx.syncNow('running', nodeId);
        ctx.engine.emitSse({ projectId: ctx.projectId, runId: ctx.runId, nodeId, eventType: SSE_EVENT_TYPES.NODE_STATUS, data: { status: 'passed', summary } });
        return ctx;
      },
    });
  }
  return handlers;
}

function createBrownfieldSync(engine, { projectId, runId, state, receipts, tracer, contextTelemetry }) {
  return async (statusOverride = null, currentNodeId = null, extraMutate = null) => {
    await engine.persistRun(projectId, runId, r => {
      if (statusOverride) r.status = statusOverride;
      if (currentNodeId !== null) r.currentNodeId = currentNodeId;
      if (state.team) {
        r.tasks = state.team.tasks;
        r.taskStatuses = state.team.statuses;
        r.topologyDecision = state.topologyDecision;
      }
      r.nodeTraces = tracer.snapshot();
      r.artifacts = tracer.listArtifacts();
      r.contextTelemetry = contextTelemetry.snapshot();
      r.blockedMilestone = state.blockedMilestone;
      r.taskDifficulty = state.taskDifficulty;
      r.brownfieldState = {
        ...state,
        receipts: [...receipts],
        tokenBudgetLedger: contextTelemetry.exportLedgerState(receipts.length),
      };
      if(state.directorRounds) r.autoReworkCount=(state.directorRoundOffset || 0)+state.directorRounds.postCoding;
      if (!r.controlMetrics) r.controlMetrics = { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 };
      if (typeof extraMutate === 'function') extraMutate(r);
      r.automaticDelivery = {
        ...(r.automaticDelivery || {}),
        engine: 'agentic', executionMode: 'brownfield', status: r.status, phase: r.currentNodeId || r.status,
        error: null,
        usage: summarizeReceipts(receipts), updatedAt: new Date().toISOString(),
      };
    });
  };
}

function handleBrownfieldPause(engine, { projectId, runId, syncNow }) {
  return async (current, nodeId) => {
    current.ac.signal.throwIfAborted();
    if (!engine.pauseRequested.has(runId)) return true;
    await syncNow('paused', nodeId, r => {
      const alreadyCounted = Boolean(r.pauseRequested);
      r.pauseRequested = false;
      if (!alreadyCounted) {
        r.controlMetrics = {
          ...(r.controlMetrics || { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 }),
          pauses: (r.controlMetrics?.pauses || 0) + 1,
        };
      }
    });
    engine.pauseRequested.delete(runId);
    engine.emitSse({ projectId, runId, nodeId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'paused', message: `已在节点 ${nodeId} 前安全暂停，可随时恢复执行。` } });
    current.terminalResult = engine.store.getRun(projectId, runId).run;
    return false;
  };
}

function configuredBrownfieldInputBudget(engine, graph, run) {
  const explicit = engine.maxBrownfieldInputTokens || graph?.maxTotalInputTokens || run?.maxTotalInputTokens;
  return explicit ? Number(explicit) : 0;
}

function resolveBrownfieldTokenBudget(engine, graph, run, contextTelemetry, startFromNodeId) {
  const configured = configuredBrownfieldInputBudget(engine, graph, run);
  if (!configured) return 0;
  if (!startFromNodeId || engine.maxBrownfieldInputTokens) return configured;
  const priorUsed = contextTelemetry.snapshot()?.totalEffectiveInputTokens || 0;
  return Math.max(configured, priorUsed + BROWNFIELD_RETRY_GRANT_TOKENS);
}

function createBrownfieldTracer(run, runId, graph, requirements) {
  const evidenceScope = run.nodeEvidenceVersion
    ? { runId, graph, mode: 'brownfield', requirements, excluded:optionalStages(run) }
    : null;
  return createPipelineTracer({
    initialNodeTraces: run.nodeTraces || null,
    initialArtifacts: run.artifacts || null,
    evidenceScope,
  });
}

function initialFeedback(startFromNodeId, humanFeedback, pending) {
  // A manual review receipt belongs to this candidate, not a later coding attempt.
  if (startFromNodeId === 'review' && humanFeedback)
    return { humanFeedback: null, reworkFeedbackByNode: { review: humanFeedback } };
  return { humanFeedback, reworkFeedbackByNode: pending ? {[pending.target]:pending.feedback} : {} };
}

function initBrownfieldExecutionState(engine, { projectId, runId, project, run, startFromNodeId, humanFeedback }) {
  const graph = run.workflowGraph || createDefaultWorkflowGraphDraft({
    projectId, executionMode: 'brownfield', targetRepoPath: run.targetRepoPath, sourceCommit: run.baseCommitSha,
  });
  const nodeById = new Map(graph.nodes.map(n => [n.id, n]));
  const fullLayers = run.dispatchPolicy==='supervisor-v1' ? [] : resolveScheduledLayers(graph).layers;
  const scheduledLayers = sliceLayersFromNode(fullLayers, startFromNodeId);
  const ac = new AbortController();

  const bfState = run.brownfieldState || {};
  const pending = bfState.pendingRecovery;
  const resume = pending && !humanFeedback && startFromNodeId === pending.target &&
    pending.head === bfState.brownfield?.headCommitSha;
  if (!resume) delete bfState.pendingRecovery;
  run.brownfieldState = bfState;
  const receipts = Array.isArray(bfState.receipts) ? [...bfState.receipts] : [];
  const contextTelemetry = createContextTelemetry();
  contextTelemetry.seedFromReceipts(receipts, bfState.tokenBudgetLedger || null);
  const maxInputTokens = resolveBrownfieldTokenBudget(engine, graph, run, contextTelemetry, startFromNodeId);
  const observed = [];
  const guardedResolveLlm = createBrownfieldGuardedResolver(
    (role, scope) => engine.resolveLlm(role, run, scope), contextTelemetry, maxInputTokens, observed,
  );
  const requirements = String(project.source?.content || '').trim();
  const tracer = createBrownfieldTracer(run, runId, graph, requirements);
  const persist = createBrownfieldSync(engine, { projectId, runId, state: bfState, receipts, tracer, contextTelemetry });
  const syncNow = (...args) => {
    for (const item of observed.splice(0)) if (!receipts.includes(item)) receipts.push(item);
    return persist(...args);
  };
  if (engine.activeControllers.has(runId)) throw new HttpError(409, '此运行仍有步骤在执行。');
  const finished = Promise.withResolvers();
  engine.activeControllers.set(runId, Object.assign(ac, { finished: finished.promise }));
  engine.pauseRequested.delete(runId);
  return {
    nodeById, fullLayers, scheduledLayers, tracer, contextTelemetry, syncNow,
    ctx: {
      engine, projectId, runId, project, run, graph, state: bfState, finished, maxInputTokens, requirements,
      startFromNodeId, ...initialFeedback(startFromNodeId, humanFeedback, resume ? pending : null),
      tracer, ac, receipts, contextTelemetry, guardedResolveLlm, syncNow, terminalResult: null,
    },
  };
}

const POST_CODING_REWORK_NODES = new Set(['api_test', 'e2e_test', 'review']);
const NON_RETRYABLE_REWORK_ERROR_RE = /监督器拦截编码提交|model unavailable|token budget|input budget|预算|unauthorized|api key|ENOSPC/iu;
const RETRYABLE_CODING_ERROR_RE = /runtime-proof|未产生任何文件变更|只检测到注释或空白变更/u;

function polishReworkAvailable(ctx) {
  const max = ctx.state.onboarding?.manifest?.visualPolish?.maxPasses || 3;
  return (ctx.reworkCounts?.postCoding || 0) < Math.min(5, max, resolveAutoReworkBudgets(ctx).postCoding);
}

function defaultReworkRounds(ctx) {
  const ceiling=ctx.run?.dispatchPolicy==='supervisor-v1'||continuous(ctx)?8:4;
  return Number.isInteger(ctx.run?.maxAutoReworkRounds)
    ? Math.max(0, Math.min(ceiling, ctx.run.maxAutoReworkRounds))
    : Math.max(0, Math.min(ceiling, Number(ctx.graph?.maxReworkRounds ?? 3) - 1));
}

export function resolveAutoReworkBudgets(ctx) {
  if (ctx.run?.enableAutoRework === false || ctx.graph.failFast) return { preCoding: 0, postCoding: 0 };
  const polish = ctx.state?.onboarding?.manifest?.visualPolish;
  if (!polish?.enabled && ctx.graph.maxReworkRounds === 1) return { preCoding: 0, postCoding: 0 };
  const postCoding = defaultReworkRounds(ctx);
  const preCoding = postCoding > 0 ? Math.max(1, Math.min(2, postCoding)) : 0;
  if(fixedBudget(ctx.run)) return {preCoding,postCoding};
  return { preCoding, postCoding: polish?.enabled ? Math.min(5, Math.max(postCoding, polish.maxPasses || 3)) : postCoding };
}

function isNonRetryableReworkError(error) {
  if (!error) return false;
  if (
    error.name === 'AbortError'
    || error.code === 'worker_supervision_blocked'
    || ['team_paused','platform_evidence_gap'].includes(error.code)
    || error.code === 'review_candidate_changed'
    || error.code === 'mcp_host_unavailable'
  ) return true;
  if (error.faultOwner) return error.faultOwner!=='candidate';
  return NON_RETRYABLE_REWORK_ERROR_RE.test(String(error.message || error));
}

const NON_RETRYABLE_TEST_ERROR_CODES = new Set(['missing_verify_command', 'unsupported_verify_command']);

function apiFaultOwner(ctx,error) { return error?.faultOwner ?? ctx.state.brownfield?.testResult?.faultOwner; }

function isHostOnlyApiTestFailure(ctx, failedNodeId,error) {
  if (failedNodeId !== 'api_test') return false;
  const owner=apiFaultOwner(ctx,error);
  if (owner) return owner!=='candidate';
  if (NON_RETRYABLE_TEST_ERROR_CODES.has(ctx.state.brownfield?.testResult?.errorCode)) return true;
  if (ctx.state.brownfield?.testResult?.ok === false) return false;
  const mcpFailed = (ctx.state.mcpVerification?.results || []).filter(r => r && !r.ok);
  if (continuous(ctx) && mcpFailed.some(r=>/Unity 编辑器正在编译或重载域/u.test(r.summary))) return false;
  return mcpFailed.length > 0 && mcpFailed.every(r => r.failureKind === 'host_unavailable');
}

export function requestedSources(dr,mounts) {
  const paths = (dr?.blockingFindings || []).map(missingSource).filter(file => file !== null);
  return [...new Set([...paths.filter(p=>catalogPath(p,mounts)),...referencedEvidencePaths({extra:paths.filter(p=>p.length<=240 && !p.split('/').some(part=>!part || part.startsWith('.')))})])].sort().slice(0,6);
}

export function classifyDesignFindings(dr,state={}) {
  const out={specDefects:[],planningDefects:[],qaCoverageDefects:[],snapshotGaps:[]};
  for (const f of dr?.blockingFindings || []) {
    if (missingSource(f)!==null) out.snapshotGaps.push(f);
    else if (needsSpec(f,state.spec)) out.specDefects.push(f);
    else if (['channel_unsatisfiable','req_matrix_missing','nfr_matrix_missing','qa_coverage'].includes(f.code) ||
      f.target==='testPlan.testMatrix') out.qaCoverageDefects.push(f);
    else out.planningDefects.push(f);
  }
  return out;
}

function humanFrozen(state) {
  return state.specFrozen || state.spec?.humanFrozen || state.spec?.frozenBy==='human';
}

function needsSpec(f,spec) {
  const code = /^DR-P/u.test(f.id) ? f.id : f.code;
  if (/^spec(?:[.[]|$)/u.test(f.target) || /^DR-P0[1-7]$/u.test(code)) return true;
  return code === 'DR-P10' && !spec?.presentationSpec?.scenarios?.some(s=>s.core!==false && s.milestone==='M1');
}

export function resolveDesignReviewReworkTarget(dr, scheduledSet, state={}) {
  const groups=classifyDesignFindings(dr,state);
  if (groups.specDefects.length) return scheduledSet.has('spec') && !humanFrozen(state) ? 'spec' : null;
  if (!groups.planningDefects.length && (groups.snapshotGaps.length || groups.qaCoverageDefects.length || dr?.incomplete))
    return scheduledSet.has('design_review') ? 'design_review' : null;
  if (scheduledSet.has('planning')) return 'planning';
  return scheduledSet.has('design_review') ? 'design_review' : null;
}

function resolvePreCodingReworkTarget(ctx, failedNodeId, scheduledSet, error) {
  if (failedNodeId === 'spec') {
    const gap = error?.code === 'missing_node_evidence' || (ctx.state.requirementCoverage?.uncoveredCount || 0) > 0;
    return gap && scheduledSet.has('spec') ? 'spec' : null;
  }
  if (failedNodeId === 'planning') {
    const retryable = error?.code === 'missing_node_evidence' || ['empty_repository_write_scope','planning_contract_error'].includes(error?.code);
    return retryable && scheduledSet.has('planning') ? 'planning' : null;
  }
  if (failedNodeId === 'design_review') {
    return resolveDesignReviewReworkTarget(ctx.state.designReview, scheduledSet, ctx.state);
  }
  return null;
}

function isRollbackVerificationOnly(ctx, failedNodeId) {
  return failedNodeId === 'api_test' && ctx.startFromNodeId === 'api_test' && Boolean(ctx.run?.lastRollback);
}

export function reviewRetryTarget(review) {
  if (review?.routing === 'reverify_same_candidate' || review?.verdict === 'incomplete') return 'review';
  return review?.routing === 'rework_code' ? 'coding' : null;
}

function isRetryableCodingError(error) {
  return error?.code === 'milestone_blocked' || RETRYABLE_CODING_ERROR_RE.test(String(error?.message || error));
}

function isCandidateReleaseFailure(ctx, failedNodeId, error) {
  if (failedNodeId !== 'release' || !ctx.state.brownfield?.worktreePath) return false;
  return error?.faultOwner === 'candidate' || error?.code === 'runtime_proof_failed';
}

function resolvePostCodingReworkPlan(ctx, failedNodeId, enabledSet, error, budget) {
  const target = failedNodeId === 'review' ? reviewRetryTarget(ctx.state.review) : 'coding';
  if (!target) return null;
  if (target === 'review') {
    return enabledSet.has('review') ? { phase: 'post_coding', targetNodeId: 'review', maxRounds: budget } : null;
  }
  if (!enabledSet.has('coding') || isRollbackVerificationOnly(ctx, failedNodeId)) return null;
  if (failedNodeId === 'coding') {
    return isRetryableCodingError(error) ? { phase: 'post_coding', targetNodeId: 'coding', maxRounds: budget } : null;
  }
  if (isCandidateReleaseFailure(ctx, failedNodeId, error)) {
    return { phase: 'post_coding', targetNodeId: 'coding', maxRounds: budget };
  }
  if (!POST_CODING_REWORK_NODES.has(failedNodeId) || !ctx.state.brownfield?.worktreePath) return null;
  if (isHostOnlyApiTestFailure(ctx, failedNodeId,error)) return null;
  return { phase: 'post_coding', targetNodeId: 'coding', maxRounds: budget };
}

export function snapshotReworkPlan(ctx, failedNodeId, enabledSet, counts, budgets) {
  if (failedNodeId !== 'design_review') return null;
  const review = ctx.state.designReview;
  if (!review?.blockingFindings?.some(f=>missingSource(f)!==null)) return null;
  const sources = requestedSources(review,ctx.state.evidenceMounts);
  const commit = ctx.graph.sourceCommit;
  const seen = ctx.requestedEvidence ??= new Set();
  const key = file=>commit+'|'+file+'|'+ctx.state.snapshotHashes?.[file];
  if (!sources.length || !enabledSet.has('design_review') || (counts.snapshotExpansion || 0) >= budgets.preCoding ||
      sources.every(file => seen.has(key(file)))) {
    throw Object.assign(Error('平台证据缺口：同版本快照补证后仍缺少可核实的源码，停止重复派工。请检查文件或读取范围：'+sources.join(', ')),
      {code:'platform_evidence_gap'});
  }
  for (const file of sources) seen.add(key(file));
  return {phase:'pre_coding',targetNodeId:'design_review',maxRounds:budgets.preCoding,
    bucket:'snapshotExpansion',rootCause:'snapshot_required',snapshotCommit:commit,requestedSources:sources};
}

function reviewAttemptKey(ctx,target,bucket) {
  const key=designEvidenceKey(ctx.state,ctx.graph.sourceCommit,target);
  if (!key) return null;
  const {spec,evidence,matrix}=ctx.state.reviewInputs || {};
  return [key,spec,evidence,bucket==='qaRepair' ? matrix : ''].join('|');
}

function planBeforeCoding(ctx, failedNodeId, preTarget, counts, budgets) {
  if (failedNodeId === 'spec') checkSpecAttempt(ctx.specAttempts ??= new Set(), ctx.state.requirementCoverage);
  const bucket = {spec:'specRework',planning:'planningRework',design_review:'qaRepair'}[preTarget];
  if ((counts[bucket] || 0) >= budgets.preCoding) return null;
  const evidenceKey = failedNodeId==='design_review' ? reviewAttemptKey(ctx,preTarget,bucket) : null;
  if (evidenceKey) {
    const attempts = ctx.designAttempts ??= new Set();
    if (attempts.has(evidenceKey)) {
      throw Error('设计任务和阻塞根因均未变化，停止重复派工。' + formatDesignReviewDetail(ctx.state.designReview));
    }
    attempts.add(evidenceKey);
  }
  return { phase: 'pre_coding', targetNodeId: preTarget, bucket, maxRounds: budgets.preCoding, evidenceKey };
}

async function expandReview(ctx,enabled,counts,budgets,target) {
  const groups=classifyDesignFindings(ctx.state.designReview,ctx.state);
  const pure=!groups.qaCoverageDefects.length && target==='design_review';
  try {
    const plan=snapshotReworkPlan(ctx,'design_review',enabled,counts,budgets);
    if (!plan) return null;
    const rounds={...ctx.state.snapshotRounds};
    for (const file of plan.requestedSources) rounds[file]=(rounds[file] || 0)+1;
    const snapshot=await designSnapshot({...ctx,state:{...ctx.state,snapshotRounds:rounds},requestedSources:plan.requestedSources},ctx.loadSnapshot);
    const {files,evidenceHash}=JSON.parse(snapshot);
    if (!files.some(f=>plan.requestedSources.includes(f.path) && ctx.state.snapshotHashes?.[f.path]!==f.evidenceHash))
      throw Object.assign(Error('快照证据未变化：'+plan.requestedSources.join(', ')),{code:'platform_evidence_gap'});
    ctx.state.snapshotRounds=rounds;
    ctx.supplement=snapshot;
    plan.evidenceHash=evidenceHash;
    if (pure) return plan;
    counts.snapshotExpansion=(counts.snapshotExpansion || 0)+1;
  } catch (error) {
    if (pure || error.code!=='platform_evidence_gap') throw error;
    ctx.state.snapshotGap=error.message;
  }
  return null;
}

function blockedDesign(state) {
  if (humanFrozen(state) && classifyDesignFindings(state.designReview,state).specDefects.length)
    state.designDecision={code:'spec_decision_required',reason:'规格已冻结，需确认修改权限。'};
  return null;
}

function guardPlanningContract(ctx,error) {
  if (error?.code!=='planning_contract_error') return;
  const seen=ctx.contractAttempts ??= new Set();
  if (seen.has(error.message)) throw error;
  seen.add(error.message);
}

export async function resolveAutoReworkPlan(ctx, failedNodeId, fullLayers, error, counts, budgets) {
  if (!failedNodeId || ctx.ac.signal.aborted || ctx.terminalResult || isNonRetryableReworkError(error)) return null;
  const enabledSet = new Set(fullLayers.flat());
  const preTarget = resolvePreCodingReworkTarget(ctx, failedNodeId, enabledSet, error);
  if (failedNodeId==='design_review') {
    if (!preTarget) return blockedDesign(ctx.state);
    ctx.supplement=null;
    const supplement=await expandReview(ctx,enabledSet,counts,budgets,preTarget);
    if (supplement) return supplement;
  }
  if (preTarget) {
    guardPlanningContract(ctx,error);
    return planBeforeCoding(ctx, failedNodeId, preTarget, counts, budgets);
  }
  budgets.postCoding = resolveAutoReworkBudgets(ctx).postCoding;
  if (!budgets.postCoding || ((ctx.state.directorRoundOffset != null || !continuous(ctx)) && counts.postCoding >= budgets.postCoding)) return null;
  return resolvePostCodingReworkPlan(ctx, failedNodeId, enabledSet, error, budgets.postCoding);
}

function formatDesignReviewDetail(dr) {
  if (!dr) return '';
  const findings = Array.isArray(dr.blockingFindings) ? dr.blockingFindings : [];
  if (findings.length) {
    const lines = findings.slice(0, 8).map(f => `- [${f.id || 'DRF'}] ${f.title || ''}（目标：${f.target || 'planning'}）：${f.detail || f.message || ''}`);
    return `\n设计评审阻塞项：\n${lines.join('\n')}`;
  }
  const failedChecks = (dr.checklist || []).filter(c => c.status === 'fail');
  if (!failedChecks.length) return '';
  return `\n未通过检查项：\n${failedChecks.slice(0, 6).map(c => `- [${c.id}] ${c.item}：${c.evidence}`).join('\n')}`;
}

function formatReviewBlockingDetail(review) {
  if (!review) return '';
  const unique = collectUniqueReviewBlockers(review);
  if (!unique.length) {
    const seatSummary = (review.seats || []).map(s => s?.summary).filter(Boolean).join('；');
    return seatSummary ? `\n独立审查摘要：${seatSummary.slice(0, 800)}` : '';
  }
  const lines = unique.slice(0, 8).map(i =>
    `- [${i.evidence?.path || i.target || i.category || 'review'}] ${i.title || '阻塞问题'}：${i.detail || i.symptom || i.rootCause || ''}`);
  return `\n独立审查阻塞项：\n${lines.join('\n')}`;
}

function formatBehaviorFailure(spec,result,idx) {
  const clip=value=>JSON.stringify(value)?.slice(0,300);
  const name=spec.name || result.id || result.name || idx;
  const expected=spec.error ? {error:spec.error} : spec.expected;
  const outcome=Object.hasOwn(result,'actual') ? 'actual='+clip(result.actual)
    : clip(result.error || result.detail || result.reason || 'failed');
  return '- '+String(spec.file || '').slice(0,240)+' '+String(name).slice(0,120)+
    ' args='+clip(spec.args)+' expected='+clip(expected)+' '+outcome;
}

function failedBehaviorCases(test, cases) {
  const lines=[];

  for(const [idx,result] of (test?.candidate ?? test?.cases ?? []).entries()) {
    if(result?.passed!==false) continue;
    const spec=cases?.[idx] ?? result;
    lines.push(formatBehaviorFailure(spec,result,idx));
    if(lines.length===6) break;
  }
  return lines;
}

function appendProofFailures(ctx, bf, parts) {
  if (bf.supplementTest && !bf.supplementTest.ok) parts.push('独立补充测试失败：'+bf.supplementTest.candidateOutput.slice(-2000));
  const proof = ctx.state.browserProof;
  if (proof && !proof.ok) parts.push('浏览器补证失败：'+(proof.failures || []).map(f => f.message).join('；'));
  if (bf.runtimeProof?.status === 'failed' && bf.runtimeProof.blockers?.length) {
    parts.push('\n端到端运行态证明失败：' + bf.runtimeProof.blockers.join('；'));
  }
}

export function formatApiTestDetail(ctx) {
  const bf = ctx.state.brownfield || {};
  const parts = [];
  if (bf.testResult) {
    const out = testOutput(bf.testResult);
    if (out) parts.push(`\n测试输出：\n${out}`);
  }
  appendProofFailures(ctx, bf, parts);
  const failedCases = failedBehaviorCases(bf.independentTest,ctx.state.behaviorPlan?.cases);
  if (failedCases.length) {
    parts.push(`\n独立行为测试失败项：\n${failedCases.join('\n')}`);
  }
  const mcpFailed = (ctx.state.mcpVerification?.results || []).filter(r => r && !r.ok);
  if (mcpFailed.length) {
    const errors = mcpCompileErrors(ctx.state);
    if (errors) parts.push(errors);
    parts.push(`\nMCP 外部验收失败项：\n${mcpFailed.slice(0, 6).map(r => `- ${r.id}: ${r.summary || ''}`).join('\n')}`);
  }
  return parts.join('');
}

function reworkMessage(error) {
  const msg = String(error?.message || error || '未知验证失败');
  return msg.startsWith('runtime-proof ') ? msg : msg.slice(0,1200);
}

function buildAutoReworkFeedback(ctx, failedNodeId, targetNodeId, error, round) {
  let detail = '';
  if (failedNodeId === 'design_review') detail = formatDesignReviewDetail(ctx.state.designReview);
  else if (failedNodeId === 'spec') detail = formatSpecCoverageDetail(ctx.state.requirementCoverage);
  else if (failedNodeId === 'api_test' || (failedNodeId === 'coding' && error?.code === 'milestone_blocked')) detail = formatApiTestDetail(ctx);
  else if (failedNodeId === 'e2e_test' && ctx.state.browserE2e?.failures?.length) {
    detail = `\n浏览器失败项：${ctx.state.browserE2e.failures.map(f => f.message).join('；')}`;
  } else if (failedNodeId === 'review') detail = formatReviewBlockingDetail(ctx.state.review);
  const msg = reworkMessage(error);
  const actionHint = targetNodeId === 'coding'
    ? '请在当前工作区直接定点修复上述问题并确保测试全部通过。'
    : '请严格针对上述阻塞项修订本阶段产物，避免重复已发现问题。';
  return `第 ${round} 轮自动返工诊断（触发节点：${failedNodeId}）：${msg}${detail}\n${actionHint}`;
}

function evaluateReworkTopology(ctx, { sameFailureCount, verificationFailures, remainingReworks }) {
  const mode = (ctx.state.topologyDecision && ctx.state.topologyDecision.mode) || 'single_agent';
  const snap = ctx.contextTelemetry ? ctx.contextTelemetry.snapshot() : null;
  const usedTokens = snap ? (snap.totalActualInputTokens || 0) : 0;
  const maxTokens = Number(ctx.maxInputTokens || ctx.graph?.maxTotalInputTokens || ctx.run?.maxTotalInputTokens || 0);
  const remainingRatio = maxTokens > 0 ? Math.max(0, (maxTokens - usedTokens) / maxTokens) : 1;
  const decision = recomputeRuntimeTopology({
    currentMode: mode,
    metrics: { sameFailureCount, verificationFailures },
    budget: { remainingRatio, remainingCalls: remainingReworks },
    maxDevelopers: Number(ctx.graph?.maxDevelopers || 2),
  });
  ctx.state.topologyDecision = decision;
  ctx.run.topologyDecision = decision;
  ctx.state.topologyHistory = [...(ctx.state.topologyHistory || []), {
    ...decision,
    sameFailureCount,
    verificationFailures,
    remainingRatio: Math.round(remainingRatio * 1000) / 1000,
    at: new Date().toISOString(),
  }];
  return decision;
}

function reworkCause(plan, error, topologyDecision) {
  if (plan.rootCause) return plan.rootCause;
  if (plan.phase === 'post_coding') return topologyDecision?.rootCause || 'code_defect';
  return error?.code || (plan.targetNodeId === 'design_review' ? 'review_evidence' : 'design_revision');
}

function buildReworkHistoryEntry(plan, failedNodeId, error, round, topologyDecision) {
  return {
    phase: plan.phase, bucket:plan.bucket,
    round,
    failedNodeId,
    targetNodeId: plan.targetNodeId,
    reason: String(error?.message || '').slice(0, 400),
    topologyMode: topologyDecision?.mode || null,
    topologyAction: topologyDecision?.action || 'continue',
    rootCause: reworkCause(plan, error, topologyDecision),
    ...(plan.evidenceKey ? { evidenceKey: plan.evidenceKey } : {}),
    ...(plan.requestedSources ? { requestedSources: plan.requestedSources, snapshotCommit: plan.snapshotCommit, evidenceHash:plan.evidenceHash } : {}),
    at: new Date().toISOString(),
  };
}

function recordAutoReworkTransition(ctx, plan, failedNodeId, error, round, topologyDecision = null) {
  const diagNote = topologyDecision?.action === 'add_readonly_diagnostician'
    ? '\n【主管诊断指令】同一错误已连续复现，请先定位根因再修改代码，不要重复上一轮相同改动。'
    : '';
  const feedback = `${buildAutoReworkFeedback(ctx, failedNodeId, plan.targetNodeId, error, round)}${diagNote}\n${plan.instruction || ''}`.trimEnd();
  ctx.state.reworkHistory = [...(ctx.state.reworkHistory || []), buildReworkHistoryEntry(plan, failedNodeId, error, round, topologyDecision)];
  if (plan.phase === 'pre_coding') {
    ctx.run.designReworkCount = ctx.reworkCounts.preCoding;
    const {specRework=0,planningRework=0,qaRepair=0,snapshotExpansion=0}=ctx.reworkCounts;
    ctx.state.preCodingRounds={specRework,planningRework,qaRepair,snapshotExpansion};
  }
  else ctx.run.autoReworkCount = (ctx.state.directorRoundOffset || 0) + round;
  ctx.reworkFeedbackByNode = { ...(ctx.reworkFeedbackByNode || {}), [plan.targetNodeId]: feedback };
  ctx.startFromNodeId = plan.targetNodeId;
  ctx.tracer.log(
    plan.targetNodeId,
    'warn',
    'brownfield_auto_rework',
    `节点 ${failedNodeId} 未通过，自动退回 ${plan.targetNodeId} 执行第 ${round} 轮定点返工（拓扑动作：${topologyDecision?.action || 'continue'}）。`,
  );
}

function failureSignature(ctx, node, error) {
  const result = ctx.state.brownfield?.testResult;
  const failures = node === 'api_test' && result
    ? [result.stdout, result.stderr].join('\n').match(/FAIL [^\r\n]+/gu) : null;
  return node + ':' + (failures?.sort().join('|') || String(error?.message || '').slice(0, 160));
}

function prepareRecovery(ctx, plan, node, error) {
  if (plan.phase !== 'post_coding' || (!continuous(ctx) && ctx.run.dispatchPolicy!=='supervisor-v1')) return null;
  const entry = recoveryDecision(ctx, node, error, plan);
  if (plan.diagnose && entry.action==='repair') entry.action='diagnose';
  if (plan.joint && entry.action==='diagnose') {
    entry.joint=true;
    entry.reason='由独立诊断席对照上轮修复提出新假设，主管核对后派工';
  }
  if (plan.probe && entry.action!=='hold') {
    entry.action='recheck';
    entry.reason='主管要求独立测试员补证，冻结用例并对照基线和原提交。';
  }
  recordRecovery(ctx, entry);
  if (entry.action === 'hold') throw Error(entry.reason + '。' + error.message);
  plan.targetNodeId = entry.target;
  return entry;
}

function roundMetrics(recovery,tracker,limit,used) {
  return {
    sameFailureCount: recovery?.occurrence ?? tracker.same,
    verificationFailures: recovery?.occurrence ?? tracker.total,
    remainingReworks: Math.max(0,limit-(recovery ? recovery.occurrence-1 : used)),
  };
}

export function resolveSupervisorConvergence({ dispatchPolicy, directorDecided, topologyDecision, recovery }) {
  if (topologyDecision?.circuitBroken || topologyDecision?.action === 'circuit_break_pause') {
    return { stop: true, authority: 'platform_budget_guardrail' };
  }
  if (dispatchPolicy === 'supervisor-v1' && directorDecided) {
    return { stop: false, authority: 'director_supervisor' };
  }
  if (topologyDecision?.action === 'escalate_roundtable') {
    const allowed = recovery?.action === 'diagnose' && recovery?.target === 'coding';
    return { stop: !allowed, authority: 'topology_router' };
  }
  return { stop: false, authority: 'topology_router' };
}

function mustStopRework(decision, recovery, ctx = null, plan = null) {
  return resolveSupervisorConvergence({
    dispatchPolicy: ctx?.run?.dispatchPolicy,
    directorDecided: Boolean(plan?.directorDecided),
    topologyDecision: decision,
    recovery,
  }).stop;
}

function repeatedOwner(state,prev,wave){
  const prior=prev.assignments || state.team?.tasks || state.directorCards || state.taskPlan.tasks;
  const owners=new Set(prior.map(t=>t.owner));
  return wave.tasks.some(t=>owners.has(t.owner));
}
function assignWave(ctx,plan,recovery){
  const {key}=recovery;
  let wave;
  try {
    wave=queueFollowUpWave(ctx,{...plan.followUp,failureKey:key},'repair');
  } catch (waveError) {
    ctx.tracer?.log?.(plan.targetNodeId || 'coding', 'warn', 'followup_wave_fallback',
      `增量返工波次校验未通过（${waveError?.message || waveError}），自动降级为定向修复 coding 节点。`);
    delete plan.followUp;
    return;
  }
  const prev=ctx.state.recoveryLog.filter(r=>r!==recovery && r.key===key).at(-1);
  if(prev && repeatedOwner(ctx.state,prev,wave)) {
    ctx.state.followUpWaves.pop();
    throw Error('重复故障需要更换负责人');
  }
  recordWaveRecovery(ctx,recovery,wave);
}
function usedRounds(counts,plan) { return counts[plan.bucket || (plan.phase==='pre_coding' ? 'preCoding' : 'postCoding')] || 0; }

export function advanceAutoReworkRound(ctx, plan, failedNodeId, error, counts, failureTrack) {
  if (plan.phase === 'post_coding' && !plan.retryChecked) guardRetry(ctx,failedNodeId,error);
  const recovery = prepareRecovery(ctx, plan, failedNodeId, error);
  const tracker = failureTrack[plan.bucket || plan.phase] ??= {total:0,same:0};
  tracker.total += 1;
  const sig = failureSignature(ctx, failedNodeId, error);
  tracker.same = sig === tracker.lastSig ? tracker.same + 1 : 1;
  const used = usedRounds(counts,plan);
  const decision = evaluateReworkTopology(ctx, roundMetrics(recovery,tracker,plan.maxRounds,used));
  if (mustStopRework(decision,recovery,ctx,plan)) {
    ctx.tracer.log(failedNodeId || plan.targetNodeId, 'error', 'topology_circuit_break', `动态主管终止自动返工：${decision.reason}`);
    throw new Error(`${decision.reason}（原错误：${String(error?.message || error).slice(0, 300)}）`);
  }
  if(plan.followUp) assignWave(ctx,plan,recovery);
  const nextRound = used + 1;
  if (plan.bucket) counts[plan.bucket]=nextRound;
  ctx.reworkCounts=counts;
  if (plan.phase === 'pre_coding') counts.preCoding += 1;
  else counts.postCoding = nextRound;
  tracker.lastSig = sig;
  recordAutoReworkTransition(ctx, plan, failedNodeId, error, nextRound, decision);
  if (recovery) ctx.state.pendingRecovery = { ...recovery, feedback: ctx.reworkFeedbackByNode[plan.targetNodeId] };
}

function dispatchRun(ctx,nodes,beforeNode,scheduled,full) {
  if (ctx.run.dispatchPolicy==='supervisor-v1') return runDirected(ctx,nodes,beforeNode);
  return runBrownfieldScheduleWithAutoRework(ctx,scheduled,nodes,beforeNode,full);
}

function directorCursor(ctx) {
  const nodes=ctx.graph.nodes;
  let forced=ctx.startFromNodeId;
  let pending=pendingFrom(nodes,forced);
  if (ctx.resumeDirector && ctx.state.directorPending?.length) {
    pending=new Set(ctx.state.directorPending);
    if (ctx.state.directorChoosing) {
      forced=ctx.state.directorRetry || null;
    } else if (ctx.tracer.snapshot()[forced]?.status==='passed' && !ctx.state.directorAssigned) {
      pending.delete(forced);
      forced=null;
    }
    if (!pending.has('release')) throw Error('主管断点缺少发布验收，请重新核对运行。');
  }
  return {pending,forced,assigned:ctx.resumeDirector && ctx.state.directorAssigned};
}

// A broken verifier is not evidence of a product defect.
function candidateFailure(state,bf){
  if (bf.supplementTest?.reproduced && !bf.supplementTest.ok) return true;
  return state.browserRequest && !missingBrowserProof(state,bf) && !state.browserProof.ok;
}

function unavailableSupplement(state) {
  const bf=state.brownfield;
  if (!bf?.testResult?.ok) return false;
  if (candidateFailure(state,bf)) return false;
  if (state.supplementRequest && !bf.supplementTest?.reproduced) return true;
  if (state.verificationRequest && !bf.independentTest?.reproduced) return true;
  if (bf.independentTest && !bf.independentTest.ok) return false;
  return missingBrowserProof(state,bf);
}

function missingBrowserProof(state,bf) {
  return state.browserRequest && (!state.browserProof?.realBrowserExecuted ||
    state.browserProof.commit!==bf.headCommitSha);
}

async function routeFailure(ctx,id,error,limits) {
  const {available,counts,budgets}=limits;
  if (id==='api_test' && unavailableSupplement(ctx.state)) throw error;
  const plan=await resolveAutoReworkPlan(ctx,id,available,error,counts,budgets) ??
    (id!=='design_review' && !isNonRetryableReworkError(error) && investigateFailure(ctx,id,error,counts,budgets));
  if (!plan) throw error;
  if (plan.phase==='post_coding') {
    guardRetry(ctx,id,error);
    plan.retryChecked=true;
    const preview=recoveryDecision(ctx,id,error,plan);
    if (preview.action==='hold' && !hasVerificationChoice(ctx,id,plan,error)) {
      recordRecovery(ctx,preview);
      throw Error(preview.reason+'。'+error.message);
    }
    plan.occurrence=preview.occurrence;
  }
  return finishRepair(ctx,id,plan,error,limits);
}
async function finishRepair(ctx,id,plan,error,{counts,failures}){
  if (plan.rootCause!=='snapshot_required') await directRepair(ctx,id,plan,error);
  if(ctx.terminalResult) return;
  advanceAutoReworkRound(ctx,plan,id,error,counts,failures);
  return plan.targetNodeId;
}

export function directedLimits(ctx) {
  const budgets=resolveAutoReworkBudgets(ctx);
  const counts={...ctx.state.directorRounds,preCoding:ctx.state.directorRounds?.preCoding || 0,postCoding:ctx.state.directorRounds?.postCoding || 0};
  if (ctx.startFromNodeId && !ctx.resumeDirector) {
    ctx.state.directorRoundOffset=Math.max(ctx.run.autoReworkCount || 0,(ctx.state.directorRoundOffset || 0)+counts.postCoding);
    counts.postCoding=0;
  }
  ctx.reworkCounts = counts;
  ctx.state.directorRounds=counts;
  const failures={pre_coding:{total:0,same:0},post_coding:{total:0,same:0}};
  const nodes=ctx.graph.nodes;
  const available=[nodes.filter(n=>n.enabled).map(n=>n.id)];
  return {available,counts,budgets,failures};
}

function beforeDecision(ctx,beforeNode,pending,forced) {
  ctx.state.directorPending=[...pending];
  ctx.state.directorChoosing=true;
  ctx.state.directorRetry=forced;
  return beforeNode(ctx,forced || pending.values().next().value);
}

async function runDirected(ctx,nodeById,beforeNode) {
  const handlers=createBrownfieldNodeHandlers(nodeById);
  const limits=ctx.directedLimits=directedLimits(ctx);
  const cursor=directorCursor(ctx);
  const resume=ctx.state.resumeSupervisorDecision;
  if(resume){
    ctx.reworkFeedbackByNode[resume.nodeId]=resume.answer.feedback;
    if(resume.phase==='direct_repair'){
      cursor.forced=await finishRepair(ctx,resume.nodeId,resume.plan,Error(resume.error),limits);
      if(ctx.terminalResult) return;
      cursor.pending=pendingFrom(ctx.graph.nodes,cursor.forced);
      delete ctx.state.resumeSupervisorDecision;
    }else{
      cursor.pending=new Set(resume.pending);
      cursor.forced=null;
    }
  }
  return superviseDelivery(ctx,cursor,{
    checkpoint:(pending,forced)=>beforeDecision(ctx,beforeNode,pending,forced),
    before:id=>beforeNode(ctx,id),
    execute:id=>handlers.get(id).run(ctx),
    recover:(id,error)=>routeFailure(ctx,id,error,limits),
  });
}

async function runBrownfieldScheduleWithAutoRework(ctx, scheduledLayers, nodeById, beforeNode, fullLayers = scheduledLayers) {
  const budgets = resolveAutoReworkBudgets(ctx);
  const handlersById = createBrownfieldNodeHandlers(nodeById);
  let activeLayers = scheduledLayers;
  const counts = { preCoding: 0, postCoding: continuous(ctx) ? ctx.run.autoReworkCount || 0 : 0 };
  ctx.reworkCounts = counts;
  const failureTrack = { pre_coding: { total: 0, same: 0, lastSig: '' }, post_coding: { total: 0, same: 0, lastSig: '' } };

  while (true) {
    ctx.lastFailedNodeId = null;
    try {
      await runWorkflowSchedule({ layers: activeLayers, handlersById, ctx, beforeNode });
      return;
    } catch (error) {
      const failedNodeId = ctx.lastFailedNodeId;
      if (error.code === 'team_paused') {
        await beforeNode(ctx,'coding');
        return;
      }
      if (failedNodeId === 'review' && ctx.state.review?.polishSummary && !polishReworkAvailable(ctx)) throw error;
      const plan = await resolveAutoReworkPlan(ctx, failedNodeId, fullLayers, error, counts, budgets);
      if (!plan) throw error;
      advanceAutoReworkRound(ctx, plan, failedNodeId, error, counts, failureTrack);
      activeLayers = sliceLayersFromNode(fullLayers, plan.targetNodeId);
    }
  }
}

/**
 * Execute or resume a state-machine driven brownfield run via the shared workflow scheduler.
 * @param {Object} engine
 * @param {{ projectId: string, runId: string, startFromNodeId?: string|null, humanFeedback?: string|null }} params
 */
export async function executeBrownfieldStateMachine(engine, {
  projectId,
  runId,
  startFromNodeId = null,
  humanFeedback = null,
  resumeDirector = false,
}) {
  const { project, run } = engine.store.getRun(projectId, runId);
  const { nodeById, fullLayers, scheduledLayers, tracer, contextTelemetry, syncNow, ctx } = initBrownfieldExecutionState(engine, {
    projectId, runId, project, run, startFromNodeId, humanFeedback,
  });
  engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'running', executionMode: 'brownfield', workflowVersionTag: run.workflowVersionTag || null } });

  try {
    await restoreArtifacts(engine.store,tracer);
    const pause=handleBrownfieldPause(engine,{projectId,runId,syncNow});
    ctx.resumeDirector=resumeDirector;
    await dispatchRun(ctx,nodeById,pause,scheduledLayers,fullLayers);
    ctx.ac.signal.throwIfAborted();
    if (ctx.terminalResult) return ctx.terminalResult;
    await syncNow('completed', 'release', r => { r.pendingHumanNodeId = null; r.pauseRequested = false; });
    engine.emitSse({ projectId, runId, nodeId: 'release', eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status: 'completed', message: '存量仓库增量开发全流程验收完成。' } });
    return engine.store.getRun(projectId, runId).run;
  } catch (error) {
    if (ctx.ac.signal.aborted) {
      const status = ctx.ac.signal.reason?.message === 'server_shutdown' ? 'interrupted_recoverable' : 'stopped';
      await syncNow(status, null, r => { r.pauseRequested = false; r.pendingHumanNodeId = null; });
      engine.emitSse({ projectId, runId, eventType: SSE_EVENT_TYPES.RUN_STATUS, data: { status, message: '执行已中断，已保留运行记录。' } });
      return engine.store.getRun(projectId, runId).run;
    }
    await syncNow(null, null, r => { r.pauseRequested = false; });
    return handleBrownfieldRunError(engine, projectId, runId, tracer, error, contextTelemetry);
  } finally {
    engine.pauseRequested.delete(runId);
    engine.activeControllers.delete(runId);
    ctx.finished.resolve();
  }
}

function resolveTargetRepoCoords(fallbackDraft, input) {
  const targetRepoPath = input.targetRepoPath ?? fallbackDraft.targetRepoPath;
  const repoChanged = Boolean(input.targetRepoPath && input.targetRepoPath !== fallbackDraft.targetRepoPath);
  const sourceCommit = input.sourceCommit ?? (repoChanged ? null : fallbackDraft.sourceCommit);
  return { targetRepoPath, sourceCommit };
}

function launchGraph(engine, projectId, version, input) {
  if (version) return structuredClone(version.graph);
  const fallbackDraft = draftForRepository(engine, projectId);
  const { targetRepoPath, sourceCommit } = resolveTargetRepoCoords(fallbackDraft, input);
  const baseDraft = input.workflowPreset === 'single_dev_mvp'
    ? createSingleDevMvpWorkflowGraphDraft({
      projectId,
      executionMode: 'brownfield',
      targetRepoPath,
      sourceCommit,
      enableSpec: Boolean(input.enableSpec),
      enableE2e: Boolean(input.enableE2e),
      enableReview: input.enableReview !== false,
    })
    : { ...fallbackDraft, executionMode: 'brownfield', targetRepoPath, sourceCommit };
  const graph = normalizeWorkflowGraphDraft(baseDraft, projectId);
  if (input.workflowTemplate === 'fast') {
    for (const node of graph.nodes) {
      if (['meeting','spec','planning','design_review'].includes(node.id)) node.enabled = true;
    }
  }
  // A launch preference applies only to this copy of an unlocked draft.
  if (typeof input.requirePrdApproval === 'boolean') {
    const meeting = graph.nodes.find(n => n.id === 'meeting');
    if (meeting) {
      if (input.requirePrdApproval) meeting.enabled = true;
      meeting.requireHumanApproval = input.requirePrdApproval;
    }
  }
  return graph;
}

async function pinSource(graph, selection) {
  if (selection?.nodes && !graph.sourceCommit && graph.targetRepoPath) {
    graph.sourceCommit = (await inspectLocalGitRepo({ repoPath: graph.targetRepoPath })).sourceCommit;
  }
}

function assistantBinding(input, graph) {
  const assistantLink = input.claimDevelopment?.(graph);
  return assistantLink ? { assistantLink } : {};
}

function buildInitialBrownfieldRunRecord({ runId, projectId, version, graph, input, now }) {
  const optional = {};
  if(input.interactiveSupervisorHold===true||input.interactiveHold===true) optional.interactiveSupervisorHold=true;
  if (input.modelSelection) optional.modelSelection = input.modelSelection;
  if (typeof input.enableAutoRework === 'boolean') optional.enableAutoRework = input.enableAutoRework;
  if (Number.isInteger(input.maxAutoReworkRounds)) optional.maxAutoReworkRounds = input.maxAutoReworkRounds;
  return {
    id: runId, projectId, engine: 'agentic', executionMode: 'brownfield',
    ...assistantBinding(input, graph),
    workflowTemplate: version ? 'standard' : input.workflowTemplate || 'standard',
    requirePrdApproval: input.requirePrdApproval,
    nodeEvidenceVersion: NODE_EVIDENCE_VERSION,
    ...optional,
    workflowVersionId: version ? version.id : null,
    workflowVersionTag: version ? version.versionTag : 'draft',
    workflowGraph: graph, targetRepoPath: graph.targetRepoPath, baseCommitSha: graph.sourceCommit || null,
    status: 'running', currentNodeId: 'intake', createdAt: now, updatedAt: now,
    nodeTraces: createPipelineTracer().snapshot(), artifacts: [], events: [],
    brownfieldState: {}, controlMetrics: { humanGates: 0, pauses: 0, retries: 0, rollbacks: 0 },
    automaticDelivery: { engine: 'agentic', executionMode: 'brownfield', status: 'running', phase: 'intake', startedAt: now, updatedAt: now },
  };
}

async function initializePreparation(run,graph,project,input) {
  if (run.dispatchPolicy !== 'supervisor-v1') return;
  const repo = await inspectLocalGitRepo({repoPath:graph.targetRepoPath,expectedCommit:graph.sourceCommit || undefined});
  const requirements = project.source.content;
  const repoProfile = buildRepositoryProfile({...repo,requirements});
  run.brownfieldState.repositoryProfile = repoProfile;
  run.brownfieldState.preparationPolicy = resolvePreparationPolicy({requirements,repoProfile,graph,run:{...run,approach:input.approach}});
  if (run.workflowTemplate === 'fast') run.brownfieldState.preparationPolicy.requiredStages = ['meeting','spec','design_review'];
  run.brownfieldState.autoMilestone = assessAutoMilestonePolicy({requirements,repositoryProfile:repoProfile});
}

/**
 * Initialize and launch a brownfield run from a locked WorkflowVersion or normalized draft.
 * @param {Object} engine
 * @param {string} projectId
 * @param {Object} [input]
 */
export async function startBrownfieldRun(engine, projectId, input = {}) {
  const project = engine.store.get(projectId);
  const version = input.workflowVersionId ? engine.store.getWorkflowVersion(projectId, input.workflowVersionId) : null;
  const graph = launchGraph(engine, projectId, version, input);
  if (!version && input.targetRepoPath && !graph.sourceCommit) {
    const created = await bootstrapUnity(input.targetRepoPath,project.source.content)
      || await bootstrapUnreal(input.targetRepoPath, project.source.content);
    if (created) graph.sourceCommit = (await inspectLocalGitRepo({repoPath:input.targetRepoPath})).sourceCommit;
  }
  await pinSource(graph, input.modelSelection);
  const validation = validateWorkflowGraph(graph);
  if (!validation.valid) {
    const firstErr = validation.issues.find(i => i.level === 'error');
    const err = new HttpError(422, `工作流校验失败：${(firstErr && firstErr.message) || '存在错误'}`);
    err.validation = validation;
    throw err;
  }
  const now = new Date().toISOString();
  const runId = randomUUID();
  const run = buildInitialBrownfieldRunRecord({ runId, projectId, version, graph, input, now });
  if (automaticRepository(engine,projectId,version,input,graph)) run.dispatchPolicy='supervisor-v1';
  await initializePreparation(run,graph,project,input);
  const prevProjectUpdatedAt = project.updatedAt;
  project.runs.push(run);
  try {
    await engine.store.save(project);
  } catch (error) {
    const idx = project.runs.lastIndexOf(run);
    if (idx >= 0) project.runs.splice(idx, 1);
    project.updatedAt = prevProjectUpdatedAt;
    throw error;
  }
  const promise = executeBrownfieldStateMachine(engine, { projectId, runId }).catch(err => {
    console.error('[workflow-engine] brownfield execution error:', err?.message || err);
  });
  if (input.awaitCompletion) {
    await promise;
    return engine.store.getRun(projectId, runId).run;
  }
  return run;
}

async function restoreArtifacts(store,tracer) {
  // After a controller restart only the blob references are in the run.
  // Restore the original bytes before comparing the SRS or building reports.
  if (store.readArtifactContent) {
    for (const artifact of tracer.listArtifacts()) {
      if (!artifact.blobRef || typeof artifact.content === 'string') continue;
      const content = await store.readArtifactContent(artifact);
      if (typeof content !== 'string' || digestText(content) !== artifact.sha256) {
        throw new Error('无法恢复原始产物，请检查本机数据。文件 ' + artifact.name);
      }
      artifact.content = content;
    }
  }
}

function fixedBudget(run){return run?.dispatchPolicy==='supervisor-v1'||Number.isInteger(run?.maxAutoReworkRounds);}

function guardFailureKey(state, node, bf, blockers, errorMessage) {
  if (blockers.length && bf?.testResult?.ok !== false) {
    return stableFailureKey(state, 'runtime-proof', [...blockers].sort().join('|'));
  }
  return stableFailureKey(state, node, errorMessage);
}

function guardRetry(ctx,node,error) {
  const {state} = ctx;
  const bf = state.brownfield;
  const blockers = bf?.runtimeProof?.blockers || [];
  const errorMessage = String(error.message).split('\n报告路径 ')[0];
  const attribution = error?.faultOwner === 'candidate'
    ? 'candidate_code_defect'
    : classifyFailureAttribution({
      errorMessage: node === 'release' ? errorMessage : errorMessage + '\n' + testOutput(bf?.testResult),
      blockers,
      protectedPaths: state.onboarding?.manifest?.protectedPaths,
    });
  const key = guardFailureKey(state, node, bf, blockers, errorMessage);
  const history = state.reworkFailures ??= [];
  const previous = history.filter(item => item.key === key);
  const head = bf?.headCommitSha;
  const sameFailureCount = previous.length + 1;
  const decision = evaluateReworkCircuitBreaker({sameFailureCount,attribution,
    candidateCommitUnchanged:Boolean(head && previous.at(-1)?.head === head)});
  history.push({node,key,head,sameFailureCount,...decision});
  if (!decision.shouldBreak) return;
  ctx.tracer.log(node,'error',decision.action,decision.reason);
  throw Object.assign(Error(decision.reason + '。' + errorMessage),{code:decision.action,attribution});
}
