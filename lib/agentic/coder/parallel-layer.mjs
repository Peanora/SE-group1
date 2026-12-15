import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { cleanupWorkspace, commitCandidateWorkspace } from './workspace.mjs';
import { executeIncrementalLayerCheck, executeSelfCheck, runCodingStageLoop } from './stage-loop.mjs';
import { saveParallelIncrement } from './increments.mjs';
import { foldWritePath, isPathInWriteScope } from './parallel-plan.mjs';

const roundMetric = value => Number(Number(value).toFixed(2));

async function provisionWorkerWorkspace(ctx, baseFiles) {
  const parentDir = path.dirname(ctx.workspace);
  const canonicalParent = await realpath(parentDir);
  const workerWorkspace = await mkdtemp(path.join(canonicalParent, 'agentic-worker-'));
  if (!ctx.filePolicy) {
    await installWebShell({ workspace: workerWorkspace });
  }
  if (baseFiles.length) {
    await applyProjectFiles({ workspace: workerWorkspace, files: baseFiles, policy: ctx.filePolicy });
  }
  if (!ctx.filePolicy && ctx.sandboxReady && ctx.sandbox && !ctx.runTests) {
    await ctx.sandbox.preflight({ workspace: workerWorkspace, signal: ctx.combinedSignal });
  }
  return workerWorkspace;
}

function createWorkerContext(ctx, { task, workerWorkspace, stageMaxTurns }) {
  const workerReceipts = [];
  const workerCtx = {
    rawLlm: ctx.rawLlm,
    stackProfile: ctx.stackProfile,
    filePolicy: ctx.filePolicy,
    requirements: ctx.requirements,
    retryNote: ctx.retryNote,
    spec: ctx.spec,
    requirementCoverage: ctx.requirementCoverage,
    requirementsBaseline: ctx.requirementsBaseline,
    taskPlan: ctx.taskPlan,
    testPlan: ctx.testPlan,
    layeredPlan: null,
    feedback: null,
    draft: null,
    draftBase: null,
    draftFeedback: null,
    frozenRepair: false,
    pendingProbeError: null,
    postMergeDiagnostics: null,
    initialFiles: [],
    baseCommit: ctx.lastCommittedSha,
    baseWorkspace: null,
    executable: ctx.executable,
    useSandbox: ctx.useSandbox,
    startRuntime: ctx.startRuntime,
    runTests: ctx.runTests,
    browserSmoke: false,
    requireUnitTests: false,
    maxTurns: stageMaxTurns,
    maxTurnsPerTask: stageMaxTurns,
    borrowForIntegration: false,
    attempt: ctx.attempt,
    tracer: ctx.tracer,
    signal: ctx.signal,
    combinedSignal: ctx.combinedSignal,
    onProgress: detail => {
      if (detail?.phase !== 'task_status') {
        ctx.onProgress({ ...detail, taskId: task.id, parallelWorker: true });
      }
    },
    workspace: workerWorkspace,
    receipts: workerReceipts,
    sandbox: ctx.sandbox,
    sandboxReady: ctx.sandboxReady,
    toolLog: [],
    selfCheckHistory: [],
    lastSelfCheckHash: null,
    lastSelfCheckPassed: false,
    lastIncrementalCheck: null,
    turns: 0,
    tasksById: ctx.tasksById,
    taskStatuses: {},
    layerCommits: [],
    gitInitialized: false,
    lastCommittedSha: ctx.lastCommittedSha,
    lastShellHash: ctx.lastShellHash,
    strictWriteScope: true,
    parallelWorker: true,
    allowedWritePaths: Array.isArray(task.writePaths) ? [...task.writePaths] : [],
    emitTaskStatuses() {},
    async wrappedChat(opts) {
      const res = await ctx.rawLlm.chat({ ...opts, signal: ctx.combinedSignal, role: 'coding' });
      if (res.receipt) workerReceipts.push(res.receipt);
      return res;
    },
  };
  workerCtx.executeSelfCheck = () => executeSelfCheck(workerCtx);
  workerCtx.executeIncrementalLayerCheck = () => executeIncrementalLayerCheck(workerCtx);
  return workerCtx;
}

export function computeWorkerDelta(baseFiles, workerFiles) {
  const baseByPath = new Map(baseFiles.map(f => [f.path, f.content]));
  const workerByPath = new Map(workerFiles.map(f => [f.path, f.content]));
  const addedOrModified = [];
  const deleted = [];
  for (const [filePath, content] of workerByPath) {
    if (baseByPath.get(filePath) !== content) {
      addedOrModified.push({ path: filePath, content });
    }
  }
  for (const filePath of baseByPath.keys()) {
    if (!workerByPath.has(filePath)) deleted.push(filePath);
  }
  const touchedPaths = [...addedOrModified.map(f => f.path), ...deleted].sort();
  return { addedOrModified, deleted, touchedPaths };
}

export function verifyWorkerWriteScope(task, delta) {
  const scope = Array.isArray(task?.writePaths) ? task.writePaths : [];
  if (!delta.touchedPaths.length) {
    return { ok: false, error: `Parallel worker ${task.id} produced no file changes.` };
  }
  const outside = delta.touchedPaths.filter(filePath => !isPathInWriteScope(filePath, scope));
  if (outside.length) {
    return {
      ok: false,
      error: `Parallel worker ${task.id} modified files outside allowed writePaths: ${outside.join(', ')}`,
    };
  }
  return { ok: true, error: null };
}

/**
 * Deterministically merge pairwise write-disjoint worker deltas onto baseFiles.
 * Any overlapping path is rejected fail-closed and returned in `conflictWorkers`
 * without corrupting already-applied workers.
 */
export function mergeWorkerDeltas(baseFiles, succeededWorkers) {
  const sorted = [...succeededWorkers].sort((a, b) => a.task.id.localeCompare(b.task.id));
  const mergedMap = new Map(baseFiles.map(f => [f.path, f.content]));
  const claimedFolded = new Map();
  const appliedWorkers = [];
  const conflictWorkers = [];
  const conflictPaths = [];

  for (const worker of sorted) {
    const overlap = worker.delta.touchedPaths.filter(p => claimedFolded.has(foldWritePath(p)));
    if (overlap.length) {
      conflictPaths.push(...overlap);
      conflictWorkers.push({
        ...worker,
        ok: false,
        error: `Parallel merge conflict on ${overlap.join(', ')} (already modified by ${overlap.map(p => claimedFolded.get(foldWritePath(p))).join(', ')})`,
      });
      continue;
    }
    for (const file of worker.delta.addedOrModified) {
      mergedMap.set(file.path, file.content);
      claimedFolded.set(foldWritePath(file.path), worker.task.id);
    }
    for (const delPath of worker.delta.deleted) {
      mergedMap.delete(delPath);
      claimedFolded.set(foldWritePath(delPath), worker.task.id);
    }
    appliedWorkers.push(worker);
  }

  const mergedFiles = [...mergedMap.entries()]
    .map(([filePath, content]) => ({ path: filePath, content }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { mergedFiles, appliedWorkers, conflictWorkers, conflictPaths: [...new Set(conflictPaths)] };
}

async function executeOneParallelWorker(ctx, { task, layer, index, total, baseFiles, stageMaxTurns }) {
  const startedAt = Date.now();
  let workerWorkspace = null;
  let workerCtx = null;
  try {
    workerWorkspace = await provisionWorkerWorkspace(ctx, baseFiles);
    workerCtx = createWorkerContext(ctx, { task, workerWorkspace, stageMaxTurns });
    const layerContext = {
      layer,
      task,
      index,
      total,
      isFinalLayer: false,
      strictWriteScope: true,
      parallelWorker: true,
    };
    const outcome = await runCodingStageLoop(workerCtx, {
      stageMaxTurns,
      requireFullSelfCheck: false,
      layerContext,
    });
    const durationMs = Date.now() - startedAt;
    if (!outcome.ok) {
      return {
        task, ok: false, durationMs, turns: workerCtx.turns,
        receipts: workerCtx.receipts, toolLog: workerCtx.toolLog,
        error: outcome.error || `Parallel worker ${task.id} failed.`,
      };
    }
    const workerFiles = await readProjectFiles(workerWorkspace, ctx.filePolicy);
    const delta = computeWorkerDelta(baseFiles, workerFiles);
    const scopeCheck = verifyWorkerWriteScope(task, delta);
    if (!scopeCheck.ok) {
      return {
        task, ok: false, durationMs, turns: workerCtx.turns,
        receipts: workerCtx.receipts, toolLog: workerCtx.toolLog,
        error: scopeCheck.error,
      };
    }
    return {
      task, ok: true, durationMs, turns: workerCtx.turns,
      receipts: workerCtx.receipts, toolLog: workerCtx.toolLog,
      delta, summary: outcome.summary || '', error: null,
    };
  } catch (cause) {
    return {
      task, ok: false, durationMs: Date.now() - startedAt,
      turns: workerCtx?.turns ?? 0,
      receipts: workerCtx?.receipts ?? [],
      toolLog: workerCtx?.toolLog ?? [],
      error: cause?.message || `Parallel worker ${task.id} crashed.`,
    };
  } finally {
    await cleanupWorkspace(workerWorkspace);
  }
}

function foldWorkerEvidence(ctx, outcomes) {
  const ordered = [...outcomes].sort((a, b) => a.task.id.localeCompare(b.task.id));
  for (const item of ordered) {
    ctx.turns += item.turns;
    ctx.receipts.push(...item.receipts);
    for (const entry of item.toolLog) {
      ctx.toolLog.push({ ...entry, taskId: item.task.id, parallelWorker: true });
    }
    const prev = ctx.taskStatuses[item.task.id] ?? {};
    ctx.taskStatuses[item.task.id] = {
      ...prev,
      modelCalls: roundMetric((prev.modelCalls ?? 0) + item.receipts.length),
      codingRounds: (prev.codingRounds ?? 0) + 1,
    };
  }
}

async function applyMergedTreeToWorkspace(ctx, mergedFiles) {
  const validated = validateProjectFiles(mergedFiles, ctx.filePolicy);
  const keep = new Set(validated.map(f => f.path));
  for (const prior of await readProjectFiles(ctx.workspace, ctx.filePolicy)) {
    if (!keep.has(prior.path)) {
      await unlink(path.join(ctx.workspace, ...prior.path.split('/')));
    }
  }
  await applyProjectFiles({ workspace: ctx.workspace, files: validated, policy: ctx.filePolicy });
  if (!ctx.filePolicy) await verifyWebShell({ workspace: ctx.workspace });
  return validated;
}

function ensureParallelTelemetry(ctx) {
  ctx.parallelTelemetry ??= {
    enabled: true,
    maxParallelDevs: ctx.maxParallelDevs ?? 2,
    batches: [],
    totalParallelTasks: 0,
    succeededInParallel: 0,
    fallbackToSerial: 0,
    mergeConflicts: 0,
    contractChecks: [],
    wallClockSavedEstimateMs: 0,
  };
  return ctx.parallelTelemetry;
}

async function commitParallelBatch(ctx, { layer, appliedWorkers, mergedFiles, batchId, wallDurationMs }) {
  const validated = await applyMergedTreeToWorkspace(ctx, mergedFiles);
  const appliedIds = appliedWorkers.map(w => w.task.id);
  const message = `feat(layer-${layer}): parallel [${appliedIds.join(', ')}]`;
  const committed = await commitCandidateWorkspace({
    workspace: ctx.workspace,
    files: validated,
    baseCommit: ctx.gitInitialized ? null : ctx.baseCommit,
    baseWorkspace: ctx.gitInitialized ? null : ctx.baseWorkspace,
    commitMessage: message,
    appendCommit: ctx.gitInitialized,
    skipShell: Boolean(ctx.filePolicy),
    signal: ctx.combinedSignal,
  });
  ctx.gitInitialized = true;
  ctx.lastCommittedSha = committed.candidateCommit;
  ctx.lastShellHash = committed.shellHash;
  ctx.layerCommits.push({
    layer,
    taskIds: appliedIds,
    commitSha: committed.candidateCommit,
    message,
    fileCount: validated.length,
    durationMs: wallDurationMs,
    parallelBatchId: batchId,
  });
  for (const worker of appliedWorkers) {
    ctx.taskStatuses[worker.task.id] = {
      ...ctx.taskStatuses[worker.task.id],
      status: 'passed',
      layer,
      commitSha: committed.candidateCommit,
      writtenFiles: worker.delta.touchedPaths,
      durationMs: worker.durationMs,
      executionMode: 'parallel',
      parallelBatchId: batchId,
    };
  }
  ctx.emitTaskStatuses();
  await saveParallelIncrement(ctx, { layer, taskIds: appliedIds }, validated);
  return { commitSha: committed.candidateCommit, validated };
}

function recordBatchTelemetry(ctx, { batchId, layer, tasks, appliedWorkers, allFailed, conflictPaths, commitSha, wallDurationMs, contractCheck }) {
  const telemetry = ensureParallelTelemetry(ctx);
  const sumWorkerMs = appliedWorkers.reduce((sum, w) => sum + (w.durationMs || 0), 0);
  const savedMs = Math.max(0, sumWorkerMs - wallDurationMs);
  const batchRecord = {
    batchId,
    layer,
    requestedTaskIds: tasks.map(t => t.id),
    appliedTaskIds: appliedWorkers.map(w => w.task.id),
    fallbackTaskIds: allFailed.map(f => f.task.id),
    conflictPaths,
    commitSha,
    wallDurationMs,
    estimatedSavedMs: savedMs,
    contractIssueCount: contractCheck?.issues?.length ?? 0,
  };
  telemetry.batches.push(batchRecord);
  telemetry.totalParallelTasks += tasks.length;
  telemetry.succeededInParallel += appliedWorkers.length;
  telemetry.fallbackToSerial += allFailed.length;
  telemetry.mergeConflicts += conflictPaths.length;
  telemetry.wallClockSavedEstimateMs += savedMs;
  if (contractCheck) telemetry.contractChecks.push({ batchId, layer, ...contractCheck });
  return batchRecord;
}

function normalizeSettledOutcomes(settled, tasks, batchStartedAt) {
  return settled.map((item, idx) => (
    item.status === 'fulfilled'
      ? item.value
      : {
        task: tasks[idx],
        ok: false,
        durationMs: Date.now() - batchStartedAt,
        turns: 0,
        receipts: [],
        toolLog: [],
        error: item.reason?.message || 'Worker rejected',
      }
  ));
}

/**
 * Execute one write-disjoint parallel batch of middle-layer module tasks in lightweight
 * isolated directory clones, deterministically merge succeeded deltas, retain partial
 * successes, and return failed/conflicting tasks for automatic serial fallback.
 */
export async function runGreenfieldParallelBatch(ctx, {
  layer,
  tasks,
  indexOffset = 0,
  totalTasks,
  onPostMergeCheck = null,
}) {
  const batchId = `par-L${layer}-${randomUUID().slice(0, 6)}`;
  const batchStartedAt = Date.now();
  const baseFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  const remaining = Math.max(0, ctx.maxTurns - ctx.turns);
  const perWorkerCap = Math.min(ctx.maxTurnsPerTask, Math.max(1, Math.floor(remaining / Math.max(1, tasks.length))));

  for (const task of tasks) {
    ctx.taskStatuses[task.id] = { ...ctx.taskStatuses[task.id], status: 'running', layer, parallelBatchId: batchId };
  }
  ctx.emitTaskStatuses();
  ctx.tracer?.log('coding', 'info', 'parallel_batch_start', `Layer ${layer} 启动 ${tasks.length} 路并发开发（${tasks.map(t => t.id).join(' + ')} · 批次 ${batchId}）。`);

  const settled = await Promise.allSettled(
    tasks.map((task, idx) => executeOneParallelWorker(ctx, {
      task, layer, index: indexOffset + idx, total: totalTasks, baseFiles, stageMaxTurns: perWorkerCap,
    })),
  );
  const outcomes = normalizeSettledOutcomes(settled, tasks, batchStartedAt);
  foldWorkerEvidence(ctx, outcomes);

  const { mergedFiles, appliedWorkers, conflictWorkers, conflictPaths } = mergeWorkerDeltas(baseFiles, outcomes.filter(o => o.ok));
  const allFailed = [...outcomes.filter(o => !o.ok), ...conflictWorkers];
  const wallDurationMs = Date.now() - batchStartedAt;

  let commitSha = null;
  let contractCheck = null;
  if (appliedWorkers.length > 0) {
    const committed = await commitParallelBatch(ctx, { layer, appliedWorkers, mergedFiles, batchId, wallDurationMs });
    commitSha = committed.commitSha;
    if (typeof onPostMergeCheck === 'function') {
      contractCheck = await onPostMergeCheck(ctx, committed.validated, { layer, batchId, appliedTaskIds: appliedWorkers.map(w => w.task.id) });
    }
  }
  for (const failed of allFailed) {
    ctx.tracer?.log('coding', 'warn', 'parallel_worker_fallback', `并行子任务 ${failed.task.id} 未在并发通道收敛（${failed.error}），保留已成功的 ${appliedWorkers.length} 路产物并降级为单 Dev 串行补完。`);
  }

  const batchRecord = recordBatchTelemetry(ctx, { batchId, layer, tasks, appliedWorkers, allFailed, conflictPaths, commitSha, wallDurationMs, contractCheck });
  const fallbackNote = allFailed.length ? `，${allFailed.length} 路转单 Dev 串行补完` : '';
  const shaNote = commitSha ? `（${commitSha.slice(0, 8)}）` : '';
  ctx.tracer?.log('coding', allFailed.length ? 'warn' : 'success', 'parallel_batch_done', `Layer ${layer} 并发批次 ${batchId} 完成：成功合并 ${appliedWorkers.length}/${tasks.length} 路${fallbackNote}${shaNote}。`);

  return {
    appliedTaskIds: appliedWorkers.map(w => w.task.id),
    failedTasks: allFailed.map(f => ({ task: f.task, error: f.error })),
    batchRecord,
    contractCheck,
  };
}
