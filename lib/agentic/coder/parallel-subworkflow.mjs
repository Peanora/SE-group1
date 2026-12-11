import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { provisionWorktree, removeWorktree } from '../../runtime/git-worktree.mjs';
import { runAgenticCoder } from '../coder.mjs';
import { selectParallelWorktreeBatch } from '../parallel-coder.mjs';
import { runCandidateGit } from './workspace.mjs';
import { isWithinWriteScope, normalizeWriteScope } from './write-scope.mjs';
import { markTaskFailures, reusableTask, updateTaskLedger, captureCommittedFiles } from './task-recovery.mjs';

export function selectDisjointLayerTasks(tasks, maxWorkers = 3) {
  const limit = Math.floor(maxWorkers);
  if (!Array.isArray(tasks) || tasks.length < 2 || !(limit >= 2)) return [];
  // Topological layering already resolved dependencies. Reuse the worktree overlap rule.
  const candidates = tasks.flatMap(task => {
    const scope = normalizeWriteScope(task?.writePaths)?.map(entry => entry.toLowerCase());
    return scope?.every(Boolean) ? [{ id: task.id, writePaths: scope, dependsOn: [], task }] : [];
  });
  return selectParallelWorktreeBatch(candidates, limit).map(candidate => candidate.task);
}

function workerLayerContext(ctx, layerInfo, task, upstreamLockedFiles) {
  return {
    layer: layerInfo.layerDef.layer,
    totalLayers: layerInfo.totalLayers,
    isFinalLayer: false,
    tasks: [task],
    writePaths: task.writePaths,
    upstreamLockedFiles: [...upstreamLockedFiles],
    previousLayerCommits: ctx.layerCommits,
  };
}

async function runWorker(ctx, worker, layerContext, maxTurns, worktreesRoot) {
  const start = Date.now();
  const { task, worktreePath } = worker;
  try {
    const result = await runAgenticCoder({
      llm: ctx.llm, requirements: ctx.requirements, spec: ctx.spec,
      taskPlan: { ...ctx.taskPlan, tasks: [task] },
      layeredPlan: null, layerContext, allowedWritePaths: task.writePaths,
      rootDir: worktreesRoot, existingWorkspace: worktreePath, baseCommit: worker.baseCommitSha,
      subWorkflow: true, requireFullSelfCheck: false, executable: ctx.executable,
      projectProfile: ctx.projectProfile, useSandbox: ctx.useSandbox, runTests: ctx.runTests,
      reviewDataDir: ctx.reviewDataDir, maxTurns, signal: ctx.combinedSignal, tracer: ctx.tracer,
      onProgress: detail => {
        if (detail.phase !== 'task_status') ctx.onProgress({ ...detail, taskId: task.id, subWorkflow: true });
      },
    });
    return { ...worker, result, durationMs: Date.now() - start };
  } catch (cause) {
    return { ...worker, error: cause };
  }
}

async function verifyWorkerScope(ctx, worker) {
  const { task, result, worktreePath, baseCommitSha } = worker;
  if (worker.error || result?.status !== 'completed') {
    throw new Error(`Parallel sub-workflow ${task.id} failed: ${worker.error?.message ?? result?.error ?? 'missing result'}`);
  }
  const git = args => runCandidateGit(worktreePath, args, { signal: ctx.combinedSignal });
  const { stdout } = await git(['diff', '--name-only', '--no-renames', '-z', baseCommitSha, result.candidateCommit, '--']);
  const writtenFiles = stdout.split('\0').filter(Boolean);
  const scope = normalizeWriteScope(task.writePaths);
  const outside = writtenFiles.filter(file => !isWithinWriteScope(file, scope));
  if (outside.length) {
    throw new Error(`Parallel sub-workflow ${task.id} changed files outside allowedWritePaths: ${outside.join(', ')}`);
  }
  const status = await git(['status', '--porcelain', '-z']);
  if (status.stdout) throw new Error(`Parallel sub-workflow ${task.id} left uncommitted workspace changes.`);
  const evidence = result.taskLedger[task.id];
  if (!evidence?.acceptanceEvidence?.verified) throw new Error(`Task ${task.id} has no verified acceptance evidence.`);
  return { ...evidence, modelCalls: result.turns, durationMs: worker.durationMs,
    writtenFiles, subWorkflow: true, codingRounds: 1 };
}

async function mergeWorker(ctx, worker) {
  ctx.combinedSignal.throwIfAborted();
  const workspace = ctx.workspace;
  const merge = await runCandidateGit(workspace, [
    'merge', '--no-ff', '-m', `merge(taskflow): integrate ${worker.taskId}`, worker.commitSha,
  ], { signal: ctx.combinedSignal, allowFailure: true });
  if (merge.ok) return;
  const unresolved = await runCandidateGit(workspace, ['diff', '--name-only', '--diff-filter=U', '-z'], { allowFailure: true });
  const abort = await runCandidateGit(workspace, ['merge', '--abort'], { allowFailure: true });
  const output = `${merge.stdout}\n${merge.stderr}`.trim();
  const files = unresolved.stdout.split('\0').filter(Boolean);
  const detail = files.length ? `conflicts in ${files.join(', ')}` : output || merge.stopReason;
  throw new Error(`Parallel sub-workflow merge failed for ${worker.taskId}${abort.ok ? ' (merge aborted)' : ''}: ${detail}`);
}

function collectWorkerEvidence(ctx, completed) {
  for (const { task, result } of completed) {
    if (!result) continue;
    ctx.turns += result.turns;
    ctx.receipts.push(...result.receipts);
    ctx.codingChecklists.push(...result.codingChecklists.map(item => ({ ...item, taskId: task.id })));
    ctx.toolLog.push(...result.toolCalls.map(item => ({ ...item, taskId: task.id })));
  }
}

const WIN_MAX_CHECKOUT_GIT_DIR_BYTES = 215;

async function createParallelWorktreesRoot(rootDir) {
  const canonicalRoot = await realpath(rootDir);
  const probe = path.join(canonicalRoot, 'agentic-worktrees-000000', 'wt-gf-0123456789abcdef-0', '.git');
  if (process.platform !== 'win32' || Buffer.byteLength(probe, 'utf8') <= WIN_MAX_CHECKOUT_GIT_DIR_BYTES) {
    return mkdtemp(path.join(canonicalRoot, 'agentic-worktrees-'));
  }
  const shortParent = await realpath(os.tmpdir());
  const shortProbe = path.join(shortParent, 'tf-wt-000000', 'w-0123456789abcdef', '.git');
  if (Buffer.byteLength(shortProbe, 'utf8') > WIN_MAX_CHECKOUT_GIT_DIR_BYTES) {
    throw new Error('Windows temp directory is too long for Git worktree $GIT_DIR limit.');
  }
  return mkdtemp(path.join(shortParent, 'tf-wt-'));
}

async function provisionWorkers(ctx, tasks, worktreesRoot, workers) {
  for (const [index, task] of tasks.entries()) {
    ctx.combinedSignal.throwIfAborted();
    const worktree = await provisionWorktree({
      repoPath: ctx.workspace, worktreesRoot, runId: `gf-${randomBytes(8).toString('hex')}-${index}`,
      baseCommit: ctx.lastCommittedSha, byteExactCheckout: true,
    });
    workers.push({ task, ...worktree });
  }
}

async function cleanupWorkers(repoPath, worktreesRoot, workers) {
  const errors = [];
  let rootStat = null;
  try {
    rootStat = await lstat(worktreesRoot);
  } catch (error) {
    if (error?.code !== 'ENOENT') errors.push(error);
  }
  if (rootStat?.isSymbolicLink()) {
    errors.push(new Error('Refused to clean symbolic link worktreesRoot.'));
    return errors;
  }
  for (const { worktreePath, branchName } of workers) {
    try {
      await removeWorktree({ repoPath, worktreePath, branchName, keepBranch: false, ownedRoot: worktreesRoot });
    } catch (error) {
      errors.push(error);
    }
  }
  if (rootStat) {
    try {
      const latestStat = await lstat(worktreesRoot);
      if (latestStat.isSymbolicLink()) errors.push(new Error('Refused to remove symbolic link worktreesRoot.'));
      else await rm(worktreesRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(error);
    }
  }
  return errors;
}

export async function runGreenfieldParallelLayer(ctx, layerInfo, upstreamLockedFiles, layerStartedAt) {
  const pending = layerInfo.layerTasks.filter(task => !ctx.taskRecoveryState || !reusableTask(ctx, task, ctx.preservedFiles));
  const tasks = selectDisjointLayerTasks(pending, ctx.maxParallelWorkers);
  if (!ctx.gitInitialized || !ctx.lastCommittedSha || !tasks.length) return null;
  const remaining = ctx.maxTurns - ctx.turns;
  if (remaining < 1) throw new Error('Coding turn budget exhausted before parallel sub-workflows could start.');
  const proportional = Math.ceil((remaining * Math.max(2, tasks.length)) / Math.max(1, layerInfo.remainingTaskCount));
  const perWorker = Math.min(remaining, Math.max(12, proportional));
  const worktreesRoot = await createParallelWorktreesRoot(ctx.rootDir);
  const workers = [];
  let failed = false;
  try {
    ctx.tracer?.log('coding', 'info', 'parallel_subworkflow_start', `Layer ${layerInfo.layerDef.layer}: ${tasks.map(task => task.id).join(', ')}`);
    await provisionWorkers(ctx, tasks, worktreesRoot, workers);
    const completed = await Promise.all(workers.map(worker => runWorker(
      ctx, worker, workerLayerContext(ctx, layerInfo, worker.task, upstreamLockedFiles), perWorker, worktreesRoot,
    )));
    collectWorkerEvidence(ctx, completed);
    const { actuals, failures, affectedDownstreamTaskIds } = await integrateWorkers(ctx, completed);
    failed = failures.length > 0;
    ctx.emitTaskStatuses();
    ctx.tracer?.log('coding', 'success', 'parallel_subworkflow_merged', `Layer ${layerInfo.layerDef.layer}: merged ${actuals.length} workers in ${Date.now() - layerStartedAt} ms.`);
    return { mode: 'sub_workflow_parallel', workerCount: completed.length, workers: actuals,
      error: failed ? failures.map(failure => failure.reason).join('; ') : null,
      failedTaskIds: failures.map(failure => failure.id), affectedDownstreamTaskIds };
  } catch (cause) {
    failed = true;
    throw cause;
  } finally {
    const errors = await cleanupWorkers(ctx.workspace, worktreesRoot, workers);
    if (errors.length) {
      const message = `Parallel sub-workflow cleanup failed: ${errors.map(error => error.message).join(', ')}`;
      if (!failed) throw new Error(message);
      ctx.tracer?.log('coding', 'error', 'parallel_subworkflow_cleanup', message);
    }
  }
}

async function integrateWorkers(ctx, completed) {
  const git = args => runCandidateGit(ctx.workspace, args, { signal: ctx.combinedSignal });
  const integrationStatus = await git(['status', '--porcelain', '-z']);
  if (integrationStatus.stdout) throw new Error('Parallel sub-workflow integration workspace has uncommitted changes.');
  await captureCommittedFiles(ctx);
  const beforeMerge = ctx.preservedFiles;
  ctx.lastCommittedSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const actuals = [];
  const failures = [];
  for (const worker of completed.sort((a, b) => a.task.id.localeCompare(b.task.id))) {
    try {
      const actual = await verifyWorkerScope(ctx, worker);
      await mergeWorker(ctx, actual);
      const id = actual.taskId;
      updateTaskLedger(ctx, id, { ...actual, layer: ctx.taskLedger[id].layer });
      actuals.push(actual);
      ctx.lastCommittedSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
      await captureCommittedFiles(ctx);
    } catch (error) {
      const evidence = worker.result?.taskLedger[worker.task.id]?.acceptanceEvidence;
      failures.push({ id: worker.task.id, reason: error.message, evidence: evidence?.verified === false ? evidence : null });
      if (error.message.includes('outside allowedWritePaths')) ctx.failedLayerFiles = beforeMerge;
    }
  }
  const affectedDownstreamTaskIds = markTaskFailures(ctx, failures);
  return { actuals, failures, affectedDownstreamTaskIds };
}
