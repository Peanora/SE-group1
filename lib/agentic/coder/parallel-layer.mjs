import { randomUUID } from 'node:crypto';
import { correctableReply } from '../../core/managed-reply.mjs';
import { hasCorrectionBudget } from './reply-correction.mjs';
import { mkdtemp, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell, verifyWebShell } from '../../runtime/web-delivery.mjs';
import { cleanupWorkspace, commitCandidateWorkspace, computeSourceHash, TEST_FILE_PATTERN } from './workspace.mjs';
import { safeTrace } from '../diagnostics.mjs';
import { executeIncrementalLayerCheck, executeSelfCheck, runCodingStageLoop, selectIncrementalTestFiles } from './stage-loop.mjs';
import { saveParallelIncrement, saveRejectedBatch } from './increments.mjs';
import { runPostMergeContractCheck } from './contract-check.mjs';
import { foldWritePath, isPathInWriteScope } from './parallel-plan.mjs';

const roundMetric = value => Number(Number(value).toFixed(2));

async function provisionWorkerWorkspace(ctx, baseFiles) {
  const parentDir = path.dirname(ctx.workspace);
  const canonicalParent = await realpath(parentDir);
  const workerWorkspace = await mkdtemp(path.join(canonicalParent, 'agentic-worker-'));
  try {
    // A validated handoff may seed a fresh working directory. The delta
    // and all ownership checks still compare against the real parent tree.
    await prepareWorkerFiles(ctx, ctx.stageHooks?.seedFiles ?? baseFiles, workerWorkspace);
    return workerWorkspace;
  } catch (cause) {
    await cleanupWorkspace(workerWorkspace).catch(() => {});
    throw cause;
  }
}

async function prepareWorkerFiles(ctx, baseFiles, workerWorkspace) {
  if (!ctx.filePolicy) {
    await installWebShell({ workspace: workerWorkspace });
  }
  if (baseFiles.length) {
    await applyProjectFiles({ workspace: workerWorkspace, files: baseFiles, policy: ctx.filePolicy });
  }
  if (!ctx.filePolicy && ctx.sandboxReady && ctx.sandbox && !ctx.runTests) {
    await ctx.sandbox.preflight({ workspace: workerWorkspace, signal: ctx.combinedSignal });
  }
}

function createWorkerContext(ctx, { task, workerWorkspace, stageMaxTurns }) {
  const workerReceipts = [];
  const workerCtx = {
    rawLlm: ctx.rawLlm,
    stackProfile: ctx.stackProfile,
    filePolicy: ctx.filePolicy,
    requirements: ctx.requirements,
    retryNote: ctx.retryNote,
    stageHooks: ctx.stageHooks ?? null,
    spec: ctx.spec,
    requirementCoverage: ctx.requirementCoverage,
    requirementsBaseline: ctx.requirementsBaseline,
    taskPlan: ctx.taskPlan,
    testPlan: ctx.testPlan,
    crossModuleContract: ctx.crossModuleContract,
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

async function interruptedWorker(ctx, workerCtx, workerWorkspace, cause) {
  if (!ctx.stageHooks) return {};
  const files = workerWorkspace ? await readProjectFiles(workerWorkspace, ctx.filePolicy).catch(() => null) : null;
  const details = { thrown: true, code: cause?.code, files };
  if (!files || !workerCtx || !correctableReply(cause) || ctx.stageHooks.failFast) return details;
  if (!hasCorrectionBudget(workerCtx)) return { ...details, thrown: false, budgetHeld: true };
  return { ...details, rejectedReply: cause.rejection };
}

async function workerException(ctx, task, startedAt, workerCtx, workerWorkspace, cause) {
  const details = await interruptedWorker(ctx, workerCtx, workerWorkspace, cause);
  return {
    task, ok: false, durationMs: Date.now() - startedAt,
    turns: workerCtx?.turns ?? 0,
    ...details,
    receipts: workerCtx?.receipts ?? [],
    toolLog: workerCtx?.toolLog ?? [],
    error: details.budgetHeld ? cause.message + '剩余用量不足，未重发。' : cause?.message || `Parallel worker ${task.id} crashed.`,
  };
}

export async function executeOneParallelWorker(ctx, { task, layer, index, total, baseFiles, stageMaxTurns }) {
  const startedAt = Date.now();
  let workerWorkspace = null;
  let workerCtx = null;
  try {
    workerWorkspace = await provisionWorkerWorkspace(ctx, baseFiles);
    workerCtx = createWorkerContext(ctx, { task, workerWorkspace, stageMaxTurns });
    // A valid handoff already contains the previous author's edits. Compare
    // finish and regression checks to the real parent, never to the draft.
    if (ctx.stageHooks?.seedFiles) workerCtx.draftBase = new Map(baseFiles.map(f => [f.path, f.content]));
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
        ...(ctx.stageHooks ? { files: await readProjectFiles(workerWorkspace, ctx.filePolicy),
          question: workerCtx.stageQuestion, stall: hasCorrectionBudget(workerCtx) ? outcome.stall : null } : {}),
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
      ...(ctx.stageHooks ? { files: workerFiles } : {}),
    };
  } catch (cause) {
    return await workerException(ctx, task, startedAt, workerCtx, workerWorkspace, cause);
  } finally {
    await cleanupWorkspace(workerWorkspace);
  }
}

export function foldWorkerEvidence(ctx, outcomes) {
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
/**
 * Card 08 + Harnessless Verify-Before-Commit:
 * Execute an early integration behavioral gate against a merged candidate copy
 * BEFORE committing or releasing dependent downstream tasks.
 * Failed drafts are preserved while the last verified baseline stays intact;
 * non-dependent tasks may still be scheduled.
 */
function buildGateRejection({ reasonCode, reason, preservedBaselineCommit, mergedFiles, affectedTaskIds, dependentTaskIds, independentTaskIds, checkResult = null }) {
  return {
    ok: false,
    committed: false,
    reasonCode,
    reason,
    ...(checkResult ? { checkResult } : {}),
    preservedBaselineCommit,
    failedDraft: { files: mergedFiles, affectedTaskIds },
    blockedTaskIds: [...dependentTaskIds],
    runnableIndependentTaskIds: [...independentTaskIds],
  };
}

function normalizeGateInput(input) {
  const baselineCommit = input.baselineCommit ?? null;
  return {
    mergedFiles: input.mergedFiles ?? [],
    baselineCommit,
    currentBaselineCommit: input.currentBaselineCommit ?? baselineCommit,
    affectedTaskIds: input.affectedTaskIds ?? [],
    dependentTaskIds: input.dependentTaskIds ?? [],
    independentTaskIds: input.independentTaskIds ?? [],
    checkFn: input.checkFn,
    readCurrentBaseline: input.readCurrentBaseline,
  };
}

function buildGatePass(cfg, reasonCode, reason, checkResult = null) {
  return {
    ok: true,
    committed: true,
    reasonCode,
    reason,
    ...(checkResult ? { checkResult } : {}),
    preservedBaselineCommit: cfg.baselineCommit,
    failedDraft: null,
    blockedTaskIds: [],
    runnableIndependentTaskIds: [...cfg.dependentTaskIds, ...cfg.independentTaskIds],
  };
}

function buildFailedGateOutcome(cfg, outcome) {
  return buildGateRejection({
    ...cfg,
    reasonCode: outcome?.reasonCode || 'early_integration_failed',
    reason: outcome?.reason || outcome?.summary || '早期集成业务联检未通过，拒绝推进已验证基线。',
    preservedBaselineCommit: cfg.baselineCommit,
    checkResult: outcome ?? null,
  });
}

async function checkedMerge(cfg, signal) {
  try {
    const inspected = structuredClone(cfg.mergedFiles);
    const outcome = await cfg.checkFn(inspected);
    signal?.throwIfAborted();
    return outcome;
  } catch {
    signal?.throwIfAborted();
    return { ok: false, reasonCode: 'verification_error', reason: '合并检查未能执行完毕。保留草稿和原基线，等待复验。' };
  }
}

export async function runEarlyIntegrationGate(raw = {}) {
  const cfg = normalizeGateInput(raw);
  const drifted = Boolean(cfg.baselineCommit && cfg.currentBaselineCommit && cfg.baselineCommit !== cfg.currentBaselineCommit);
  if (drifted) {
    return buildGateRejection({
      ...cfg,
      reasonCode: 'baseline_drifted',
      reason: '验证期间上游基线已发生变化，拒绝提交并保留草稿等待基于最新基线重验。',
      preservedBaselineCommit: cfg.currentBaselineCommit,
    });
  }
  if (typeof cfg.checkFn !== 'function') return buildGatePass(cfg, 'no_check_configured', '');
  const outcome = await checkedMerge(cfg, raw.signal);
  const current = cfg.readCurrentBaseline ? cfg.readCurrentBaseline() : cfg.baselineCommit;
  if (current !== cfg.baselineCommit) {
    return buildGateRejection({
      ...cfg, reasonCode: 'baseline_drifted', preservedBaselineCommit: current,
      reason: '检查完成前基线已经变化，保留原批次草稿，需在新基线上复验。',
    });
  }
  if (outcome?.ok === true) return buildGatePass(cfg, 'passed', outcome.summary || '早期集成业务联检通过。', outcome);
  return buildFailedGateOutcome(cfg, outcome);
}

function recordConflictBackoff(ctx, taskIds = [], conflictPaths = []) {
  ctx.conflictHistory ??= new Set();
  for (const id of taskIds) ctx.conflictHistory.add(id);
  for (const p of conflictPaths) ctx.conflictHistory.add(foldWritePath(p));
}

function summarizeMergedTests(check) {
  return {
    passed: check.tests?.passed ?? 0, failed: check.tests?.failed ?? 0,
    skipped: check.tests?.skipped ?? true, sourceHash: check.sourceHash,
  };
}

function evaluateMergedTests(report, check) {
  const mergedTests = summarizeMergedTests(check);
  const unavailable = check.ok && (mergedTests.skipped || !mergedTests.passed);
  if (check.ok && !unavailable) return { ...report, mergedTests };
  const reasonCode = unavailable ? 'merged_regression_unavailable' : 'merged_regression_failed';
  const message = unavailable ? '合并目录有可执行的测试，但没有执行通过的证据。'
    : safeTrace(check.error || check.tests?.failures?.[0]?.name || '合并后的模块回归检查未通过').slice(0, 300);
  return { ...report, mergedTests, ok: false, reasonCode, summary: message,
    issues: [...(report.issues ?? []), { code: reasonCode, severity: 'error', file: 'tests', message }] };
}

function waitingForAppEntry(ctx, files) {
  if (ctx.filePolicy || selectIncrementalTestFiles({ ...ctx, parallelWorker: false }, files)) return false;
  return (ctx.taskPlan?.tasks ?? []).some(task => task.writePaths?.includes('src/app.mjs'));
}

async function checkMergedTests(ctx, files, report) {
  // Run against a disposable merge. A failed check cannot alter the parent
  // workspace or make a later dependent task see an unverified tree.
  const testPattern = ctx.filePolicy?.testPattern ? new RegExp(ctx.filePolicy.testPattern) : TEST_FILE_PATTERN;
  if (!files.some(f => testPattern.test(f.path))) return report;
  if (waitingForAppEntry(ctx, files)) {
    ctx.tracer?.log('coding', 'info', 'merged_tests_deferred', '当前测试均依赖后续任务的 src/app.mjs，待入口生成后执行。');
    return { ...report, mergedTests: { skipped: true, passed: 0, failed: 0, reason: 'awaiting_app_entry' } };
  }
  const workspace = await provisionWorkerWorkspace(ctx, files);
  try {
    const check = await executeIncrementalLayerCheck({ ...ctx, workspace, parallelWorker: false, verifiedTests: new Map() });
    return evaluateMergedTests(report, check);
  } finally {
    await cleanupWorkspace(workspace);
  }
}

async function verifyMergedCandidate(ctx, files, meta, onPostMergeCheck, onBeforeCommitVerify) {
  const report = onPostMergeCheck
    ? await onPostMergeCheck(ctx, files, meta)
    : runPostMergeContractCheck({ files, crossModuleContract: ctx.crossModuleContract });
  if (!report?.ok) return report;
  const checked = await checkMergedTests(ctx, files, report);
  if (!checked.ok || !onBeforeCommitVerify) return checked;
  const extra = await onBeforeCommitVerify(ctx, files, meta);
  return { ...checked, ...extra, ok: extra?.ok === true };
}

function guardedMergeCheck(ctx, baseFiles, meta, onPostMergeCheck, onBeforeCommitVerify) {
  const before = computeSourceHash(baseFiles, ctx.filePolicy);
  return async files => {
    const candidate = computeSourceHash(files, ctx.filePolicy);
    const result = await verifyMergedCandidate(ctx, files, meta, onPostMergeCheck, onBeforeCommitVerify);
    const current = await readProjectFiles(ctx.workspace, ctx.filePolicy);
    if (computeSourceHash(current, ctx.filePolicy) !== before) {
      return { ok: false, reasonCode: 'baseline_drifted', reason: '检查期间主工作区文件发生变化，需在新基线上复验。' };
    }
    if (candidate !== computeSourceHash(files, ctx.filePolicy)) {
      return { ok: false, reasonCode: 'verification_error', reason: '检查期间待合并文件发生变化，需重新复验。' };
    }
    return result;
  };
}

async function settleAppliedParallelWorkers(ctx, {
  layer, batchId, wallDurationMs, baseCommitAtStart, baseFiles, appliedWorkers, mergedFiles, allFailed,
  onPostMergeCheck, onBeforeCommitVerify, verifyBeforeCommit,
}) {
  if (!appliedWorkers.length) {
    return { commitSha: null, contractCheck: null, preCommitRejected: false, failedDraft: null, finalAppliedWorkers: [] };
  }
  const preMeta = { layer, batchId, appliedTaskIds: appliedWorkers.map(w => w.task.id) };
  let contractCheck = null;
  if (verifyBeforeCommit || typeof onBeforeCommitVerify === 'function') {
    const checkFn = guardedMergeCheck(ctx, baseFiles, preMeta, onPostMergeCheck, onBeforeCommitVerify);
    const gate = await runEarlyIntegrationGate({
      mergedFiles, baselineCommit: baseCommitAtStart, currentBaselineCommit: ctx.lastCommittedSha ?? null,
      readCurrentBaseline: () => ctx.lastCommittedSha ?? null,
      affectedTaskIds: preMeta.appliedTaskIds, checkFn, signal: ctx.combinedSignal,
    });
    contractCheck = gate.checkResult ?? null;
    if (!gate.ok) {
      recordConflictBackoff(ctx, preMeta.appliedTaskIds, []);
      await saveRejectedBatch(ctx, gate.failedDraft, {
        batchId, layer, baselineCommit: baseCommitAtStart, preservedBaselineCommit: gate.preservedBaselineCommit,
        reasonCode: gate.reasonCode,
        issueCodes: (contractCheck?.issues ?? []).map(item => item.code),
      });
      for (const worker of appliedWorkers) allFailed.push({ task: worker.task, ok: false, error: gate.reason });
      ctx.tracer?.log('coding', 'warn', 'pre_commit_gate_rejected', `批次 ${batchId} 拟合并预检未通过，未推进基线提交（${gate.reason}）。`);
      return { commitSha: null, contractCheck, preCommitRejected: true, reasonCode: gate.reasonCode,
        failedDraft: gate.failedDraft, finalAppliedWorkers: [] };
    }
  }
  const committed = await commitParallelBatch(ctx, { layer, appliedWorkers, mergedFiles, batchId, wallDurationMs });
  if (typeof onPostMergeCheck === 'function' && !contractCheck) {
    contractCheck = await onPostMergeCheck(ctx, committed.validated, preMeta);
  }
  return { commitSha: committed.commitSha, contractCheck, preCommitRejected: false, failedDraft: null, finalAppliedWorkers: appliedWorkers };
}

export function requiresMergeRecheck(reasonCode) {
  return ['baseline_drifted', 'verification_error', 'merged_regression_unavailable'].includes(reasonCode);
}

function logParallelBatchCompletion(ctx, { layer, batchId, tasks, settledBatch, allFailed }) {
  const hold = requiresMergeRecheck(settledBatch.reasonCode);
  for (const failed of allFailed) {
    const id = failed.task.id;
    ctx.taskStatuses[id] = { ...ctx.taskStatuses[id], status: 'failed', executionMode: 'parallel', parallelBatchId: batchId };
    if (hold) continue;
    ctx.tracer?.log('coding', 'warn', 'parallel_worker_fallback', `并行子任务 ${failed.task.id} 未在并发通道收敛（${failed.error}），保留已成功的 ${settledBatch.finalAppliedWorkers.length} 路产物并降级为单 Dev 串行补完。`);
  }
  if (allFailed.length) ctx.emitTaskStatuses();
  if (hold) {
    ctx.tracer?.log('coding', 'warn', 'parallel_batch_held', `Layer ${layer} 批次 ${batchId} 已保留草稿，暂停合并等待复验（${settledBatch.reasonCode}）。`);
    return;
  }
  const fallbackNote = allFailed.length ? `，${allFailed.length} 路转单 Dev 串行补完` : '';
  const shaNote = settledBatch.commitSha ? `（${settledBatch.commitSha.slice(0, 8)}）` : '';
  ctx.tracer?.log('coding', allFailed.length ? 'warn' : 'success', 'parallel_batch_done', `Layer ${layer} 并发批次 ${batchId} 完成：成功合并 ${settledBatch.finalAppliedWorkers.length}/${tasks.length} 路${fallbackNote}${shaNote}。`);
}

export async function runGreenfieldParallelBatch(ctx, batchOptions) {
  const { layer, tasks, indexOffset = 0, totalTasks, onPostMergeCheck = null, onBeforeCommitVerify = null, verifyBeforeCommit = true } = batchOptions;
  const batchId = `par-L${layer}-${randomUUID().slice(0, 6)}`;
  const batchStartedAt = Date.now();
  const baseFiles = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  const baseCommitAtStart = ctx.lastCommittedSha ?? null;
  const perWorkerCap = Math.min(ctx.maxTurnsPerTask, Math.max(1, Math.floor(Math.max(0, ctx.maxTurns - ctx.turns) / Math.max(1, tasks.length))));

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
  if (conflictPaths.length || conflictWorkers.length) recordConflictBackoff(ctx, conflictWorkers.map(w => w.task.id), conflictPaths);

  const settledBatch = await settleAppliedParallelWorkers(ctx, {
    layer, batchId, wallDurationMs, baseCommitAtStart, baseFiles, appliedWorkers, mergedFiles, allFailed,
    onPostMergeCheck, onBeforeCommitVerify, verifyBeforeCommit,
  });
  logParallelBatchCompletion(ctx, { layer, batchId, tasks, settledBatch, allFailed });

  const batchRecord = recordBatchTelemetry(ctx, {
    batchId, layer, tasks, appliedWorkers: settledBatch.finalAppliedWorkers, allFailed, conflictPaths,
    commitSha: settledBatch.commitSha, wallDurationMs, contractCheck: settledBatch.contractCheck,
  });
  return {
    appliedTaskIds: settledBatch.finalAppliedWorkers.map(w => w.task.id),
    failedTasks: allFailed.map(f => ({ task: f.task, error: f.error })),
    batchRecord,
    contractCheck: settledBatch.contractCheck,
    preCommitRejected: settledBatch.preCommitRejected,
    reasonCode: settledBatch.reasonCode ?? null,
    failedDraft: settledBatch.failedDraft,
  };
}
