import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createCheckpoint,
  diffSinceCommit,
  inspectLocalGitRepo,
  provisionWorktree,
  removeWorktree,
} from '../runtime/git-worktree.mjs';
import { runBrownfieldDeliveryStep, runRepoVerifyCommand } from './brownfield.mjs';
import { summarizeReceipts } from './llm.mjs';

const execFileAsync = promisify(execFile);

function normalizeWritePrefix(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\*+/gu, '')
    .replace(/\/+$/u, '');
}

function prefixesOverlap(a, b) {
  const pa = normalizeWritePrefix(a).toLowerCase();
  const pb = normalizeWritePrefix(b).toLowerCase();
  if (!pa || !pb) return false;
  return pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
}

function taskSetsOverlap(taskA, taskB) {
  for (const pa of taskA.writePaths || []) {
    for (const pb of taskB.writePaths || []) {
      if (prefixesOverlap(pa, pb)) return true;
    }
  }
  return false;
}

async function runGitIn(cwd, args, { allowFailure = false } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (error) {
    const res = {
      ok: false,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? 'git failed'),
    };
    if (allowFailure) return res;
    throw new Error(`git ${args.slice(0, 3).join(' ')} failed: ${res.stderr.trim().slice(0, 240)}`);
  }
}

function selectDisjointFromLayer(layerTasks, maxWorkers = 3) {
  const selected = [];
  const remainder = [];
  for (const task of layerTasks) {
    const paths = Array.isArray(task?.writePaths) ? task.writePaths.map(normalizeWritePrefix).filter(Boolean) : [];
    if (paths.length && selected.length < maxWorkers && !selected.some(existing => taskSetsOverlap(existing, task))) {
      selected.push(task);
    } else {
      remainder.push(task);
    }
  }
  if (selected.length < 2) return { parallelBatch: [], serialTasks: layerTasks };
  return { parallelBatch: selected, serialTasks: remainder };
}

/**
 * Selects a safe parallel batch of independent tasks from a PM task plan.
 * Conditions:
 * - Tasks have non-empty `writePaths`
 * - Tasks belong to the initial layer (no intra-plan unresolved `dependsOn`)
 * - Selected tasks have pairwise non-overlapping `writePaths`
 * Returns `[]` if fewer than 2 tasks qualify (caller should use single-worktree mode).
 */
export function selectParallelWorktreeBatch(tasks, maxWorkers = 4) {
  if (!Array.isArray(tasks) || tasks.length < 2) return [];
  const taskIds = new Set(tasks.map(t => String(t?.id || '')).filter(Boolean));
  const candidates = tasks.filter(t => {
    if (!t || !t.id) return false;
    const writePaths = Array.isArray(t.writePaths) ? t.writePaths.map(normalizeWritePrefix).filter(Boolean) : [];
    if (!writePaths.length) return false;
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    return !deps.some(d => taskIds.has(String(d)));
  });
  return selectDisjointFromLayer(candidates, maxWorkers).parallelBatch;
}

/**
 * Partition an entire multi-layer brownfield task DAG into topological layers,
 * splitting each layer into a write-disjoint parallel batch (>= 2) plus serial tasks
 * so downstream layers are never dropped.
 */
export function planBrownfieldParallelLayers(tasks, maxWorkers = 3) {
  const list = (Array.isArray(tasks) ? tasks : []).filter(t => t && t.id);
  if (!list.length) return [];
  const byId = new Map(list.map(t => [String(t.id), t]));
  const remaining = new Map(list.map(t => [
    String(t.id),
    new Set((Array.isArray(t.dependsOn) ? t.dependsOn : []).map(String).filter(d => byId.has(d) && d !== String(t.id))),
  ]));
  const layers = [];
  const placed = new Set();
  while (remaining.size) {
    const readyIds = [...remaining.keys()].filter(id => [...remaining.get(id)].every(dep => placed.has(dep)));
    const batchIds = readyIds.length ? readyIds : [...remaining.keys()];
    const layerTasks = batchIds.map(id => byId.get(id));
    const { parallelBatch, serialTasks } = selectDisjointFromLayer(layerTasks, maxWorkers);
    layers.push({ layer: layers.length, parallelBatch, serialTasks, tasks: layerTasks });
    for (const id of batchIds) {
      remaining.delete(id);
      placed.add(id);
    }
  }
  return layers;
}

function buildScopedWorkerRequirements(requirements, task, index) {
  const lines = [
    requirements,
    '',
    `## 当前并行子任务（Worker #${index + 1}）`,
    `- Task ID: ${task.id}`,
    `- Title: ${task.title || task.id}`,
  ];
  const goal = task.goal || task.description;
  if (goal) lines.push(`- Goal: ${goal}`);
  if (Array.isArray(task.writePaths) && task.writePaths.length) {
    lines.push(`- Assigned writePaths: ${task.writePaths.join(', ')}`);
  }
  return lines.join('\n');
}

function buildWorkerSuccessRecord(baseRecord, res, fallbackSha) {
  return {
    ...baseRecord,
    commitSha: res.checkpoint?.commitSha || res.headCommitSha || fallbackSha,
    filesModified: res.diff?.changedFiles || res.filesModified || [],
    status: 'passed',
    receipts: res.receipts || [],
    error: null,
  };
}

async function runSingleParallelWorker(task, index, ctx) {
  const {
    inspection, startPoint, worktreesRoot, runId, requirements,
    llmForRole, spec, resolvedVerify, maxTurns, enforceWriteScope, tracer, signal,
  } = ctx;
  const workerKey = `${runId}-w${index + 1}-${task.id}`;
  const wt = await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: workerKey,
    baseCommit: inspection.sourceCommit,
    startPoint: startPoint || null,
  });
  const baseRecord = {
    task,
    taskId: String(task.id),
    title: String(task.title || task.id),
    branchName: wt.branchName,
    worktreePath: wt.worktreePath,
    writePaths: Array.isArray(task.writePaths) ? [...task.writePaths] : [],
  };
  try {
    const res = await runBrownfieldDeliveryStep({
      llm: typeof llmForRole === 'function' ? llmForRole('coding', task) : llmForRole,
      repoPath: inspection.repoPath,
      sourceCommit: inspection.sourceCommit,
      requirements: buildScopedWorkerRequirements(requirements, task, index),
      spec,
      taskPlan: { tasks: [task] },
      worktreesRoot,
      runId: workerKey,
      verifyCommand: resolvedVerify,
      maxTurns,
      allowedWritePaths: enforceWriteScope ? (task.writePaths || null) : null,
      existingWorktree: wt,
      skipFinalVerify: true,
      tracer,
      signal,
    });
    return buildWorkerSuccessRecord(baseRecord, res, wt.baseCommitSha);
  } catch (error) {
    const receipt = error?.receipt;
    const uncertain = receipt?.executor === 'native' && receipt.finishReason === 'error';
    return { ...baseRecord, commitSha: null, filesModified: [], status: 'failed',
      receipts: receipt ? [receipt] : [], uncertain, error: error?.message || String(error) };
  }
}

async function mergeWorkersIntoIntegration(integrationWt, workerRuns, tracer) {
  const conflicts = [];
  for (const worker of workerRuns) {
    if (worker.status !== 'passed' || !worker.commitSha) continue;
    const mergeRes = await runGitIn(
      integrationWt.worktreePath,
      ['merge', '--no-ff', worker.branchName, '-m', `merge(parallel): integrate ${worker.taskId}`],
      { allowFailure: true },
    );
    if (!mergeRes.ok) {
      const conflictRes = await runGitIn(integrationWt.worktreePath, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
      const files = conflictRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
      conflicts.push(...(files.length ? files : [`${worker.taskId}:merge-conflict`]));
      worker.status = 'conflict';
      await runGitIn(integrationWt.worktreePath, ['merge', '--abort'], { allowFailure: true });
      tracer?.log(
        'coding',
        'error',
        'parallel_merge_conflict',
        `并行分支 ${worker.branchName} 集成合并冲突（已自动中止并 fail-closed）：${files.join(', ') || mergeRes.stderr.trim().slice(0, 160)}`,
      );
      break;
    }
  }
  return conflicts;
}

function applyRecoveredWorkerResult(worker, res, receipts) {
  receipts.push(...(res.receipts || []));
  worker.status = 'recovered_serial';
  worker.commitSha = res.checkpoint?.commitSha || res.headCommitSha || null;
  worker.filesModified = res.diff?.changedFiles || res.filesModified || [];
  worker.error = null;
}

async function recoverOneFailedWorker(integrationWt, worker, index, ctx, receipts) {
  ctx.tracer?.log(
    'coding',
    'warn',
    'brownfield_parallel_fallback',
    `存量并行任务 ${worker.taskId} 执行失败（${worker.error || 'worker error'}），保留已合并兄弟产物并在集成工作树降级串行补完。`,
  );
  try {
    const llm = typeof ctx.llmForRole === 'function' ? ctx.llmForRole('coding', worker.task) : ctx.llmForRole;
    const res = await runBrownfieldDeliveryStep({
      llm,
      repoPath: ctx.inspection.repoPath,
      sourceCommit: ctx.inspection.sourceCommit,
      requirements: buildScopedWorkerRequirements(ctx.requirements, worker.task, index),
      spec: ctx.spec,
      taskPlan: { tasks: [worker.task] },
      worktreesRoot: ctx.worktreesRoot,
      runId: `${ctx.runId}-fallback-${worker.taskId}`,
      verifyCommand: ctx.resolvedVerify,
      maxTurns: ctx.maxTurns,
      allowedWritePaths: ctx.enforceWriteScope ? worker.writePaths : null,
      existingWorktree: integrationWt,
      skipFinalVerify: true,
      tracer: ctx.tracer,
      signal: ctx.signal,
    });
    applyRecoveredWorkerResult(worker, res, receipts);
    return true;
  } catch (err) {
    worker.error = err?.message || String(err);
    return false;
  }
}

async function recoverFailedWorkersSerially(integrationWt, workerRuns, ctx, receipts) {
  const fallbackTaskIds = [];
  for (const [index, worker] of workerRuns.entries()) {
    if (worker.status !== 'failed') continue;
    const recovered = await recoverOneFailedWorker(integrationWt, worker, index, ctx, receipts);
    if (recovered) fallbackTaskIds.push(worker.taskId);
  }
  return fallbackTaskIds;
}

async function cleanupWorkerWorktrees(repoPath, workerRuns) {
  for (const worker of workerRuns) {
    await removeWorktree({
      repoPath,
      worktreePath: worker.worktreePath,
      keepBranch: true,
      branchName: worker.branchName,
    }).catch(() => {});
  }
}

function summarizeWorkerRuns(workerRuns) {
  return workerRuns.map(({ taskId, title, branchName, writePaths, commitSha, filesModified, status }) => ({
    taskId, title, branchName, writePaths, commitSha, filesModified, status,
  }));
}

function hasParallelFailure(conflicts, workerRuns) {
  return conflicts.length > 0 || workerRuns.some(w => w.status === 'failed');
}

async function buildParallelFailureResult({
  inspection, integrationWt, workerRuns, workerSummaries, conflicts,
  fallbackTaskIds, resolvedVerify, verifyCommand, receipts,
}) {
  const diff = await diffSinceCommit({ worktreePath: integrationWt.worktreePath, baseCommitSha: integrationWt.baseCommitSha });
  const hasConflicts = conflicts.length > 0;
  return {
    ok: false,
    summary: hasConflicts
      ? `多 Worktree 集成合并检测到 ${conflicts.length} 处文件冲突，已 fail-closed 中止（宿主仓库零污染）。`
      : '部分并行 Worktree 任务执行失败，已中止集成。',
    inspection,
    worktreePath: integrationWt.worktreePath,
    branchName: integrationWt.branchName,
    baseCommitSha: integrationWt.baseCommitSha,
    headCommitSha: diff.headCommitSha,
    checkpoint: null,
    diff,
    testResult: {
      ok: false,
      exitCode: 1,
      command: resolvedVerify,
      durationMs: 0,
      stdout: '',
      stderr: hasConflicts ? `Merge conflicts: ${conflicts.join(', ')}` : 'Parallel worker failed',
      commitSha: diff.headCommitSha,
      actualExecuted: false,
      errorCode: hasConflicts ? 'parallel_merge_conflict' : 'parallel_worker_failed',
      executedAt: new Date().toISOString(),
    },
    verifyCommand: resolvedVerify || null,
    verifyCommandOverride: verifyCommand ? String(verifyCommand).trim() : null,
    filesModified: diff.changedFiles,
    parallelSummary: {
      enabled: true,
      workerCount: workerRuns.length,
      integrationBranch: integrationWt.branchName,
      mergedCommitSha: null,
      conflicts: [...new Set(conflicts)],
      fallbackTaskIds,
      workers: workerSummaries,
    },
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

async function finalizeParallelSuccess({
  inspection, integrationWt, workerRuns, workerSummaries, fallbackTaskIds,
  runId, resolvedVerify, verifyCommand, receipts, tracer, skipFinalVerify = false,
}) {
  const checkpoint = await createCheckpoint({
    worktreePath: integrationWt.worktreePath,
    runId,
    nodeId: 'coding',
    message: `feat(parallel): integrated ${workerRuns.length} worktree workers for ${runId}`,
  });
  const diff = await diffSinceCommit({ worktreePath: integrationWt.worktreePath, baseCommitSha: integrationWt.baseCommitSha });
  const testResult = skipFinalVerify
    ? { ok: true, skipped: true, exitCode: 0, command: resolvedVerify, durationMs: 0, stdout: '', stderr: '', commitSha: diff.headCommitSha, actualExecuted: false }
    : await runRepoVerifyCommand(integrationWt.worktreePath, resolvedVerify, {
      baseCommitSha: integrationWt.baseCommitSha,
      runSource: 'coding',
    });

  tracer?.registerArtifact({
    nodeId: 'coding',
    name: 'brownfield-diff.patch',
    title: '多 Worktree 并行集成 Git Diff 补丁',
    stageId: 'export',
    kind: 'code',
    content: diff.patch || '# No diff generated\n',
  });
  tracer?.log(
    'coding',
    testResult.ok ? 'success' : 'warn',
    'parallel_worktree_integrated',
    `完成 ${workerRuns.length} 路并发 Worktree 自动合并（分支 ${integrationWt.branchName} · ${diff.changedFiles.length} 文件变更），集成回归测试${testResult.ok ? '通过' : '失败'}。`,
  );

  return {
    ok: Boolean(testResult.ok),
    summary: `多 Worktree 并行编码（${workerRuns.length} 路）已集成合并（${diff.changedFiles.length} 个文件变更），集成测试${testResult.ok ? '通过' : '失败'}。`,
    inspection,
    worktreePath: integrationWt.worktreePath,
    branchName: integrationWt.branchName,
    baseCommitSha: integrationWt.baseCommitSha,
    headCommitSha: diff.headCommitSha,
    verifyCommand: resolvedVerify || null,
    verifyCommandOverride: verifyCommand ? String(verifyCommand).trim() : null,
    checkpoint,
    diff,
    testResult,
    filesModified: diff.changedFiles,
    parallelSummary: {
      enabled: true,
      workerCount: workerRuns.length,
      integrationBranch: integrationWt.branchName,
      mergedCommitSha: checkpoint.commitSha,
      conflicts: [],
      fallbackTaskIds,
      workers: workerSummaries,
    },
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

async function resolveIntegrationWorktree(existingIntegrationWt, { inspection, worktreesRoot, runId, startPoint }) {
  if (existingIntegrationWt) return existingIntegrationWt;
  return provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: `${runId}-integrated`,
    baseCommit: inspection.sourceCommit,
    startPoint: startPoint || null,
  });
}

function normalizeParallelCodingOptions(options = {}) {
  return {
    llmForRole: options.llmForRole,
    repoPath: options.repoPath,
    sourceCommit: options.sourceCommit ?? null,
    startPoint: options.startPoint ?? null,
    existingIntegrationWt: options.existingIntegrationWt ?? null,
    requirements: options.requirements,
    spec: options.spec ?? null,
    tasks: Array.isArray(options.tasks) ? options.tasks : [],
    worktreesRoot: options.worktreesRoot,
    runId: options.runId,
    verifyCommand: options.verifyCommand ?? null,
    maxTurns: options.maxTurns ?? 14,
    enforceWriteScope: options.enforceWriteScope ?? true,
    fallbackFailedWorkersToSerial: Boolean(options.fallbackFailedWorkersToSerial),
    skipFinalVerify: Boolean(options.skipFinalVerify),
    tracer: options.tracer ?? null,
    signal: options.signal,
  };
}

/**
 * True Parallel Multi-Worktree Coding + Sequential Integration Merge Engine.
 * Supports optional `fallbackFailedWorkersToSerial` so failed workers can be
 * recovered serially on the already-merged integration worktree while merge
 * conflicts ALWAYS fail closed.
 */
export async function runParallelWorktreeCoding(rawOptions = {}) {
  const opts = normalizeParallelCodingOptions(rawOptions);
  const inspection = await inspectLocalGitRepo({ repoPath: opts.repoPath, expectedCommit: opts.sourceCommit || undefined });
  const resolvedVerify = opts.verifyCommand || inspection.testCommands[0]?.command || '';

  opts.tracer?.log(
    'coding',
    'info',
    'parallel_worktree_start',
    `启动多 Worktree 真并行编码：共 ${opts.tasks.length} 个独立任务（基线 ${inspection.sourceCommit.slice(0, 10)} · 技术栈 ${inspection.techStack}）。`,
  );

  const workerCtx = { ...opts, inspection, resolvedVerify };
  const workerRuns = await Promise.all(opts.tasks.map((task, index) => runSingleParallelWorker(task, index, workerCtx)));
  const receipts = workerRuns.flatMap(w => w.receipts || []);

  const integrationWt = await resolveIntegrationWorktree(opts.existingIntegrationWt, {
    inspection, worktreesRoot: opts.worktreesRoot, runId: opts.runId, startPoint: opts.startPoint,
  });
  const conflicts = await mergeWorkersIntoIntegration(integrationWt, workerRuns, opts.tracer);
  await cleanupWorkerWorktrees(inspection.repoPath, workerRuns);

  if (workerRuns.some(worker => worker.uncertain)) {
    throw new Error('原生并行任务未确认完成，已停止自动重发。请核对用量与变更后从编码节点返工。');
  }
  const shouldFallback = !conflicts.length && opts.fallbackFailedWorkersToSerial && workerRuns.some(w => w.status === 'failed');
  const fallbackTaskIds = shouldFallback ? await recoverFailedWorkersSerially(integrationWt, workerRuns, workerCtx, receipts) : [];
  const workerSummaries = summarizeWorkerRuns(workerRuns);

  if (hasParallelFailure(conflicts, workerRuns)) {
    return buildParallelFailureResult({
      inspection, integrationWt, workerRuns, workerSummaries, conflicts,
      fallbackTaskIds, resolvedVerify, verifyCommand: opts.verifyCommand, receipts,
    });
  }
  return finalizeParallelSuccess({
    inspection, integrationWt, workerRuns, workerSummaries, fallbackTaskIds,
    runId: opts.runId, resolvedVerify, verifyCommand: opts.verifyCommand, receipts,
    tracer: opts.tracer, skipFinalVerify: opts.skipFinalVerify,
  });
}

async function runBrownfieldSerialTask(task, ctx) {
  const llm = typeof ctx.llmForRole === 'function' ? ctx.llmForRole('coding', task) : ctx.llmForRole;
  return runBrownfieldDeliveryStep({
    llm,
    repoPath: ctx.inspection.repoPath,
    sourceCommit: ctx.inspection.sourceCommit,
    requirements: buildScopedWorkerRequirements(ctx.requirements, task, 0),
    spec: ctx.spec,
    taskPlan: { tasks: [task] },
    worktreesRoot: ctx.worktreesRoot,
    runId: `${ctx.runId}-serial-${task.id}`,
    verifyCommand: ctx.resolvedVerify,
    maxTurns: ctx.maxTurns,
    allowedWritePaths: ctx.enforceWriteScope ? (task.writePaths || null) : null,
    existingWorktree: ctx.integrationWt,
    skipFinalVerify: true,
    tracer: ctx.tracer,
    signal: ctx.signal,
  });
}

async function executeOneBrownfieldLayer(layerDef, state, ctx) {
  if (layerDef.parallelBatch.length >= 2) {
    const batchRes = await runParallelWorktreeCoding({
      ...ctx,
      repoPath: ctx.inspection.repoPath,
      sourceCommit: ctx.inspection.sourceCommit,
      startPoint: state.currentHead,
      existingIntegrationWt: ctx.integrationWt,
      tasks: layerDef.parallelBatch,
      runId: `${ctx.runId}-L${layerDef.layer}`,
      verifyCommand: ctx.resolvedVerify,
      fallbackFailedWorkersToSerial: ctx.enforceWriteScope,
      skipFinalVerify: true,
    });
    state.receipts.push(...(batchRes.receipts || []));
    state.workers.push(...(batchRes.parallelSummary?.workers || []));
    state.fallbackIds.push(...(batchRes.parallelSummary?.fallbackTaskIds || []));
    if (!batchRes.ok) return { failed: { ...batchRes, receipts: state.receipts, usage: summarizeReceipts(state.receipts) } };
    state.currentHead = batchRes.headCommitSha;
  }
  for (const task of layerDef.serialTasks) {
    const stepRes = await runBrownfieldSerialTask(task, ctx);
    state.receipts.push(...(stepRes.receipts || []));
    state.workers.push({
      taskId: String(task.id), title: String(task.title || task.id), branchName: ctx.integrationWt.branchName,
      writePaths: task.writePaths || [], commitSha: stepRes.headCommitSha, filesModified: stepRes.filesModified || [],
      status: 'passed_serial',
    });
    state.currentHead = stepRes.headCommitSha;
  }
  return { failed: null };
}

/**
 * Multi-layer brownfield orchestrator: executes every topological layer sequentially
 * without dropping downstream layers, running write-disjoint tasks within each layer
 * in parallel worktrees and serial remainder/fallback tasks on the shared integration branch.
 */
export async function runLayeredBrownfieldCoding(rawOptions = {}) {
  const opts = normalizeParallelCodingOptions(rawOptions);
  const maxWorkers = rawOptions.maxWorkers ?? 3;
  const layers = planBrownfieldParallelLayers(opts.tasks, maxWorkers);
  const inspection = await inspectLocalGitRepo({ repoPath: opts.repoPath, expectedCommit: opts.sourceCommit || undefined });
  const resolvedVerify = opts.verifyCommand || inspection.testCommands[0]?.command || '';
  const integrationWt = await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot: opts.worktreesRoot,
    runId: `${opts.runId}-integrated`,
    baseCommit: inspection.sourceCommit,
  });
  const layerCtx = { ...opts, inspection, resolvedVerify, integrationWt };
  const state = { receipts: [], workers: [], fallbackIds: [], currentHead: integrationWt.baseCommitSha };

  for (const layerDef of layers) {
    const out = await executeOneBrownfieldLayer(layerDef, state, layerCtx);
    if (out.failed) return out.failed;
  }

  return finalizeParallelSuccess({
    inspection,
    integrationWt,
    workerRuns: state.workers,
    workerSummaries: state.workers,
    fallbackTaskIds: state.fallbackIds,
    runId: opts.runId,
    resolvedVerify,
    verifyCommand: opts.verifyCommand,
    receipts: state.receipts,
    tracer: opts.tracer,
    skipFinalVerify: false,
  });
}
