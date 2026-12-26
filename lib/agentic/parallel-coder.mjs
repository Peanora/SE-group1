import { assignParentDirMetaOwners, workerWriteScope } from './workflow/unity-write-scope.mjs';
import { workerBrief } from './workflow/worker-context.mjs';
import { operateTeam, planDigest } from './workflow/company-supervisor.mjs';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import {
  createCheckpoint,
  diffSinceCommit,
  inspectLocalGitRepo,
  provisionWorktree,
  removeWorktree,
} from '../runtime/git-worktree.mjs';
import { readProjectManifest } from '../runtime/project-manifest.mjs';
import { mountExternalAssets, resolveEffectiveExternalAssets } from '../runtime/external-asset-pool.mjs';
import { isPathAllowed, runBrownfieldDeliveryStep, runRepoVerifyCommand } from './brownfield.mjs';
import { summarizeReceipts } from './llm.mjs';

const execFileAsync = promisify(execFile);
const NO_LFS_FILTER_ARGS = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];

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
    const { stdout, stderr } = await execFileAsync('git', ['-c', 'user.name=Taskflow Agent', '-c', 'user.email=taskflow-agent@local.invalid', ...NO_LFS_FILTER_ARGS, ...args], {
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

function selectDisjointFromLayer(layerTasks, maxWorkers = 3, conflict = taskSetsOverlap) {
  const selected = [];
  const remainder = [];
  for (const task of layerTasks) {
    const paths = Array.isArray(task?.writePaths) ? task.writePaths.map(normalizeWritePrefix).filter(Boolean) : [];
    if (paths.length && selected.length < maxWorkers && !selected.some(existing => conflict(existing, task))) {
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

function buildScopedWorkerRequirements(requirements, task, index, memoryForTask) {
  const memory=memoryForTask?.(task);
  const lines = [
    workerBrief(requirements,task),
    ...(memory ? [memory.slice(0,2000)] : []),
    '',
    `## 当前并行子任务（Worker #${index + 1}）`,
    `- Task ID: ${task.id}`,
    `- Title: ${task.title || task.id}`,
  ];
  if (task.writePaths?.length > 1 && !task.parentId) {
    lines.push('发现可单独交付的前置工作时，可在写入前仅返回 TASKFLOW_SPLIT 加具体文件与原因，请主管拆卡。不得自行扩大范围。');
  }
  if (task.owner) lines.push('- 负责人 ' + task.owner);
  if (task.reason) lines.push('- 主管交接 ' + task.reason);
  const goal = task.goal || task.description;
  if (goal) lines.push(`- Goal: ${goal}`);
  if (Array.isArray(task.writePaths) && task.writePaths.length) {
    lines.push(`- Assigned writePaths: ${task.writePaths.join(', ')}`);
  }
  lines.push('- Keep code concise, focused on this task goal, and avoid unnecessary boilerplate or verbose docblocks.');
  return lines.join('\n');
}

function buildWorkerSuccessRecord(baseRecord, res, fallbackSha) {
  return {
    ...baseRecord,
    commitSha: res.checkpoint?.commitSha || res.headCommitSha || fallbackSha,
    filesModified: res.filesModified || res.diff?.changedFiles || [],
    status: 'passed',
    receipts: res.receipts || [],
    error: null,
  };
}

function failedWorker(baseRecord, error) {
  const receipt = error?.receipt;
  const uncertain = receipt?.executor === 'native' && receipt.finishReason === 'error';
  return { ...baseRecord, commitSha: null, filesModified: [], status: 'failed',
    receipts: receipt ? [receipt] : [], uncertain, splitRequest: error?.code === 'taskflow_split',
    error: error?.message || String(error) };
}

function ownedTasks(tasks,inspection) {
  return workerWriteScope(inspection,null,[]) ? assignParentDirMetaOwners(tasks,inspection.existingPaths) : tasks;
}

async function runSingleParallelWorker(task, index, ctx) {
  const {
    inspection, startPoint, worktreesRoot, runId, requirements,
    llmForRole, spec, resolvedVerify, maxTurns, enforceWriteScope, tracer, signal,
  } = ctx;
  const baseline=await workerBaseline(inspection,startPoint);
  const workerKey = `${runId}-w${index + 1}-${task.id}`;
  const wt = await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: workerKey,
    baseCommit: inspection.sourceCommit,
    startPoint: startPoint || null,
  });
  ctx.created.push(wt);
  const baseRecord = {
    task,
    taskId: String(task.id),
    title: String(task.title || task.id), owner:task.owner,
    branchName: wt.branchName,
    worktreePath: wt.worktreePath,
    writePaths: Array.isArray(task.writePaths) ? [...task.writePaths] : [],
  };
  try {
    const res = await runBrownfieldDeliveryStep({
      llm: typeof llmForRole === 'function' ? llmForRole('coding', task) : llmForRole,
      repoPath: inspection.repoPath,
      sourceCommit: inspection.sourceCommit,
      requirements: buildScopedWorkerRequirements(requirements, task, index,ctx.memoryForTask),
      spec,
      taskPlan: { tasks: [task] }, scopeInventory:baseline,
      worktreesRoot,
      runId: workerKey,
      verifyCommand: resolvedVerify,
      maxTurns,
      allowedWritePaths: enforceWriteScope ? (task.writePaths || null) : null,
      existingWorktree: wt,
      isRepairPass:ctx.isRepairPass,
      skipFinalVerify: true,
      tracer,
      signal,
    });
    const worker = buildWorkerSuccessRecord(baseRecord, res, wt.baseCommitSha);
    if (enforceWriteScope || ctx.isRepairPass) await verifyWorkerDelta(worker,startPoint || inspection.sourceCommit,baseline,ctx);
    return worker;
  } catch (error) {
    return failedWorker(baseRecord, error);
  }
}

async function verifyWorkerDelta(worker, startPoint, inspection, ctx) {
  if (!startPoint) return;
  const result = await runGitIn(worker.worktreePath,['diff','--no-renames','--name-only','-z',startPoint,worker.commitSha]);
  worker.filesModified = result.stdout.split('\0').filter(Boolean);
  if (!worker.filesModified.length && ctx.isRepairPass) {
    Object.assign(worker,{status:'unchanged_ok',skipped:true,commitSha:null});
    return;
  }
  if (!ctx.enforceWriteScope) return;
  if (!worker.filesModified.length) throw Error('本任务没有产生独立变更');
  const scope = workerWriteScope(inspection,worker.task,worker.writePaths);
  const outside = worker.filesModified.filter(file=>!(scope?.isAllowed(file) ?? isPathAllowed(file,worker.writePaths,worker.task?.exactWrites)));
  if (outside.length) throw Error('提交越界：' + outside.join(', '));
}

export async function mergeWorkersIntoIntegration(integrationWt, workerRuns, tracer) {
  const conflicts = [];
  for (const worker of workerRuns) {
    if (worker.status !== 'passed' || !worker.commitSha) continue;
    const mergeRes = await runGitIn(
      integrationWt.worktreePath,
      ['merge', '--no-ff', worker.commitSha, '-m', `merge(parallel): integrate ${worker.taskId}`],
      { allowFailure: true },
    );
    if (!mergeRes.ok) {
      const conflictRes = await runGitIn(integrationWt.worktreePath, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
      const files = conflictRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
      conflicts.push(...(files.length ? files : [`${worker.taskId}:merge-conflict`]));
      worker.status = 'conflict';
      const patch=await runGitIn(integrationWt.worktreePath,['diff','--cc'],{allowFailure:true});
      integrationWt.mergeConflict={taskId:worker.taskId,files,stderr:mergeRes.stderr,patch:patch.stdout.slice(0,64000),
        partialHead:(await runGitIn(integrationWt.worktreePath,['rev-parse','HEAD'])).stdout.trim()};
      tracer?.registerArtifact?.({nodeId:'coding',name:'merge-conflict.json',kind:'json',title:'合并冲突',
        content:{checkpoint:integrationWt.integrationHead,...integrationWt.mergeConflict}});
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
      requirements: buildScopedWorkerRequirements(ctx.requirements, worker.task, index,ctx.memoryForTask),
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
  return workerRuns.map(({ taskId, title, branchName, writePaths, commitSha, filesModified, status, skipped }) => ({
    ...(skipped ? {skipped} : {}),
    taskId, title, branchName, writePaths, commitSha, filesModified, status,
  }));
}

function allUnchanged(workers) {
  return workers.some(w=>w.status==='unchanged_ok') && !workers.some(w=>w.status==='passed');
}

function hasParallelFailure(conflicts, workerRuns) {
  return allUnchanged(workerRuns) || conflicts.length > 0 || workerRuns.some(w => w.status === 'failed');
}

async function buildParallelFailureResult({
  inspection, integrationWt, workerRuns, workerSummaries, conflicts,
  fallbackTaskIds, resolvedVerify, verifyCommand, receipts,
}) {
  const diff = await diffSinceCommit({ worktreePath: integrationWt.worktreePath, baseCommitSha: integrationWt.baseCommitSha });
  const hasConflicts = conflicts.length > 0;
  return {
    ok: false,
    summary: allUnchanged(workerRuns) ? '返工任务均未产生变更，已停止集成。' : hasConflicts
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
      workerCount: new Set(workerRuns.map(w=>w.taskId)).size, attemptCount:workerRuns.length,
      integrationBranch: integrationWt.branchName,
      mergedCommitSha: null, integrationHead:integrationWt.integrationHead, mergeConflict:integrationWt.mergeConflict,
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
  runId, resolvedVerify, verifyCommand, receipts, tracer, skipFinalVerify = false, signal,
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
      runSource: 'coding', repoPath:inspection.repoPath, tracer,
      signal,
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
    skipFinalVerify ? 'info' : testResult.ok ? 'success' : 'warn',
    'parallel_worktree_integrated',
    `完成 ${workerRuns.length} 次 Worktree 派工与集成（分支 ${integrationWt.branchName} · ${diff.changedFiles.length} 文件变更），集成回归测试${skipFinalVerify ? '待最终集成后执行' : testResult.ok ? '通过' : '失败'}。`,
  );

  return {
    ok: Boolean(testResult.ok),
    summary: `多 Worktree 并行编码（${workerRuns.length} 次派工）已集成合并（${diff.changedFiles.length} 个文件变更），集成测试${testResult.ok ? '通过' : '失败'}。`,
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
      workerCount: new Set(workerRuns.map(w=>w.taskId)).size, attemptCount:workerRuns.length,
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
    isRepairPass: options.isRepairPass ?? Boolean(options.existingCandidate || (options.existingIntegrationWt && options.startPoint)),
    repoPath: options.repoPath,
    sourceCommit: options.sourceCommit ?? null,
    startPoint: options.startPoint ?? null,
    existingIntegrationWt: options.existingIntegrationWt ?? null,
    requirements: options.requirements,
    memoryForTask: options.memoryForTask,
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

  const integrationWt = await resolveIntegrationWorktree(opts.existingIntegrationWt, {
    inspection, worktreesRoot: opts.worktreesRoot, runId: opts.runId, startPoint: opts.startPoint,
  });
  const workerCtx = await integrationContext(integrationWt,opts,inspection,resolvedVerify);
  const {workerRuns,conflicts}=await dispatchAndMerge(workerCtx,integrationWt);
  const receipts=workerRuns.flatMap(w=>w.receipts || []);
  if (!conflicts.length && typeof rawOptions.onMergedWorkers === 'function') {
    const passedIds = workerRuns.filter(w => w.status === 'passed').map(w => String(w.taskId));
    if (passedIds.length) await rawOptions.onMergedWorkers({ integrationWt, passedIds });
  }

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
    tracer: opts.tracer, skipFinalVerify: opts.skipFinalVerify, signal: opts.signal,
  });
}

function isResumeProgressEligible(resumeProgress, baseCommit, planRevision) {
  if (!resumeProgress || typeof resumeProgress !== 'object') return false;
  if (resumeProgress.baseCommitSha !== baseCommit) return false;
  if (planRevision && resumeProgress.planRevision !== planRevision) return false;
  const { worktreePath, headCommitSha, completedTaskIds } = resumeProgress;
  return Boolean(worktreePath && headCommitSha && Array.isArray(completedTaskIds) && (completedTaskIds.length || resumeProgress.cards?.length) && existsSync(worktreePath));
}

async function verifyResumeWorktreeClean(worktreePath, baseCommit, headCommitSha) {
  const headRes = await runGitIn(worktreePath, ['rev-parse', 'HEAD'], { allowFailure: true });
  if (!headRes.ok || headRes.stdout.trim() !== headCommitSha) return false;
  const ancestorRes = await runGitIn(worktreePath, ['merge-base', '--is-ancestor', baseCommit, headCommitSha], { allowFailure: true });
  if (!ancestorRes.ok) return false;
  const statusRes = await runGitIn(worktreePath, ['status', '--porcelain'], { allowFailure: true });
  if (!statusRes.ok) return false;
  const dirtyLines = statusRes.stdout
    .split(/\r?\n/u)
    .map(line => line.trimEnd())
    .filter(line => line.trim().length > 0 && !/^\?\?\s+visual-qa(?:\/|$)/u.test(line));
  return dirtyLines.length === 0;
}

async function tryResumeIntegrationWorktree({ inspection, resumeProgress, planRevision, tracer }) {
  if (!isResumeProgressEligible(resumeProgress, inspection.sourceCommit, planRevision)) return null;
  const { worktreePath, branchName, headCommitSha, completedTaskIds } = resumeProgress;
  if (!await verifyResumeWorktreeClean(worktreePath, inspection.sourceCommit, headCommitSha)) return null;

  tracer?.log(
    'coding',
    'info',
    'layered_resume_checkpoint',
    `复用已完成分层断点（跳过 ${completedTaskIds.length} 项已完成任务：${completedTaskIds.join(', ')}，从 ${headCommitSha.slice(0, 10)} 续跑）。`,
  );
  return {
    integrationWt: { worktreePath, branchName, baseCommitSha: inspection.sourceCommit },
    currentHead: headCommitSha,
    completedTaskIds: new Set(completedTaskIds.map(String)),
    workers: Array.isArray(resumeProgress.workers) ? [...resumeProgress.workers] : [],
    fallbackIds: Array.isArray(resumeProgress.fallbackIds) ? [...resumeProgress.fallbackIds] : [],
  };
}

function dispatchConflict(a, b) {
  return (a.owner && String(a.owner).trim().normalize('NFC').toLowerCase() === String(b.owner).trim().normalize('NFC').toLowerCase()) || taskSetsOverlap(a, b);
}

// Re-evaluate readiness at each integrated commit, including after a checkpoint resume.
export function nextReadyBatch(tasks, completed, limit) {
  const ids = new Set(tasks.map(t => String(t.id)));
  if (ids.size !== tasks.length) throw Error('任务依赖图有重复编号');
  const pending = tasks.filter(t => !completed.has(String(t.id)));
  const ready = pending.filter(t => (t.dependsOn || []).every(id => completed.has(String(id))));
  if (!ready.length && pending.length) throw Error('任务依赖有环或缺少前置任务：' + pending.map(t => t.id).join(', '));
  const priority = new Map(ready.map(t => [t, pending.filter(other =>
    (other.dependsOn || []).map(String).includes(String(t.id))).length]));
  ready.sort((a, b) => priority.get(b) - priority.get(a));
  const width = Math.max(1, Math.floor(Number(limit) || 1));
  const first = selectDisjointFromLayer(ready, width, dispatchConflict).parallelBatch;
  if (width === 1 || first.length === width) return first.length ? first : ready.slice(0, 1);
  // A broad folder owner may block several narrower owners. Try the less coupled order too.
  const conflicts = new Map(ready.map(t => [t, ready.filter(other => dispatchConflict(t, other)).length]));
  const byConflict = [...ready].sort((a, b) => conflicts.get(a) - conflicts.get(b));
  const alternative = selectDisjointFromLayer(byConflict, width, dispatchConflict).parallelBatch;
  if (alternative.length > first.length) return alternative;
  return first.length ? first : ready.slice(0, 1);
}

function buildLayerProgressSnapshot(state, ctx) {
  return {
    baseCommitSha: ctx.inspection.sourceCommit,
    planRevision: ctx.planRevision || null,
    worktreePath: ctx.integrationWt.worktreePath,
    branchName: ctx.integrationWt.branchName,
    headCommitSha: state.currentHead,
    completedTaskIds: [...state.completedTaskIds],
    workers: [...state.workers],
    fallbackIds: [...state.fallbackIds],
    updatedAt: new Date().toISOString(),
  };
}

function createLayeredInitialState(resumed, baseCommitSha) {
  if (resumed) {
    return {
      receipts: [],
      workers: resumed.workers,
      fallbackIds: resumed.fallbackIds,
      currentHead: resumed.currentHead,
      completedTaskIds: resumed.completedTaskIds,
    };
  }
  return { receipts: [], workers: [], fallbackIds: [], currentHead: baseCommitSha, completedTaskIds: new Set() };
}

function supervisorIO(ctx, state, raw, tasks, width) {
  const { inspection, integrationWt, tracer } = ctx;
  return {
    tasks, state, width, signal:ctx.signal, select:nextReadyBatch, conflict:dispatchConflict,
    roster:raw.roster, specialists:raw.specialists, workerRounds:raw.workerRounds, repair:Boolean(raw.existingIntegrationWt && raw.startPoint),
    supervise:raw.supervise && (info=>raw.supervise({...info,repo:integrationWt.worktreePath})), failFast:raw.failFast, pausing:raw.pausing, pause:raw.pause,
    dispatch:info=>raw.onDispatch?.(info),
    async save(cards, statuses, reason) {
      tracer?.log('coding','info','runtime_dispatch',reason);
      await ctx.onLayerProgress?.({...buildLayerProgressSnapshot(state,ctx),cards,statuses,reason});
    },
    run(task, startPoint, signal) {
      return runSingleParallelWorker(task, Math.max(0,tasks.findIndex(t=>t.id===task.id)), {
        ...ctx, signal, startPoint, runId:ctx.runId + '-D' + state.workers.length + '-' + task.attempts,
      });
    },
    async merge(worker) {
      if (!await verifyResumeWorktreeClean(integrationWt.worktreePath,inspection.sourceCommit,state.currentHead)) {
        throw Error('集成工作区出现其他变动，已停止合并。');
      }
      return mergeWorkersIntoIntegration(integrationWt,[worker],tracer);
    },
    async cleanup(worker) {
      await cleanupWorkerWorktrees(inspection.repoPath,[worker]);
      const index=ctx.created.findIndex(w=>w.worktreePath===worker.worktreePath);
      if (index>=0) ctx.created.splice(index,1);
    },
    summary:worker=>({...summarizeWorkerRuns([worker])[0],owner:worker.owner,error:worker.error}),
    async head() { return (await runGitIn(integrationWt.worktreePath,['rev-parse','HEAD'])).stdout.trim(); },
  };
}

async function mountIntegrationExternalAssets(inspection, integrationWt) {
  const manifest = await readProjectManifest(inspection.repoPath).catch(() => null);
  const engine = inspection.existingPaths.some(file => /\.uproject$/iu.test(file)) ? 'unreal' : inspection.techStack;
  const mounts = await resolveEffectiveExternalAssets({ manifest, repositoryProfile: { engine } });
  if (mounts.length) await mountExternalAssets(integrationWt.worktreePath, mounts);
}

async function teamWorkspace({inspection,opts,rawOptions,planRevision}) {
  const resumed = await tryResumeIntegrationWorktree({ inspection, resumeProgress: rawOptions.resumeProgress || null, planRevision, tracer: opts.tracer });
  if (rawOptions.resumeProgress?.planRevision === planRevision && !resumed) {
    throw Error('主管断点与当前工作区不一致，已保留现场，不重建或覆盖。');
  }
  const integrationWt = resumed?.integrationWt ?? rawOptions.existingIntegrationWt ?? await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot: opts.worktreesRoot,
    runId: `${opts.runId}-integrated`,
    baseCommit: inspection.sourceCommit,
  });
  await mountIntegrationExternalAssets(inspection, integrationWt);
  if (rawOptions.existingIntegrationWt && !resumed && !await verifyResumeWorktreeClean(integrationWt.worktreePath, inspection.sourceCommit,rawOptions.startPoint)) {
    throw Error('返工候选提交已变化，请先核对工作区。');
  }
  return {resumed,integrationWt};
}

/** Serialize integrations while developers work in parallel on immutable commit snapshots. */
export async function runLayeredBrownfieldCoding(rawOptions = {}) {
  const opts = normalizeParallelCodingOptions(rawOptions);
  const width = Math.max(1, Math.floor(Number(rawOptions.maxWorkers) || 3));
  const inspection = await inspectLocalGitRepo({ repoPath: opts.repoPath, expectedCommit: opts.sourceCommit || undefined });
  const resolvedVerify = opts.verifyCommand || inspection.testCommands[0]?.command || '';
  const planRevision = rawOptions.planRevision || planDigest(opts.tasks);
  const onLayerProgress = typeof rawOptions.onLayerProgress === 'function' ? rawOptions.onLayerProgress : null;
  const {resumed,integrationWt} = await teamWorkspace({inspection,opts,rawOptions,planRevision});
  const baseline=await integrationContext(integrationWt,opts,inspection,resolvedVerify);
  const layerCtx = { ...baseline, integrationWt, planRevision, onLayerProgress };
  const state = createLayeredInitialState(resumed, baseline.startPoint);

  const cards = resumed && rawOptions.resumeProgress.cards || opts.tasks;
  let failure;
  try {
    failure=await operateTeam(supervisorIO(layerCtx,state,rawOptions,ownedTasks(cards,baseline.inspection),width));
  } finally {
    await cleanupWorkerWorktrees(inspection.repoPath,layerCtx.created);
  }
  if (failure || allUnchanged(state.workers)) return buildParallelFailureResult({
    inspection, integrationWt, workerRuns:state.workers, workerSummaries:state.workers,
    conflicts:failure?.conflicts || [], fallbackTaskIds:state.fallbackIds, resolvedVerify,
    verifyCommand:opts.verifyCommand, receipts:state.receipts,
  });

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
    skipFinalVerify: opts.skipFinalVerify,
    signal: opts.signal,
  });
}

async function integrationContext(wt,opts,inspection,resolvedVerify) {
  const startPoint=(await runGitIn(wt.worktreePath,['rev-parse','HEAD'])).stdout.trim();
  wt.integrationHead=startPoint;
  return {...opts,inspection:await workerBaseline(inspection,startPoint),
    startPoint,resolvedVerify,created:[]};
}

async function dispatchAndMerge(ctx,wt) {
  try {
    const batch=ownedTasks(ctx.tasks,ctx.inspection);
    const settled=await Promise.allSettled(batch.map((task,index)=>runSingleParallelWorker(task,index,ctx)));
    const failure=settled.find(r=>r.status==='rejected');
    if (failure) throw failure.reason;
    const workerRuns=settled.filter(r=>r.status==='fulfilled').map(r=>r.value);
    if (!await verifyResumeWorktreeClean(wt.worktreePath,ctx.inspection.sourceCommit,wt.integrationHead))
      throw Error('集成工作区已变化，停止合并');
    const conflicts=await mergeWorkersIntoIntegration(wt,workerRuns,ctx.tracer);
    return {workerRuns,conflicts};
  } finally {
    await cleanupWorkerWorktrees(ctx.inspection.repoPath,ctx.created);
  }
}

async function workerBaseline(inspection,startPoint) {
  if (!startPoint || inspection.integrationHead===startPoint) return inspection;
  const tree=await runGitIn(inspection.repoPath,['ls-tree','-rz','--name-only',startPoint]);
  return {...inspection,integrationHead:startPoint,existingPaths:tree.stdout.split('\0').filter(Boolean)};
}
