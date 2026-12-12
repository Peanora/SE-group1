import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../runtime/project-files.mjs';
import { resolveProjectProfile } from '../runtime/project-profile.mjs';
import { installWebShell, validateWebDeliverySources, verifyWebShell } from '../runtime/web-delivery.mjs';
import { startWebRuntime } from '../runtime/web-runtime.mjs';
import { defaultSandboxExecutable } from '../runtime/sandbox-platform.mjs';
import { createWindowsSandbox } from '../runtime/windows-sandbox.mjs';
import { summarizeReceipts } from './llm.mjs';
import { CODER_TOOLS, buildCoderSystemPrompt } from './prompts/coder.mjs';
import { cleanupWorkspace, commitCandidateWorkspace, computeSourceHash, runCandidateGit, scrubHostPaths } from './coder/workspace.mjs';
import { readyScenarios, runFrozenChecks } from './acceptance/scenarios.mjs';
import { executeIncrementalLayerCheck, executeSelfCheck, executeSliceCheck, runCodingStageLoop } from './coder/stage-loop.mjs';
import { readReviewKnowledge } from './review/knowledge.mjs';
import { minimalEnv, runProcess } from '../runtime/managed-process.mjs';
import { runGreenfieldParallelLayer } from './coder/parallel-subworkflow.mjs';
import { analyzeTaskDag, validateTaskDagStructure } from './planning.mjs';
import { isWithinWriteScope, normalizeWriteScope } from './coder/write-scope.mjs';
import { hashTaskFiles, newTaskLedgerEntry, ownedTaskFiles, persistTaskLedger } from './coder/task-ledger.mjs';
import {
  assessLayerTasks, assessRecoveryTasks, markTaskFailures, persistCodingRecovery, recordTaskPass,
  replaceCodingFiles, restoreRecoveryWorkspace, reusableTask, updateTaskLedger, verifySliceCommitScope, verifySliceRecovery,
} from './coder/task-recovery.mjs';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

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
 * @property {Object|null} [layeredPlan]
 * @property {Object|null} [taskRecoveryState]
 * @property {string} [persistenceDir]
 * @property {Object|null} [layerContext]
 * @property {string[]|null} [allowedWritePaths]
 * @property {string|null} [existingWorkspace]
 * @property {boolean} [subWorkflow]
 * @property {boolean} [requireFullSelfCheck]
 * @property {boolean} [enableParallelSubWorkflows]
 * @property {number} [maxParallelWorkers]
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
 * @property {number} [maxTurns]
 * @property {number} [timeoutMs]
 * @property {number} [attempt]
 * @property {Object|null} [tracer]
 * @property {AbortSignal} [signal]
 * @property {string|Object|null} [projectProfile]
 * @property {string} [reviewDataDir]
 * @property {(event: Object) => void} [onProgress]
 * @property {(state: Object) => Promise<void>} [onSliceCheckpoint]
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

/** Attribute exact model calls to a single owning task, or record a shared stage total. */
function attributeStageModelCalls(ctx, taskIds, receiptsBefore) {
  const stageCalls = ctx.receipts.length - receiptsBefore;
  const attribution = taskIds.length === 1
    ? { modelCalls: stageCalls }
    : { modelCalls: null, sharedStageModelCalls: stageCalls };
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], ...attribution };
  }
  return stageCalls;
}

function markCodingRound(ctx, taskIds) {
  for (const tid of taskIds) {
    ctx.taskStatuses[tid] = { ...ctx.taskStatuses[tid], codingRounds: (ctx.taskStatuses[tid]?.codingRounds ?? 0) + 1 };
  }
}

function summarizeParallelLayers(layerCommits) {
  return layerCommits.filter(layer => layer.parallelExecution).map(layer => ({
    layer: layer.layer,
    ...layer.parallelExecution,
  }));
}

async function buildCoderFailureResult(ctx, error) {
  return {
    ...(ctx.designFailure && { designFailure: ctx.designFailure }),
    ...(ctx.scenarioFailure && { scenarioFailure: ctx.scenarioFailure }),
    status: 'failed',
    workspace: ctx.workspace,
    candidateCommit: null,
    sourceHash: null,
    shellHash: null,
    files: ctx.failedLayerFiles ?? await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile }).catch(() => []),
    summary: '',
    turns: ctx.turns,
    selfChecks: ctx.selfCheckHistory,
    codingChecklists: ctx.codingChecklists,
    toolCalls: ctx.toolLog,
    layerCommits: ctx.layerCommits,
    parallelLayers: summarizeParallelLayers(ctx.layerCommits),
    taskStatuses: ctx.taskStatuses,
    taskLedger: ctx.taskLedger,
    recoveryState: await persistCodingRecovery(ctx),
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
  return {
    requirements: options.requirements,
    spec: options.spec ?? null,
    taskPlan: options.taskPlan ?? null,
    layeredPlan: options.layeredPlan ?? null,
    layerContext: options.layerContext ?? null,
    allowedWritePaths: normalizeWriteScope(options.allowedWritePaths),
    subWorkflow: options.subWorkflow ?? false,
    requireFullSelfCheck: options.requireFullSelfCheck ?? !options.subWorkflow,
    enableParallelSubWorkflows: options.enableParallelSubWorkflows !== false,
    maxParallelWorkers: options.maxParallelWorkers ?? 3,
    feedback: options.feedback ?? null,
    initialFiles: options.taskRecoveryState?.files ?? options.initialFiles ?? [],
    baseCommit: options.baseCommit ?? null,
    baseWorkspace: options.baseWorkspace ?? null,
  };
}

const WIN_MAX_CANDIDATE_GIT_DIR_BYTES = 215;

async function resolveCoderWorkspace(rootDir, existingWorkspace) {
  if (!existingWorkspace) {
    const probe = path.join(rootDir, 'agentic-candidate-000000', '.git', 'worktrees', 'w-0123456789abcdef');
    if (process.platform === 'win32' && Buffer.byteLength(probe, 'utf8') > WIN_MAX_CANDIDATE_GIT_DIR_BYTES) {
      const shortRoot = await realpath(os.tmpdir());
      const shortProbe = path.join(shortRoot, 'tf-cand-000000', '.git', 'worktrees', 'w-0123456789abcdef');
      if (Buffer.byteLength(shortProbe, 'utf8') > WIN_MAX_CANDIDATE_GIT_DIR_BYTES) {
        throw new Error('Windows temp directory is too long for candidate Git metadata budget.');
      }
      return mkdtemp(path.join(shortRoot, 'tf-cand-'));
    }
    return mkdtemp(path.join(rootDir, 'agentic-candidate-'));
  }
  if (!path.isAbsolute(existingWorkspace)) throw new Error('existingWorkspace must be absolute.');
  const resolved = await realpath(existingWorkspace);
  const relative = path.relative(rootDir, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('existingWorkspace must be inside rootDir.');
  }
  return resolved;
}

function buildCoderRuntimeConfig(options, executable) {
  const projectProfile = resolveProjectProfile(options.projectProfile);
  return {
    projectProfile,
    executable,
    useSandbox: options.useSandbox ?? Boolean(executable),
    startRuntime: options.startRuntime ?? startWebRuntime,
    runTests: options.runTests ?? null,
    browserSmoke: options.browserSmoke ?? false,
    maxTurns: options.maxTurns ?? 14,
    attempt: options.attempt ?? 1,
    tracer: options.tracer ?? null,
    signal: options.signal,
  };
}

function resolveCoderExecutable(options) {
  return options.executable === undefined ? defaultSandboxExecutable() : options.executable;
}

function recoveryOptions(options) {
  return {
    taskRecoveryState: options.taskRecoveryState ?? null,
    persistenceDir: options.subWorkflow ? null : options.persistenceDir ?? options.rootDir,
    layerCommits: structuredClone(options.taskRecoveryState?.layerCommits ?? []),
    sliceTests: structuredClone(options.taskRecoveryState?.sliceTests ?? []),
  };
}

async function createCoderSession(options) {
  validateCoderOptions(options);
  const { llm, rootDir } = options;

  const executable = resolveCoderExecutable(options);
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  const canonicalRoot = await realpath(rootDir);
  const reviewDataDir = options.reviewDataDir ?? canonicalRoot;
  const checklistKnowledge = await readReviewKnowledge(reviewDataDir);
  if (options.existingWorkspace && options.initialFiles?.length) throw new Error('An existingWorkspace already contains its initial files.');
  const inputConfig = buildCoderInputConfig(options);
  const runtimeConfig = buildCoderRuntimeConfig(options, executable);
  const taskStatuses = initTaskStatuses(options.taskPlan);
  const tasksById = new Map((options.taskPlan?.tasks ?? []).map(t => [t.id, t]));
  const recovery = recoveryOptions(options);
  const taskLedger = hydrateTaskLedger(tasksById, taskStatuses, recovery.taskRecoveryState, options.layeredPlan);
  const workspace = await resolveCoderWorkspace(canonicalRoot, options.existingWorkspace);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('coding_timeout')), options.timeoutMs ?? 240_000);
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const receipts = [];
  const onProgress = options.onProgress ?? (() => {});

  const ctx = {
    ...inputConfig,
    ...runtimeConfig,
    ...recovery,
    llm,
    rootDir: canonicalRoot,
    timeout,
    onAbort,
    combinedSignal: controller.signal,
    onProgress,
    onSliceCheckpoint: options.onSliceCheckpoint,
    prepareSlice: options.prepareSlice,
    verifyIncrement: options.verifyIncrement,
    verifyHistory: options.verifyHistory,
    stopOnFirstFailure: options.stopOnFirstFailure === true,
    scenarios: options.scenarios ?? [],
    recoveryIndex: options.recoveryIndex ?? 0,
    retestTaskIds: options.retestTaskIds,
    probeStates: [],
    reviewDataDir,
    checklistKnowledge,
    codingChecklists: [],
    workspace,
    receipts,
    sandbox: null,
    sandboxReady: false,
    toolLog: [],
    selfCheckHistory: [],
    lastSelfCheckHash: null,
    lastSelfCheckPassed: false,
    turns: 0,
    tasksById,
    taskStatuses,
    taskLedger,
    stageChecklistStart: 0,
    preservedFiles: inputConfig.initialFiles,
    gitInitialized: Boolean(options.existingWorkspace),
    lastCommittedSha: options.baseCommit ?? null,
    lastShellHash: null,
    emitTaskStatuses() {
      if (Object.keys(taskStatuses).length) {
        onProgress({ phase: 'task_status', taskStatuses: structuredClone(taskStatuses) });
      }
    },
    async wrappedChat(opts) {
      const client = opts.role === 'repair' ? options.repairClient?.() ?? llm : llm;
      const res = await client.chat({ role: 'coding', ...opts, signal: controller.signal });
      if (res.receipt) receipts.push(res.receipt);
      return res;
    },
  };
  ctx.executeSelfCheck = () => recordStageCheck(ctx, ctx.activeSlice ? executeSliceCheck : executeSelfCheck);
  ctx.executeIncrementalLayerCheck = () => recordStageCheck(ctx, ctx.activeSlice ? executeSliceCheck : executeIncrementalLayerCheck);
  return ctx;
}

function hydrateTaskLedger(tasksById, taskStatuses, recovery, layeredPlan) {
  const layers = new Map(layeredPlan?.layers?.flatMap(layer => layer.taskIds.map(id => [id, layer.layer])));
  return Object.fromEntries([...tasksById].map(([id, task]) => {
    const restored = recovery?.taskLedger?.[id];
    const entry = restored ? structuredClone(restored) : newTaskLedgerEntry(task, layers.get(id));
    Object.assign(taskStatuses[id], recovery?.taskStatuses?.[id], entry);
    return [id, entry];
  }));
}

async function recordStageCheck(ctx, check) {
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const result = await check(ctx);
  ctx.lastStageCheck = { ...result, sourceHash: computeSourceHash(files, { profile: ctx.projectProfile }) };
  return result;
}

function startTasks(ctx, tasks, layer) {
  ctx.activeLayer = layer;
  for (const task of tasks) {
    updateTaskLedger(ctx, task.id, { ...newTaskLedgerEntry(task, layer), status: 'running' });
  }
  ctx.emitTaskStatuses();
}

async function toCodingResult(ctx, step) {
  return {
    failedResult: step.error ? await buildCoderFailureResult(ctx, step.error) : null,
    finishSummary: step.summary || '',
  };
}

async function runSingleLayerCoding(ctx) {
  const tasks = [...ctx.tasksById.values()];
  const baseFiles = ctx.preservedFiles;
  if (ctx.taskRecoveryState) assessRecoveryTasks(ctx, tasks, ctx.initialFiles);
  const pending = tasks.filter(task => !ctx.taskRecoveryState || !reusableTask(ctx, task, baseFiles));
  if (tasks.length && !pending.length) {
    return toCodingResult(ctx, { error: await checkRecoveredCandidate(ctx) });
  }
  const stageStart = Date.now();
  startTasks(ctx, pending, ctx.layerContext?.layer ?? 0);
  const message = ctx.attempt > 1
    ? `fix(rework-r${ctx.attempt}): address review and acceptance feedback`
    : 'feat(layer-0): complete single-layer candidate';
  const layerContext = ctx.layerContext ?? (ctx.taskRecoveryState ? {
    layer: 0, totalLayers: 1, isFinalLayer: true, tasks: pending, writePaths: pending.flatMap(task => task.writePaths ?? []),
  } : null);
  const hasPassedRecovery = Boolean(
    ctx.taskRecoveryState && Object.values(ctx.taskRecoveryState.taskLedger ?? {}).some(entry => entry.status === 'passed'),
  );
  const step = await runSerialTasks(ctx, pending, {
    stageMaxTurns: ctx.maxTurns, requireFullSelfCheck: ctx.requireFullSelfCheck, layerContext,
    allowUnverifiedTasks: !ctx.subWorkflow && !hasPassedRecovery,
  }, stageStart, message);
  recordLayerCommit(ctx, { layer: 0, taskIds: pending.map(task => task.id), message, stageStart, step });
  return toCodingResult(ctx, step);
}

async function readValidatedCoderFiles(ctx) {
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  const validate = ctx.requireFullSelfCheck ? validateWebDeliverySources : validateProjectFiles;
  return validate(files, { profile: ctx.projectProfile });
}

function buildLayerContextInfo(ctx, rawLayers, idx) {
  const layerDef = rawLayers[idx];
  const isFinalLayer = idx === rawLayers.length - 1;
  const layerTaskIds = layerDef.taskIds;
  const layerTasks = layerTaskIds.map(id => ctx.tasksById.get(id)).filter(Boolean);
  const layerWritePaths = [...new Set(layerTasks.flatMap(t => t.writePaths ?? []))];
  const remainingTaskCount = rawLayers.slice(idx).reduce((count, layer) => count + layer.taskIds.length, 0);
  return { layerDef, idx, totalLayers: rawLayers.length, isFinalLayer, layerTaskIds, layerTasks, layerWritePaths, remainingTaskCount };
}

function buildPreviousLayerSummaries(layerCommits) {
  return (layerCommits || []).map(item => ({
    layer: item.layer,
    taskIds: item.taskIds,
    commitSha: item.commitSha?.slice(0, 8) || null,
    message: item.message,
    fileCount: item.fileCount,
  }));
}

function resolveLayerTurnBudget(ctx, layerInfo) {
  const { isFinalLayer, layerTasks, remainingTaskCount, serialTasksRemaining } = layerInfo;
  const remainingTurns = ctx.maxTurns - ctx.turns;
  const proportionalTurns = Math.ceil((remainingTurns * Math.max(1, layerTasks.length)) / Math.max(1, remainingTaskCount));
  if (serialTasksRemaining) {
    const budget = Math.min(remainingTurns - serialTasksRemaining + 1, Math.max(8, proportionalTurns));
    if (budget < 1) throw new Error('Coding turn budget exhausted before all remaining serial tasks could run.');
    return budget;
  }
  if (isFinalLayer) return remainingTurns;
  const reservedForLater = Math.min(Math.max(2, layerInfo.totalLayers - layerInfo.idx - 1), Math.max(0, remainingTurns - 1));
  return Math.max(1, Math.min(remainingTurns - reservedForLater, Math.max(6, proportionalTurns)));
}

async function runSerialTasks(ctx, tasks, options, startedAt, message, reuse = false) {
  const taskIds = tasks.map(task => task.id);
  const baseFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  ctx.protectedRecoveryPaths = collectProtectedPaths(ctx, tasks, baseFiles);
  ctx.stageChecklistStart = ctx.codingChecklists.length;
  ctx.lastStageCheck = null;
  const receiptsBefore = ctx.receipts.length;
  let outcome;
  if (reuse) {
    const check = options.requireFullSelfCheck ? await ctx.executeSelfCheck() : await ctx.executeIncrementalLayerCheck();
    outcome = { ok: check.ok, error: check.ok ? null : check.error || 'Layer integration check failed.' };
  } else {
    markCodingRound(ctx, taskIds);
    outcome = await runCodingStageLoop(ctx, options);
  }
  const stageModelCalls = attributeStageModelCalls(ctx, taskIds, receiptsBefore);
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  verifyScopedCandidate(ctx, tasks, baseFiles, files);
  if (outcome.ok && ctx.retestTaskIds) {
    const ids = new Set(tasks.filter(t => ctx.retestTaskIds.includes(t.id)).flatMap(t => t.requirementIds));
    const impacted = ctx.scenarios.filter(tc => tc.reqIds.some(id => ids.has(id)));
    if (impacted.length) await checkScenarios(ctx, impacted, files, 'rework');
  }
  verifyRecoveryFiles(ctx.protectedRecoveryPaths, baseFiles, files);
  const assessed = await assessLayerTasks(ctx, tasks, files, baseFiles, { reuse });
  return freezeSerialTasks(ctx, { assessed, options, outcome, files, baseFiles, message, startedAt, stageModelCalls, reuse });
}

function collectProtectedPaths(ctx, tasks, baseFiles) {
  if (!ctx.taskRecoveryState) return new Set();
  const activePaths = new Set(tasks.flatMap(task => ownedTaskFiles(task, baseFiles).map(file => file.path)));
  const recovered = Object.values(ctx.taskLedger).filter(entry => entry.status === 'passed');
  return new Set(recovered.flatMap(entry => Object.keys(entry.fileHashes)).filter(file => !activePaths.has(file)));
}

function verifyRecoveryFiles(protectedPaths, before, after) {
  const prior = hashTaskFiles(before);
  const current = hashTaskFiles(after);
  const changed = [...protectedPaths].filter(file => prior[file] !== current[file]);
  if (changed.length) throw new Error(`Recovery changed verified candidate files: ${changed.join(', ')}`);
}

function verifyScopedCandidate(ctx, tasks, baseFiles, files) {
  if (!ctx.allowedWritePaths) return;
  const prior = hashTaskFiles(baseFiles);
  const current = hashTaskFiles(files);
  const changed = [...new Set([...Object.keys(prior), ...Object.keys(current)])];
  const outside = changed.filter(file => Object.hasOwn(prior, file) !== Object.hasOwn(current, file)
    || prior[file] !== current[file]).filter(file => !isWithinWriteScope(file, ctx.allowedWritePaths));
  if (outside.length) {
    throw new Error(`${tasks[0]?.id ?? 'Candidate'} changed files outside allowedWritePaths: ${outside.join(', ')}`);
  }
}

async function freezeSerialTasks(ctx, { assessed, options, outcome, files, baseFiles, message, startedAt, stageModelCalls, reuse }) {
  const failures = assessed.filter(item => !item.evidence.verified).map(({ task, evidence }) =>
    ({ id: task.id, reason: evidence.failureReason, evidence }));
  const passing = assessed.filter(item => item.evidence.verified);
  const strict = !options.allowUnverifiedTasks || !outcome.ok;
  const error = failures.length && strict
    ? [outcome.error, ...failures.map(failure => `${failure.id}: ${failure.reason}`)].filter(Boolean).join('; ')
    : outcome.error;
  const frozenFiles = error ? selectPassingFiles(baseFiles, passing) : files;
  if (error) await replaceCodingFiles(ctx, files, frozenFiles);
  if (!error || passing.length) {
    if (!error && options.requireFullSelfCheck) validateWebDeliverySources(frozenFiles, { profile: ctx.projectProfile });
    await freezeCandidate(ctx, frozenFiles, message);
    for (const item of passing) {
      recordTaskPass(ctx, item.task, item, ctx.lastCommittedSha, {
        durationMs: Date.now() - startedAt, ...(reuse && { preexistingFilesVerified: true }),
      });
    }
  }
  if (failures.length) markTaskFailures(ctx, failures);
  ctx.emitTaskStatuses();
  return { error, summary: outcome.summary, stageModelCalls };
}

function selectPassingFiles(baseFiles, passing) {
  const preserved = new Map(baseFiles.map(file => [file.path, file]));
  for (const { files } of passing) {
    for (const file of files) preserved.set(file.path, file);
  }
  return [...preserved.values()];
}

async function freezeCandidate(ctx, files, message) {
  await verifyWebShell({ workspace: ctx.workspace });
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace, files, commitMessage: message,
    baseCommit: ctx.gitInitialized ? null : ctx.baseCommit,
    baseWorkspace: ctx.gitInitialized ? null : ctx.baseWorkspace,
    appendCommit: ctx.gitInitialized, signal: ctx.combinedSignal,
  });
  ctx.gitInitialized = true;
  ctx.lastCommittedSha = committed.candidateCommit;
  ctx.lastShellHash = committed.shellHash;
  ctx.preservedFiles = files;
}

function recordLayerCommit(ctx, { layer, taskIds, message, stageStart, step }) {
  const previousIndex = ctx.layerCommits.findIndex(entry => entry.layer === layer);
  const previous = ctx.layerCommits[previousIndex];
  const passed = taskIds.filter(id => ctx.taskLedger[id].status === 'passed');
  if (!ctx.lastCommittedSha || (step.error && !passed.length)) return;
  const parallelExecution = step.parallelExecution ?? previous?.parallelExecution;
  const entry = {
    layer, taskIds: [...new Set([...(previous?.taskIds ?? []), ...(step.error ? passed : taskIds)])],
    commitSha: ctx.lastCommittedSha, message, fileCount: ctx.preservedFiles.length,
    durationMs: Date.now() - stageStart, stageModelCalls: step.stageModelCalls,
    ...(parallelExecution && { parallelExecution }),
  };
  if (previousIndex < 0) ctx.layerCommits.push(entry);
  else ctx.layerCommits[previousIndex] = entry;
}

async function runSerialLayer(ctx, info, upstreamLockedFiles, startedAt, message) {
  const { layerDef, isFinalLayer, layerTasks, layerTaskIds } = info;
  const files = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
  ctx.stageChecklistStart = ctx.codingChecklists.length;
  const reuse = info.idx > 0 && !info.afterParallel && !ctx.taskRecoveryState && layerTasks.length
    && (await assessLayerTasks(ctx, layerTasks, files, files, { reuse: true, stageCheck: null })).every(item => item.evidence.verified);
  if (reuse) {
    ctx.tracer?.log('coding', 'warn', 'layer_preexisting_files', `Layer ${layerDef.layer}: rechecking evidence for ${layerTaskIds.join(', ')}.`);
  }
  return runSerialTasks(ctx, layerTasks, {
    stageMaxTurns: reuse ? 0 : resolveLayerTurnBudget(ctx, info),
    requireFullSelfCheck: isFinalLayer && !info.afterParallel,
    layerContext: {
      layer: layerDef.layer, totalLayers: info.totalLayers, isFinalLayer: isFinalLayer && !info.afterParallel,
      tasks: layerTasks, writePaths: info.layerWritePaths,
      upstreamLockedFiles: [...upstreamLockedFiles],
      previousLayerCommits: buildPreviousLayerSummaries(ctx.layerCommits),
    },
  }, startedAt, message, Boolean(reuse));
}

async function runParallelLayerOrSerial(ctx, info, upstreamLockedFiles, startedAt, message) {
  const started = ctx.turns;
  const parallel = info.idx > 0 && ctx.enableParallelSubWorkflows
    ? await runGreenfieldParallelLayer(ctx, info, upstreamLockedFiles, startedAt)
    : null;
  if (!parallel) return runSerialLayer(ctx, info, upstreamLockedFiles, startedAt, message);

  const step = { error: parallel.error, summary: '', parallelExecution: parallel, stageModelCalls: ctx.turns - started };
  if (step.error) return step;
  const parallelIds = new Set(parallel.workers.map(worker => worker.taskId));
  const remaining = info.layerTasks.filter(task => !parallelIds.has(task.id));
  for (const [index, task] of remaining.entries()) {
    const serial = await runSerialLayer(ctx, {
      ...info, afterParallel: true, layerTasks: [task], layerTaskIds: [task.id],
      layerWritePaths: task.writePaths ?? [],
      remainingTaskCount: info.remainingTaskCount - parallelIds.size - index,
      serialTasksRemaining: remaining.length - index,
    }, upstreamLockedFiles, startedAt, message);
    Object.assign(step, { error: serial.error, summary: serial.summary, stageModelCalls: ctx.turns - started });
    if (step.error) return step;
  }
  const check = info.isFinalLayer ? await ctx.executeSelfCheck() : await ctx.executeIncrementalLayerCheck();
  if (!check.ok) step.error = check.error || 'Parallel layer integration check failed.';
  return step;
}

async function executeLayer(ctx, info, upstreamLockedFiles) {
  const stageStart = Date.now();
  const layer = info.layerDef.layer;
  const message = `feat(layer-${layer}): ${info.layerTaskIds.join(', ')}${info.isFinalLayer ? ' (integration)' : ''}`;
  startTasks(ctx, info.layerTasks, layer);
  try {
    const step = await runParallelLayerOrSerial(ctx, info, upstreamLockedFiles, stageStart, message);
    for (const task of info.layerTasks) {
      if (ctx.taskLedger[task.id].status === 'running') updateTaskLedger(ctx, task.id, newTaskLedgerEntry(task, layer));
    }
    recordLayerCommit(ctx, { layer, taskIds: info.layerTaskIds, message, stageStart, step });
    for (const file of ctx.preservedFiles) upstreamLockedFiles.add(file.path);
    if (!step.error) await persistTaskLedger(ctx);
    return toCodingResult(ctx, step);
  } catch (cause) {
    const error = scrubHostPaths(cause.message, ctx.workspace);
    markTaskFailures(ctx, info.layerTaskIds.map(id => ({ id, reason: error })));
    return toCodingResult(ctx, { error });
  }
}

async function checkRecoveredCandidate(ctx) {
  const check = await ctx.executeSelfCheck();
  if (!check.ok) return check.error || 'Final integration self-check failed.';
  if (!ctx.gitInitialized) await freezeCandidate(ctx, ctx.preservedFiles, 'Restore verified candidate files');
  return null;
}

async function runLayeredCoding(ctx, rawLayers) {
  const upstreamLockedFiles = new Set();
  let finishSummary = '';
  if (ctx.taskRecoveryState) assessRecoveryTasks(ctx, [...ctx.tasksById.values()], ctx.initialFiles);
  for (let idx = 0; idx < rawLayers.length; idx += 1) {
    const info = buildLayerContextInfo(ctx, rawLayers, idx);
    const pending = info.layerTasks.filter(task => !ctx.taskRecoveryState || !reusableTask(ctx, task, ctx.preservedFiles));
    if (!pending.length) {
      for (const file of ctx.preservedFiles) upstreamLockedFiles.add(file.path);
      if (info.isFinalLayer) return toCodingResult(ctx, { error: await checkRecoveredCandidate(ctx), summary: finishSummary });
      continue;
    }
    const step = await executeLayer(ctx, {
      ...info, layerTasks: pending, layerTaskIds: pending.map(task => task.id),
      layerWritePaths: [...new Set(pending.flatMap(task => task.writePaths ?? []))],
    }, upstreamLockedFiles);
    if (step.failedResult) return step;
    finishSummary = step.finishSummary || finishSummary;
  }
  return { failedResult: null, finishSummary };
}

async function verifySliceWorkingTree(ctx) {
  const git = args => runCandidateGit(ctx.workspace, args, { signal: ctx.combinedSignal });
  const { stdout: head } = await git(['rev-parse', 'HEAD']);
  if (head.trim() !== ctx.lastCommittedSha) throw new Error('Candidate HEAD moved during vertical slice execution.');
  const { stdout } = await git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all']);
  const paths = stdout.split('\0').filter(Boolean).map(line => line.slice(3));
  const outside = paths.filter(file => !ctx.allowedWritePaths.includes(file));
  if (outside.length) throw new Error('Candidate changed files outside allowedWritePaths: ' + outside.join(', '));
}

function resolveSliceSeamPaths(ctx, task, publicOnly) {
  if (!publicOnly) return [];
  const entryFile = resolveProjectProfile(ctx.projectProfile).entryFile || 'src/app.mjs';
  if (task.writePaths.includes(entryFile)) return [];
  return ctx.preservedFiles?.some(file => file.path === entryFile) ? [entryFile] : [];
}

function createSliceContext(ctx, task, index, tasks, priorTestInventory) {
  const isFinal = index === tasks.length - 1;
  const publicOnly = task.writePaths.some(file => file.startsWith('public/'))
    && task.writePaths.every(file => file.startsWith('public/') || file === task.ownedTestPath);
  const seamWritePaths = resolveSliceSeamPaths(ctx, task, publicOnly);
  return {
    task, priorTestInventory, final: isFinal, publicOnly, seamWritePaths,
    integration: index === 0 || isFinal || publicOnly,
    probeBrowser: isFinal || publicOnly, requireBrowserProbe: publicOnly && !task.ownedTestPath && ctx.browserSmoke,
  };
}

async function commitVerifiedSlice(ctx, task, files, message, seamWritePaths = []) {
  const parentCommit = ctx.lastCommittedSha;
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace, files, commitMessage: message, appendCommit: true, signal: ctx.combinedSignal,
  });
  try {
    await verifySliceCommitScope(ctx, task, parentCommit, committed.candidateCommit, seamWritePaths);
  } catch (cause) {
    await runCandidateGit(ctx.workspace, ['update-ref', 'HEAD', parentCommit, committed.candidateCommit]);
    throw cause;
  }
  ctx.lastCommittedSha = committed.candidateCommit;
  ctx.lastShellHash = committed.shellHash;
  ctx.preservedFiles = files;
  return parentCommit;
}

async function checkScenarios(ctx, plan, files, id) {
  try {
    return await runFrozenChecks(ctx, plan, files, id + '-a' + ctx.attempt + '-r' + ctx.recoveryIndex);
  } catch (error) {
    ctx.scenarioFailure = error.result ?? { stage: id, error: error.message };
    throw error;
  }
}

async function independentSliceCheck(ctx, task, tasks, files, check, repair) {
  if (ctx.verifyIncrement) {
    try {
      const { unit, summary } = await ctx.verifyIncrement({
        task, tasks, files, sourceHash: check.sourceHash, units: ctx.sliceTests,
        previousFiles: ctx.preservedFiles, draft: ctx.activeSlice.draft, repair,
        probeStates: ctx.probeStates, signal: ctx.combinedSignal,
      });
      check.independent = summary;
      return unit;
    } catch (cause) {
      ctx.scenarioFailure = cause.result ?? { stage: task.id, sourceHash: check.sourceHash, error: cause.message };
      throw cause;
    }
  }
  const ready = readyScenarios(ctx.scenarios, tasks, tasks.slice(0, tasks.indexOf(task) + 1).map(item => item.id));
  if (ready.length) check.independent = await checkScenarios(ctx, ready, files, task.id);
  check.pendingScenarios = ctx.scenarios.filter(item => !ready.includes(item)).map(item => item.id);
}

async function buildAndCheckSlice(ctx, { task, index, tasks }, repair) {
  const { seamWritePaths, integration } = ctx.activeSlice;
  const layer = ctx.taskLedger[task.id].layer;
  ctx.activeSlice.repair = repair?.proof;
  ctx.sourceRefs = new Map();
  ctx.stageChecklistStart = ctx.codingChecklists.length;
  ctx.lastStageCheck = null;
  const step = await runCodingStageLoop(ctx, {
    stageMaxTurns: ctx.maxTurns, requireFullSelfCheck: integration,
    layerContext: {
      layer, totalLayers: tasks.length, isFinalLayer: index === tasks.length - 1, tasks: [task],
      writePaths: task.writePaths, seamWritePaths, sliceId: task.sliceId, ownedTestPath: task.ownedTestPath,
      requireBrowserProbe: ctx.activeSlice.requireBrowserProbe,
      previousLayerCommits: buildPreviousLayerSummaries(ctx.layerCommits),
    },
  });
  if (!step.ok) throw new Error(step.error);
  const files = await readValidatedCoderFiles(ctx);
  const check = await ctx.executeIncrementalLayerCheck();
  if (!check.ok) throw new Error(check.error ?? 'Vertical slice check failed before commit.');
  const [assessment] = await assessLayerTasks(ctx, [task], files, ctx.preservedFiles);
  if (!assessment.evidence.verified) throw new Error(task.id + ': ' + assessment.evidence.failureReason);
  await verifySliceWorkingTree(ctx);
  const unit = await independentSliceCheck(ctx, task, tasks, files, check, repair);
  return { step, files, check, assessment, unit };
}

async function checkedSlice(ctx, slice) {
  try {
    return await buildAndCheckSlice(ctx, slice);
  } catch (cause) {
    ctx.combinedSignal.throwIfAborted();
    if (ctx.stopOnFirstFailure || !cause.repair) throw cause;
    const { proof } = cause.repair;
    ctx.onProgress({ phase: 'slice_repair', taskId: slice.task.id });
    ctx.tracer?.log('coding', 'warn', 'slice_repair', slice.task.id + ' 修复 ' + proof.path, JSON.stringify(proof));
    markCodingRound(ctx, [slice.task.id]);
    // A repair cannot loop back into the catch. A second failure is terminal.
    const result = await buildAndCheckSlice(ctx, slice, cause.repair);
    ctx.scenarioFailure = null;
    return result;
  }
}

async function executeVerticalSlice(ctx, { task, index, tasks, priorTestInventory, planRevision }) {
  const startedAt = Date.now();
  const layer = ctx.taskLedger[task.id].layer;
  ctx.activeSlice = createSliceContext(ctx, task, index, tasks, priorTestInventory);
  const { seamWritePaths } = ctx.activeSlice;
  ctx.allowedWritePaths = [...task.writePaths, ...seamWritePaths];
  startTasks(ctx, [task], layer);
  markCodingRound(ctx, [task.id]);
  if (ctx.prepareSlice) {
    try {
      ctx.activeSlice.draft = await ctx.prepareSlice({ task, tasks, units: ctx.sliceTests, signal: ctx.combinedSignal });
    } catch (cause) {
      ctx.designFailure = { taskId: task.id, phase: 'slice_design' };
      throw cause;
    }
  }
  const receiptsBefore = ctx.receipts.length;
  const { step, files, check, assessment, unit } = await checkedSlice(ctx, { task, index, tasks });
  const stageModelCalls = attributeStageModelCalls(ctx, [task.id], receiptsBefore);
  const message = 'feat(' + task.id + '): implement vertical business slice ' + task.sliceId;
  const parentCommit = await commitVerifiedSlice(ctx, task, files, message, seamWritePaths);
  if (unit) ctx.sliceTests.push(unit);
  const seamFiles = files.filter(file => seamWritePaths.includes(file.path));
  recordTaskPass(ctx, task, assessment, ctx.lastCommittedSha, { durationMs: Date.now() - startedAt }, {
    planRevision, parentCommit, sourceHash: check.sourceHash, shellHash: check.shellHash,
    ownedTestHash: check.testInventory[task.ownedTestPath]?.hash ?? null,
    ...(seamWritePaths.length ? { seamWritePaths, fileHashes: hashTaskFiles([...assessment.files, ...seamFiles]) } : {}),
    priorTestInventory, checkEvidence: { ...check, ...(ctx.activeSlice.browserProbe && { browserProbe: ctx.activeSlice.browserProbe }) },
  });
  ctx.layerCommits.push({
    layer, taskId: task.id, taskIds: [task.id], sliceId: task.sliceId,
    commitSha: ctx.lastCommittedSha, message, fileCount: files.length, stageModelCalls,
    durationMs: Date.now() - startedAt,
  });
  ctx.emitTaskStatuses();
  const state = await persistCodingRecovery(ctx);
  await ctx.onSliceCheckpoint?.(state);
  return { summary: step.summary, testInventory: check.testInventory };
}

function resolveVerticalTasks(ctx, plan) {
  const structure = validateTaskDagStructure({
    planningPolicy: plan.planningPolicy, strictAcceptance: true, rawTasks: plan.tasks, tasks: plan.tasks, spec: ctx.spec ?? {},
  });
  if (!structure.ok) throw new Error(structure.sliceErrors?.join(' ') || 'Invalid vertical slice DAG.');
  return analyzeTaskDag(plan.tasks).layers.flat().map(id => ctx.tasksById.get(id));
}

async function verifyRecoveredIntegration(ctx, tasks, inventory) {
  const task = tasks.at(-1);
  ctx.allowedWritePaths = task.writePaths;
  ctx.activeSlice = createSliceContext(ctx, task, tasks.length - 1, tasks, inventory);
  const check = await ctx.executeSelfCheck();
  if (!check.ok) throw new Error(check.error ?? 'Recovered final slice failed integration.');
}

async function runVerticalSlices(ctx) {
  const planRevision = ctx.taskPlan.planRevision ?? null;
  const tasks = resolveVerticalTasks(ctx, ctx.taskPlan);
  const entries = await verifySliceRecovery(ctx, tasks, planRevision);
  ctx.verifyHistory?.(ctx.sliceTests, entries);
  if (!ctx.gitInitialized) await freezeCandidate(ctx, ctx.preservedFiles, 'Initialize candidate baseline');
  ctx.verifySliceScope = () => verifySliceWorkingTree(ctx);
  let priorTestInventory = entries.at(-1)?.checkEvidence?.testInventory ?? {};
  let finishSummary = '';
  for (let index = entries.length; index < tasks.length; index += 1) {
    ctx.combinedSignal.throwIfAborted();
    const task = tasks[index];
    const result = await executeVerticalSlice(ctx, { task, index, tasks, priorTestInventory, planRevision });
    priorTestInventory = result.testInventory;
    finishSummary = result.summary || finishSummary;
  }
  if (entries.length === tasks.length) await verifyRecoveredIntegration(ctx, tasks, priorTestInventory);
  return { failedResult: null, finishSummary };
}

async function prepareCoderWorkspace(ctx) {
  ctx.combinedSignal.throwIfAborted();
  await restoreRecoveryWorkspace(ctx);
  await installWebShell({ workspace: ctx.workspace });
  if (!ctx.restoredCandidateBundle && Array.isArray(ctx.initialFiles) && ctx.initialFiles.length) {
    await applyProjectFiles({
      workspace: ctx.workspace,
      files: ctx.taskRecoveryState ? ctx.initialFiles : validateWebDeliverySources(ctx.initialFiles, { profile: ctx.projectProfile }),
      profile: ctx.projectProfile,
    });
  }
  if (ctx.useSandbox && (!ctx.runTests || ctx.taskPlan?.planningPolicy === 'vertical_slices')) {
    ctx.sandbox = createWindowsSandbox({ executable: ctx.executable });
    await ctx.sandbox.preflight({ workspace: ctx.workspace, signal: ctx.combinedSignal });
    ctx.sandboxReady = true;
  }
}

function resolveCodingLayers(ctx) {
  const layers = ctx.layeredPlan?.layers;
  if (Array.isArray(layers) && layers.length >= 2 && (ctx.taskRecoveryState || (ctx.attempt === 1 && !ctx.feedback))) {
    return layers;
  }
  return null;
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

async function buildCoderCompletedResult(ctx, validatedFiles, finishSummary) {
  return {
    status: 'completed',
    workspace: ctx.workspace,
    candidateCommit: ctx.lastCommittedSha,
    sourceHash: computeSourceHash(validatedFiles, { profile: ctx.projectProfile }),
    shellHash: ctx.lastShellHash,
    files: validatedFiles,
    summary: finishSummary,
    probeStates: ctx.probeStates,
    ...(ctx.sliceTests.length && { sliceTests: ctx.sliceTests }),
    turns: ctx.turns,
    selfChecks: ctx.selfCheckHistory,
    codingChecklists: ctx.codingChecklists,
    toolCalls: ctx.toolLog,
    layerCommits: ctx.layerCommits,
    parallelLayers: summarizeParallelLayers(ctx.layerCommits),
    taskStatuses: ctx.taskStatuses,
    taskLedger: ctx.taskLedger,
    recoveryState: await persistCodingRecovery(ctx),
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
  const ctx = await createCoderSession(options);
  try {
    await prepareCoderWorkspace(ctx);
    ctx.preservedFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
    const rawLayers = resolveCodingLayers(ctx);
    const useVerticalSlices = ctx.taskPlan?.planningPolicy === 'vertical_slices'
      && (Boolean(ctx.taskRecoveryState) || (ctx.attempt === 1 && !ctx.feedback));
    const { failedResult, finishSummary } = useVerticalSlices
      ? await runVerticalSlices(ctx)
      : await (rawLayers ? runLayeredCoding(ctx, rawLayers) : runSingleLayerCoding(ctx));
    if (failedResult) return failedResult;

    await collectChangedLoc(ctx);
    const validatedFiles = await readValidatedCoderFiles(ctx);
    return buildCoderCompletedResult(ctx, validatedFiles, finishSummary);
  } catch (cause) {
    const error = scrubHostPaths(cause?.message ?? 'Coding agent failed unexpectedly.', ctx.workspace);
    const running = Object.values(ctx.taskLedger).filter(entry => entry.status === 'running');
    markTaskFailures(ctx, running.map(entry => ({ id: entry.taskId, reason: error })));
    return buildCoderFailureResult(ctx, error);
  } finally {
    clearTimeout(ctx.timeout);
    ctx.signal?.removeEventListener('abort', ctx.onAbort);
  }
}
