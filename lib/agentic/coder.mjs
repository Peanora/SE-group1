import { restoreIncrements, restoreWorkingDraft, saveIncrement } from './coder/increments.mjs';
import { runStageCoder } from './coder/stage-runner.mjs';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../runtime/project-files.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { defaultSandboxExecutable } from '../runtime/sandbox-platform.mjs';
import { createWindowsSandbox } from '../runtime/windows-sandbox.mjs';
import { summarizeReceipts } from './llm.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt } from './prompts/coder.mjs';
import { cleanupWorkspace, commitCandidateWorkspace, computeSourceHash, scrubHostPaths } from './coder/workspace.mjs';
import { executeIncrementalLayerCheck, executeSelfCheck, runCodingStageLoop } from './coder/stage-loop.mjs';
import { normalizeMaxParallelDevs, prioritizeTasksByRisk, selectDisjointParallelBatch } from './coder/parallel-plan.mjs';
import { requiresMergeRecheck, runGreenfieldParallelBatch } from './coder/parallel-layer.mjs';
import { runPostMergeContractCheck } from './coder/contract-check.mjs';
import { isRecoverableCodingStall } from './coder/rescue.mjs';
import { minimalEnv, runProcess } from '../runtime/managed-process.mjs';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const roundMetric = value => Number(Number(value).toFixed(2));
export const DEFAULT_TURNS_PER_TASK = 48;

function isHeavy3dStackProfile(stackProfile) {
  const id = stackProfile?.stackId || stackProfile?.stack?.id || stackProfile?.id || '';
  return id === 'godot4-3d-game' || id === 'web-canvas-game';
}

// A caller's explicit attempt cap still applies across all scheduled tasks.
export function incrementalCoderBudget(taskCount, options = {}) {
  const maxTurnsPerTask = options.maxTurnsPerTask ?? DEFAULT_TURNS_PER_TASK;
  const total = taskCount * maxTurnsPerTask;
  const heavy3d = isHeavy3dStackProfile(options.stackProfile);
  const perTaskMs = Math.max(
    heavy3d ? 900_000 : 600_000,
    Math.min(1_800_000, Number(process.env.TASKFLOW_NATIVE_CODER_TIMEOUT_MS) || (heavy3d ? 900_000 : 600_000)),
  );
  const computedTimeoutMs = heavy3d
    ? Math.min(2_400_000, Math.max(1_800_000, taskCount * perTaskMs))
    : taskCount * perTaskMs;
  return {
    maxTurnsPerTask,
    borrowForIntegration: options.borrowForIntegration ?? options.maxTurnsPerTask == null,
    maxTurns: Math.min(options.maxTurns ?? total, total),
    timeoutMs: options.timeoutMs ?? computedTimeoutMs,
  };
}

export {
  CODER_TOOLS,
  buildCoderSystemPrompt,
  cleanupWorkspace,
  commitCandidateWorkspace,
  computeSourceHash,
};

/**
 * @typedef {Object} AgenticCoderOptions
 * @property {{ chat: Function }} llm
 * @property {string} requirements
 * @property {Object|null} [spec]
 * @property {Object|null} [taskPlan]
 * @property {Object|null} [stageOptions]
 * @property {Object|null} [layeredPlan]
 * @property {Object|null} [feedback]
 * @property {string} rootDir
 * @property {Array<{path: string, content: string}>} [initialFiles]
 * @property {string|null} [baseCommit]
 * @property {string|null} [baseWorkspace]
 * @property {string|null} [executable]
 * @property {boolean} [useSandbox]
 * @property {Function} [startRuntime]
 * @property {Function|null} [runTests]
 * @property {boolean} [browserSmoke]
 * @property {boolean} [requireUnitTests]
 * @property {boolean} [adaptive]
 * @property {Object|null} [browserMemory]
 * @property {number} [maxTurns]
 * @property {number} [maxTurnsPerTask]
 * @property {number} [timeoutMs]
 * @property {number} [attempt]
 * @property {Object|null} [tracer]
 * @property {AbortSignal} [signal]
 * @property {(event: Object) => void} [onProgress]
 */

function initTaskStatuses(taskPlan) {
  const statuses = {};
  for (const t of taskPlan?.tasks ?? []) {
    statuses[t.id] = {
      status: 'pending',
      layer: t.cpm?.layer ?? 0,
      commitSha: null,
      writtenFiles: [],
      durationMs: null,
      modelCalls: 0,
      codingRounds: 0,
      changedLoc: null,
    };
  }
  return statuses;
}

/** Split the model calls consumed by one coding stage across the tasks it serves. */
function attributeStageModelCalls(ctx, taskIds, receiptsBefore) {
  if (!taskIds.length) return;
  const share = roundMetric((ctx.receipts.length - receiptsBefore) / taskIds.length);
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = {
      ...ctx.taskStatuses[tid],
      modelCalls: roundMetric((ctx.taskStatuses[tid]?.modelCalls ?? 0) + share),
    };
  }
}

function markCodingRound(ctx, taskIds) {
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], codingRounds: (ctx.taskStatuses[tid]?.codingRounds ?? 0) + 1 };
  }
}

async function buildCoderFailureResult(ctx, error) {
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy).catch(() => []);
  const check = ctx.lastIncrementalCheck;
  return {
    lastIncrementalCheck: check?.ok === false && check.sourceHash === computeSourceHash(files, ctx.filePolicy) ? check : null,
    status: 'failed',
    probeError: ctx.pendingProbeError,
    workspace: ctx.workspace,
    candidateCommit: null,
    sourceHash: null,
    shellHash: null,
    files,
    summary: '',
    turns: ctx.turns,
    selfChecks: ctx.selfCheckHistory,
    ...(ctx.browserMemory ? { browserMemory: ctx.browserMemory } : {}),
    toolCalls: ctx.toolLog,
    layerCommits: ctx.layerCommits,
    taskStatuses: ctx.taskStatuses,
    ...(ctx.parallelTelemetry ? { parallelSummary: ctx.parallelTelemetry } : {}),
    ...(ctx.postMergeDiagnostics ? { postMergeDiagnostics: ctx.postMergeDiagnostics } : {}),
    ...(ctx.rescueHistory?.length ? { rescueSummary: ctx.rescueHistory } : {}),
    usage: summarizeReceipts(ctx.receipts),
    receipts: ctx.receipts,
    error,
  };
}

function validateCoderOptions(options) {
  const { llm, requirements, rootDir } = options;
  if (!llm || typeof llm.chat !== 'function') throw new Error('runAgenticCoder requires an llm client with chat().');
  if (typeof requirements !== 'string' || !requirements.trim()) throw new Error('requirements text is required.');
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new Error('rootDir must be an absolute path.');
}

function buildCoderInputConfig(options) {
  const stackProfile = options.stackProfile ?? null;
  const filePolicy = stackProfile && !stackProfile.isLegacyNodeWeb ? stackProfile.filePolicy : null;
  return {
    stackProfile,
    filePolicy,
    requirements: options.requirements,
    retryNote: options.retryNote,
    spec: options.spec ?? null,
    requirementCoverage: options.requirementCoverage ?? null,
    requirementsBaseline: options.requirementsBaseline ?? null,
    taskPlan: options.taskPlan ?? null,
    testPlan: options.testPlan ?? null,
    layeredPlan: options.layeredPlan ?? null,
    feedback: options.feedback ?? null,
    initialFiles: options.initialFiles ?? [],
    baseCommit: options.baseCommit ?? null,
    baseWorkspace: options.baseWorkspace ?? null,
  };
}

function parallelVerificationOptions(options) {
  return {
    onPostMergeCheck: options.onPostMergeCheck ?? null,
    onBeforeCommitVerify: options.onBeforeCommitVerify ?? null,
    verifyBeforeCommit: options.verifyBeforeCommit ?? Boolean(options.crossModuleContract || options.testPlan),
    crossModuleContract: options.crossModuleContract ?? null,
    contractReceiptValid: options.contractReceiptValid !== false,
    onRejectedBatch: options.onRejectedBatch ?? null,
  };
}

function buildCoderRuntimeConfig(options, executable) {
  return {
    executable,
    useSandbox: options.useSandbox ?? Boolean(executable),
    startRuntime: options.startRuntime ?? startWebRuntime,
    runTests: options.runTests ?? null,
    browserSmoke: options.browserSmoke ?? false,
    requireUnitTests: options.requireUnitTests === true,
    adaptive: options.adaptive === true,
    maxTurns: options.maxTurns ?? 14,
    maxTurnsPerTask: options.maxTurnsPerTask,
    borrowForIntegration: options.borrowForIntegration,
    maxParallelDevs: normalizeMaxParallelDevs(options.maxParallelDevs, {
      scopeProfile: options.scopeProfile ?? options.taskPlan?.scopeProfile ?? null,
    }),
    ...parallelVerificationOptions(options),
    attempt: options.attempt ?? 1,
    tracer: options.tracer ?? null,
    signal: options.signal,
    isPauseRequested: typeof options.isPauseRequested === 'function' ? options.isPauseRequested : null,
  };
}

function resumeCodingState(options) {
  return {
    draft: options.draft ?? null,
    draftFeedback: options.draft?.feedback ?? null,
    browserMemory: options.browserMemory,
    frozenRepair: Boolean(options.draft?.fromFrozenCandidate || options.draft?.scripts),
    pendingProbeError: options.draft?.feedback?.probeError ?? null,
    increments: options.increments ?? null,
    onIncrement: options.onIncrement ?? null,
    previousHttpTestCode: typeof options.previousHttpTestCode === 'string' && options.previousHttpTestCode.trim()
      ? options.previousHttpTestCode
      : null,
    failedHttpNames: Array.isArray(options.failedHttpNames) ? options.failedHttpNames.filter(Boolean) : [],
    httpReplayStreak: 0,
    lastHttpReplaySig: null,
  };
}

function resolveDefaultCoderTimeoutMs(options) {
  if (!options.llm?.nativeAgent) return 600_000;
  const isHeavy3d = isHeavy3dStackProfile(options.stackProfile);
  const fallback = isHeavy3d ? 2_400_000 : 900_000;
  return Math.max(900_000, Math.min(2_700_000, Number(process.env.TASKFLOW_NATIVE_CODER_TIMEOUT_MS) || fallback));
}

async function createCoderSession(options) {
  validateCoderOptions(options);
  const { llm, rootDir } = options;

  const executable = options.executable === undefined ? defaultSandboxExecutable() : options.executable;
  const controller = new AbortController();
  const defaultTimeoutMs = resolveDefaultCoderTimeoutMs(options);
  const timeout = setTimeout(() => controller.abort(new Error('coding_timeout')), options.timeoutMs ?? defaultTimeoutMs);
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });

  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(rootDir);
  const workspace = await mkdtemp(path.join(canonicalRoot, 'agentic-candidate-'));
  const receipts = [];
  const taskStatuses = initTaskStatuses(options.taskPlan);
  const onProgress = options.onProgress ?? (() => {});

  const integrationLlm = options.integrationLlm ?? llm;
  const rescueLlm = options.rescueLlm ?? integrationLlm;

  const ctx = {
    ...resumeCodingState(options),
    ...buildCoderInputConfig(options),
    ...buildCoderRuntimeConfig(options, executable),
    timeout,
    onAbort,
    combinedSignal: controller.signal,
    onProgress,
    rawLlm: llm,
    integrationLlm,
    rescueLlm,
    workspace,
    receipts,
    sandbox: null,
    sandboxReady: false,
    toolLog: [],
    selfCheckHistory: [],
    rescueHistory: [],
    lastSelfCheckHash: null,
    lastSelfCheckPassed: false,
    turns: 0,
    tasksById: new Map((options.taskPlan?.tasks ?? []).map(t => [t.id, t])),
    taskStatuses,
    layerCommits: [],
    parallelTelemetry: null,
    postMergeDiagnostics: null,
    gitInitialized: false,
    lastCommittedSha: options.baseCommit ?? null,
    lastShellHash: null,
    emitTaskStatuses() {
      if (Object.keys(taskStatuses).length) {
        onProgress({ phase: 'task_status', taskStatuses: structuredClone(taskStatuses) });
      }
    },
    async wrappedChat(opts, clientOverride = null) {
      const client = clientOverride ?? llm;
      const res = await client.chat({ ...opts, signal: controller.signal, role: 'coding' });
      if (res.receipt) receipts.push(res.receipt);
      return res;
    },
  };
  ctx.executeSelfCheck = stage => executeSelfCheck(ctx, stage);
  ctx.executeIncrementalLayerCheck = stage => executeIncrementalLayerCheck(ctx, stage);
  return ctx;
}

function markTasksFailed(ctx, taskIds, startedAt) {
  const durationMs = Date.now() - startedAt;
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], status: 'failed', durationMs };
  }
  ctx.emitTaskStatuses();
}

function recordRescueAttempt(ctx, taskId, initialError, rescued, turnsUsed) {
  ctx.rescueHistory.push({
    taskId,
    initialError: String(initialError).slice(0, 300),
    recovered: Boolean(rescued.ok),
    turnsUsed,
    ...(rescued.ok ? {} : { rescueError: String(rescued.error || '').slice(0, 300) }),
  });
  ctx.tracer?.log('coding', rescued.ok ? 'success' : 'warn', 'stall_rescue', `${taskId} 干净上下文自救${rescued.ok ? '成功' : '未恢复'}（消耗 ${turnsUsed} 轮）。`);
}

function createCodingPausedError() {
  return Object.assign(new Error('coding_paused'), { code: 'CODING_PAUSED' });
}

async function buildCoderPausedResult(ctx) {
  const base = await buildCoderFailureResult(ctx, null);
  return { ...base, status: 'paused', error: null };
}

async function runStageWithRescue(ctx, { stageMaxTurns, requireFullSelfCheck, layerContext = null, llmClient = null }) {
  const outcome = await runCodingStageLoop(ctx, { stageMaxTurns, requireFullSelfCheck, layerContext, llmClient });
  if (outcome.ok || outcome.paused || ctx.isPauseRequested?.() || ctx.combinedSignal.aborted || !isRecoverableCodingStall(outcome.error)) {
    return outcome;
  }
  const rescueTurns = Math.min(12, ctx.maxTurns - ctx.turns);
  if (rescueTurns < 4) return outcome;
  const taskId = layerContext?.task?.id ?? 'single_layer';
  ctx.tracer?.log('coding', 'warn', 'stall_rescue', `${taskId} 触发干净上下文自救修复（预算 ${rescueTurns} 轮）：${String(outcome.error).slice(0, 240)}`);
  const rescueStart = ctx.turns;
  const rescued = await runCodingStageLoop(ctx, {
    stageMaxTurns: rescueTurns,
    requireFullSelfCheck,
    layerContext,
    llmClient: ctx.rescueLlm,
    rescueError: outcome.error,
  });
  recordRescueAttempt(ctx, taskId, outcome.error, rescued, ctx.turns - rescueStart);
  return rescued;
}

function taskReceiptFiles(ctx, tid, taskIds, writtenList) {
  if (ctx.filePolicy && taskIds.length === 1) return writtenList;
  const planned = (ctx.tasksById.get(tid)?.writePaths ?? []).filter(p => writtenList.includes(p));
  return planned.length ? planned : writtenList;
}

async function runSingleLayerCoding(ctx) {
  await restoreWorkingDraft(ctx, null);
  const taskIds = Object.keys(ctx.taskStatuses);
  for (const tid of taskIds) ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], status: 'running' };
  markCodingRound(ctx, taskIds);
  ctx.emitTaskStatuses();
  const stageStart = Date.now();
  const receiptsBefore = ctx.receipts.length;
  const outcome = await runStageWithRescue(ctx, {
    stageMaxTurns: ctx.maxTurns,
    requireFullSelfCheck: true,
    layerContext: null,
    llmClient: ctx.attempt > 1 ? ctx.integrationLlm : ctx.rawLlm,
  });
  attributeStageModelCalls(ctx, taskIds, receiptsBefore);
  if (outcome.paused || ctx.isPauseRequested?.()) {
    return { failedResult: await buildCoderPausedResult(ctx), finishSummary: '' };
  }
  if (!outcome.ok) {
    markTasksFailed(ctx, Object.keys(ctx.taskStatuses), stageStart);
    return { failedResult: await buildCoderFailureResult(ctx, outcome.error), finishSummary: '' };
  }
  const rawFinalFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  const finalFiles = ctx.filePolicy ? validateProjectFiles(rawFinalFiles, ctx.filePolicy) : validateWebDeliverySources(rawFinalFiles);
  if (!ctx.filePolicy) await verifyWebShell({ workspace: ctx.workspace });
  const commitMessage = ctx.attempt > 1
    ? `fix(rework-r${ctx.attempt}): address review and acceptance feedback`
    : 'feat(layer-0): complete single-layer candidate';
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace, files: finalFiles, baseCommit: ctx.baseCommit, baseWorkspace: ctx.baseWorkspace,
    commitMessage, appendCommit: false, skipShell: Boolean(ctx.filePolicy), signal: ctx.combinedSignal,
  });
  ctx.gitInitialized = true;
  ctx.lastCommittedSha = committed.candidateCommit;
  ctx.lastShellHash = committed.shellHash;
  const writtenList = finalFiles.map(f => f.path);
  ctx.layerCommits.push({
    layer: 0, taskIds: Object.keys(ctx.taskStatuses), commitSha: committed.candidateCommit,
    message: commitMessage, fileCount: writtenList.length, durationMs: Date.now() - stageStart,
  });
  for (const tid of Object.keys(ctx.taskStatuses)) {
    const taskFiles = taskReceiptFiles(ctx, tid, taskIds, writtenList);
    ctx.taskStatuses[tid] = {
      ...ctx.taskStatuses[tid],
      status: 'passed', layer: ctx.taskStatuses[tid].layer ?? 0, commitSha: committed.candidateCommit,
      writtenFiles: taskFiles, durationMs: Date.now() - stageStart,
    };
  }
  ctx.emitTaskStatuses();
  return { failedResult: null, finishSummary: outcome.summary };
}

// Keep the PM's topological order and layer numbers. A layer can contain
// several independent tasks, but this Dev works on just one at a time.
function scheduledLayers({ layeredPlan, attempt = 1, feedback }) {
  return attempt === 1 && !feedback && Array.isArray(layeredPlan?.layers) ? layeredPlan.layers : null;
}

function resolveCodingSteps(ctx) {
  const layers = scheduledLayers(ctx);
  if (!layers) return null;
  const steps = layers.flatMap(({ layer, taskIds }) => taskIds.map(id => ({ layer, task: ctx.tasksById.get(id) })));
  if (steps.length !== ctx.tasksById.size || steps.some(s => !s.task)
    || new Set(steps.map(s => s.task.id)).size !== steps.length) {
    throw new Error('Coding schedule must include each planned task exactly once.');
  }
  return steps.length > 1 ? steps : null;
}

async function commitCodingStep(ctx, step, writtenFiles, startedAt) {
  const { layer, task, isFinalLayer } = step;
  const files = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  if (ctx.filePolicy) validateProjectFiles(files, ctx.filePolicy);
  else if (isFinalLayer) validateWebDeliverySources(files);
  else validateProjectFiles(files);
  if (!ctx.filePolicy) await verifyWebShell({ workspace: ctx.workspace });

  const message = `feat(layer-${layer}): ${task.id}${isFinalLayer ? ' (integration)' : ''}`;
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace, files,
    baseCommit: ctx.gitInitialized ? null : ctx.baseCommit,
    baseWorkspace: ctx.gitInitialized ? null : ctx.baseWorkspace,
    commitMessage: message, appendCommit: ctx.gitInitialized, skipShell: Boolean(ctx.filePolicy), signal: ctx.combinedSignal,
  });
  ctx.gitInitialized = true;
  const commitSha = committed.candidateCommit;
  ctx.lastCommittedSha = commitSha;
  ctx.lastShellHash = committed.shellHash;
  const durationMs = Date.now() - startedAt;
  ctx.layerCommits.push({ layer, taskIds: [task.id], commitSha, message, fileCount: files.length, durationMs });
  ctx.taskStatuses[task.id] = {
    ...ctx.taskStatuses[task.id], status: 'passed', layer, commitSha, writtenFiles, durationMs,
  };
  ctx.emitTaskStatuses();
  await saveIncrement(ctx, step, files);
  ctx.tracer?.log('coding', 'success', 'layer_commit', `${task.id} 增量提交完成（${commitSha.slice(0, 8)}，改动 ${writtenFiles.length} 个文件）。`);
}

function throwIfCodingPaused(ctx, outcome = null) {
  if (outcome?.paused || ctx.isPauseRequested?.()) throw createCodingPausedError();
}

function handleCoderCaughtError(ctx, cause) {
  if (cause?.code === 'CODING_PAUSED') return buildCoderPausedResult(ctx);
  return buildCoderFailureResult(ctx, scrubHostPaths(cause?.message ?? 'Coding agent failed unexpectedly.', ctx.workspace));
}

async function runSerialTaskStep(ctx, { layer, task, index, total, isFinalLayer }) {
  await restoreWorkingDraft(ctx, task.id);
  const startedAt = Date.now();
  const step = { layer, task, index, total, isFinalLayer };
  ctx.taskStatuses[task.id] = { ...ctx.taskStatuses[task.id], status: 'running', layer };
  ctx.emitTaskStatuses();
  ctx.tracer?.log('coding', 'info', 'layer_start', `Layer ${layer} · ${task.id}（${index + 1}/${total}）${task.title}`);
  try {
    // Integration checks all previous increments. It may use up to one
    // unspent default task slot, never extra calls outside the attempt.
    const slots = isFinalLayer && ctx.borrowForIntegration ? 2 : 1;
    const stageMaxTurns = Math.min(ctx.maxTurnsPerTask * slots, ctx.maxTurns - ctx.turns);
    if (stageMaxTurns <= 0) throw new Error('No coding turns left for ' + task.id);
    markCodingRound(ctx, [task.id]);
    const before = ctx.receipts.length;
    const isIntegration = Boolean(isFinalLayer || task?.taskRole === 'integration');
    const outcome = await runStageWithRescue(ctx, {
      stageMaxTurns,
      requireFullSelfCheck: isFinalLayer,
      layerContext: step,
      llmClient: isIntegration ? ctx.integrationLlm : ctx.rawLlm,
    });
    attributeStageModelCalls(ctx, [task.id], before);
    throwIfCodingPaused(ctx, outcome);
    if (!outcome.ok) throw new Error(outcome.error);
    await commitCodingStep(ctx, step, outcome.writtenFiles, startedAt);
    ctx.draftBase = null;
    ctx.draftFeedback = null;
    return outcome.summary || '';
  } catch (cause) {
    if (cause?.code !== 'CODING_PAUSED') markTasksFailed(ctx, [task.id], startedAt);
    throw cause;
  }
}

function groupStepsByLayer(steps) {
  const groups = [];
  for (const [index, entry] of steps.entries()) {
    const last = groups.at(-1);
    if (last && last.layer === entry.layer) {
      last.entries.push({ ...entry, index });
    } else {
      groups.push({ layer: entry.layer, entries: [{ ...entry, index }] });
    }
  }
  return groups;
}

function mergePostMergeDiagnostics(prev, report) {
  return {
    issues: [...(prev?.issues ?? []), ...report.issues],
    routeHints: [...(prev?.routeHints ?? []), ...report.routeHints],
    authHints: [...(prev?.authHints ?? []), ...(report.authHints ?? [])],
    eventHints: [...(prev?.eventHints ?? []), ...(report.eventHints ?? [])],
  };
}

function createDefaultPostMergeCheck(completedIds) {
  return async (ctx, mergedFiles, meta) => {
    const appliedSet = new Set([...completedIds, ...(meta?.appliedTaskIds ?? [])]);
    const futureWritePaths = (ctx.taskPlan?.tasks ?? [])
      .filter(t => !appliedSet.has(t.id))
      .flatMap(t => t.writePaths ?? []);
    const report = runPostMergeContractCheck({ files: mergedFiles, futureWritePaths, crossModuleContract: ctx.crossModuleContract });
    const authHints = report.authHints ?? [];
    const eventHints = report.eventHints ?? [];
    const hasHints = report.routeHints.length > 0 || authHints.length > 0 || eventHints.length > 0;
    if (report.issues.length || hasHints) {
      ctx.postMergeDiagnostics = mergePostMergeDiagnostics(ctx.postMergeDiagnostics, report);
    }
    const logDetail = !report.ok || hasHints
      ? JSON.stringify({ issues: report.issues, authHints, eventHints, routeHints: report.routeHints }, null, 2)
      : null;
    ctx.tracer?.log('coding', report.ok ? 'info' : 'warn', 'post_merge_contract_check', report.summary, logDetail);
    return report;
  };
}

async function runOneParallelWave(ctx, layerGroup, queue, { totalSteps, completedIds, taskRolesById, postMergeCheck }) {
  const { parallelTasks, serialRemainder } = selectDisjointParallelBatch(
    queue.map(item => item.task),
    {
      maxParallelDevs: ctx.maxParallelDevs,
      stackProfile: ctx.stackProfile,
      taskRolesById,
      contractReceiptValid: ctx.contractReceiptValid,
      conflictHistory: ctx.conflictHistory,
      crossModuleContract: ctx.crossModuleContract,
    },
  );
  if (parallelTasks.length < 2) return null;
  const parallelIds = new Set(parallelTasks.map(t => t.id));
  const batchEntries = queue.filter(item => parallelIds.has(item.task.id));
  const batchOut = await runGreenfieldParallelBatch(ctx, {
    layer: layerGroup.layer,
    tasks: parallelTasks,
    indexOffset: batchEntries[0]?.index ?? 0,
    totalTasks: totalSteps,
    onPostMergeCheck: postMergeCheck,
    onBeforeCommitVerify: ctx.onBeforeCommitVerify ?? null,
    verifyBeforeCommit: Boolean(ctx.verifyBeforeCommit),
  });
  if (requiresMergeRecheck(batchOut.reasonCode)) {
    throw new Error(batchOut.reasonCode + ' ' + (batchOut.contractCheck?.reason || batchOut.contractCheck?.summary || '合并验证条件已变化，保留草稿。'));
  }
  if (batchOut.reasonCode === 'merged_regression_failed') {
    const issues = batchOut.contractCheck.issues.filter(item => item.code === batchOut.reasonCode);
    ctx.postMergeDiagnostics = mergePostMergeDiagnostics(ctx.postMergeDiagnostics, { issues, routeHints: [] });
  }
  for (const id of batchOut.appliedTaskIds) completedIds.add(id);
  const failedEntries = batchOut.failedTasks
    .map(failed => batchEntries.find(item => item.task.id === failed.task.id))
    .filter(Boolean);
  const remainderIds = new Set(serialRemainder.map(t => t.id));
  return {
    failedEntries,
    nextQueue: queue.filter(item => remainderIds.has(item.task.id)),
  };
}

async function runMiddleLayerWithParallelism(ctx, layerGroup, { totalSteps, completedIds }) {
  let queue = layerGroup.entries.filter(item => !completedIds.has(item.task.id));
  if (!queue.length) return '';
  let finishSummary = '';
  const fallbackTasks = [];
  const taskRolesById = ctx.taskPlan?.parallelPlan?.taskRolesById ?? null;
  const postMergeCheck = ctx.onPostMergeCheck ?? createDefaultPostMergeCheck(completedIds);

  while (queue.length >= 2 && ctx.maxParallelDevs >= 2 && !ctx.draft && (ctx.maxTurns - ctx.turns) >= 2) {
    const wave = await runOneParallelWave(ctx, layerGroup, queue, { totalSteps, completedIds, taskRolesById, postMergeCheck });
    if (!wave) break;
    fallbackTasks.push(...wave.failedEntries);
    queue = wave.nextQueue;
  }

  for (const item of [...queue, ...fallbackTasks]) {
    if (completedIds.has(item.task.id)) continue;
    const summary = await runSerialTaskStep(ctx, {
      layer: item.layer, task: item.task, index: item.index, total: totalSteps, isFinalLayer: false,
    });
    completedIds.add(item.task.id);
    if (summary) finishSummary = summary;
  }
  return finishSummary;
}

function orderLayerEntries(ctx, group, isMiddleLayer) {
  if (ctx.draft) {
    group.entries.sort((a, b) => Number(b.task.id === ctx.draft.taskId) - Number(a.task.id === ctx.draft.taskId));
  } else if (isMiddleLayer && ctx.verifyBeforeCommit) {
    const byTask = new Map(group.entries.map(entry => [entry.task, entry]));
    group.entries = prioritizeTasksByRisk([...byTask.keys()]).map(task => byTask.get(task));
  }
}

async function runLayeredCoding(ctx, steps) {
  let finishSummary = '';
  const completedIds = await restoreIncrements(ctx, steps);
  const layerGroups = groupStepsByLayer(steps);
  const totalLayers = layerGroups.length;

  for (const [layerIdx, layerGroup] of layerGroups.entries()) {
    if (ctx.isPauseRequested?.()) throw createCodingPausedError();
    const isMiddleLayer = layerIdx > 0 && layerIdx < totalLayers - 1;
    orderLayerEntries(ctx, layerGroup, isMiddleLayer);
    if (isMiddleLayer && ctx.maxParallelDevs >= 2 && !ctx.draft) {
      const summary = await runMiddleLayerWithParallelism(ctx, layerGroup, {
        totalSteps: steps.length,
        completedIds,
      });
      if (summary) finishSummary = summary;
      continue;
    }
    for (const item of layerGroup.entries) {
      if (ctx.isPauseRequested?.()) throw createCodingPausedError();
      if (completedIds.has(item.task.id)) continue;
      const isFinalLayer = item.index === steps.length - 1;
      const summary = await runSerialTaskStep(ctx, {
        layer: item.layer, task: item.task, index: item.index, total: steps.length, isFinalLayer,
      });
      completedIds.add(item.task.id);
      if (summary) finishSummary = summary;
    }
  }
  return { failedResult: null, finishSummary };
}

async function prepareCoderWorkspace(ctx) {
  if (!ctx.filePolicy) {
    await installWebShell({ workspace: ctx.workspace });
  }
  if (Array.isArray(ctx.initialFiles) && ctx.initialFiles.length) {
    const validated = ctx.filePolicy
      ? validateProjectFiles(ctx.initialFiles, ctx.filePolicy)
      : validateWebDeliverySources(ctx.initialFiles);
    await applyProjectFiles({ workspace: ctx.workspace, files: validated, policy: ctx.filePolicy });
  }
  if (!ctx.filePolicy && ctx.useSandbox && !ctx.runTests) {
    ctx.sandbox = createWindowsSandbox({ executable: ctx.executable });
    await ctx.sandbox.preflight({ workspace: ctx.workspace, signal: ctx.combinedSignal });
    ctx.sandboxReady = true;
  }
}

/** Attribute real diff line counts (added + deleted) to each task via its planned write paths. */
async function collectChangedLoc(ctx) {
  if (!ctx.lastCommittedSha) return;
  try {
    const env = {
      ...minimalEnv({ PATH: process.env.PATH || '' }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    };
    const res = await runProcess('git', [
      '--literal-pathspecs', 'diff', '--numstat', ctx.baseCommit || EMPTY_TREE, ctx.lastCommittedSha,
    ], { cwd: ctx.workspace, env, timeoutMs: 20_000 });
    if (res.exitCode !== 0) return;
    const changedByPath = new Map(res.stdout.split(/\r?\n/u).filter(Boolean).map(line => {
      const [added, deleted, ...rest] = line.split('\t');
      return [rest.join('\t'), (Number(added) || 0) + (Number(deleted) || 0)];
    }));
    for (const [tid, task] of ctx.tasksById) {
      const status = ctx.taskStatuses[tid];
      if (!status) continue;
      const planned = (task.writePaths ?? []).filter(p => changedByPath.has(p));
      const files = planned.length ? planned : (status.writtenFiles ?? []).filter(p => changedByPath.has(p));
      if (!files.length) continue;
      ctx.taskStatuses[tid] = { ...status, changedLoc: files.reduce((sum, p) => sum + changedByPath.get(p), 0) };
    }
    ctx.emitTaskStatuses();
  } catch {
    // Keep changedLoc as null so the PSP report shows 未提供 instead of a fake zero.
  }
}

function buildCoderCompletedResult(ctx, validatedFiles, finishSummary) {
  return {
    status: 'completed',
    workspace: ctx.workspace,
    candidateCommit: ctx.lastCommittedSha,
    sourceHash: computeSourceHash(validatedFiles, ctx.filePolicy),
    shellHash: ctx.lastShellHash,
    files: validatedFiles,
    summary: finishSummary,
    turns: ctx.turns,
    selfChecks: ctx.selfCheckHistory,
    ...(ctx.browserMemory ? { browserMemory: ctx.browserMemory } : {}),
    toolCalls: ctx.toolLog,
    layerCommits: ctx.layerCommits,
    taskStatuses: ctx.taskStatuses,
    ...(ctx.parallelTelemetry ? { parallelSummary: ctx.parallelTelemetry } : {}),
    ...(ctx.postMergeDiagnostics ? { postMergeDiagnostics: ctx.postMergeDiagnostics } : {}),
    ...(ctx.rescueHistory?.length ? { rescueSummary: ctx.rescueHistory } : {}),
    usage: summarizeReceipts(ctx.receipts),
    receipts: ctx.receipts,
    error: null,
  };
}

/**
 * Controlled tool-loop Coding Agent operating inside an isolated workspace.
 * @param {AgenticCoderOptions} [options]
 */
export async function runAgenticCoder(options = {}) {
  const count = options.taskPlan?.tasks?.length ?? 0;
  const incremental = count > 1 && scheduledLayers(options);
  const ctx = await createCoderSession(incremental ? { ...options, ...incrementalCoderBudget(count, options) } : options);
  try {
    await prepareCoderWorkspace(ctx);
    const steps = options.stageOptions ? null : resolveCodingSteps(ctx);
    const { failedResult, finishSummary } = options.stageOptions
      ? await runStageCoder(ctx, options.stageOptions)
      : steps
      ? await runLayeredCoding(ctx, steps)
      : await runSingleLayerCoding(ctx);
    if (failedResult) return failedResult;

    await collectChangedLoc(ctx);
    const rawFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy);
    const validatedFiles = ctx.filePolicy
      ? validateProjectFiles(rawFiles, ctx.filePolicy)
      : validateWebDeliverySources(rawFiles);
    return buildCoderCompletedResult(ctx, validatedFiles, finishSummary);
  } catch (cause) {
    return handleCoderCaughtError(ctx, cause);
  } finally {
    clearTimeout(ctx.timeout);
    ctx.signal?.removeEventListener('abort', ctx.onAbort);
  }
}
