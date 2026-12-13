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
  const pa = normalizeWritePrefix(a);
  const pb = normalizeWritePrefix(b);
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
    const hasIntraDep = deps.some(d => taskIds.has(String(d)));
    return !hasIntraDep;
  });
  const selected = [];
  for (const cand of candidates) {
    if (selected.length >= maxWorkers) break;
    if (selected.some(existing => taskSetsOverlap(existing, cand))) continue;
    selected.push(cand);
  }
  return selected.length >= 2 ? selected : [];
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
  const { inspection, worktreesRoot, runId, requirements, llmForRole, spec, resolvedVerify, maxTurns, enforceWriteScope, tracer, signal } = ctx;
  const workerKey = `${runId}-w${index + 1}-${task.id}`;
  const wt = await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: workerKey,
    baseCommit: inspection.sourceCommit,
  });
  const baseRecord = {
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
    return { ...baseRecord, commitSha: null, filesModified: [], status: 'failed', receipts: [], error: error?.message || String(error) };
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

async function buildParallelFailureResult({ inspection, integrationWt, workerRuns, workerSummaries, conflicts, resolvedVerify, verifyCommand, receipts }) {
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
      workers: workerSummaries,
    },
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

async function finalizeParallelSuccess({ inspection, integrationWt, workerRuns, workerSummaries, runId, resolvedVerify, verifyCommand, receipts, tracer }) {
  const checkpoint = await createCheckpoint({
    worktreePath: integrationWt.worktreePath,
    runId,
    nodeId: 'coding',
    message: `feat(parallel): integrated ${workerRuns.length} worktree workers for ${runId}`,
  });
  const diff = await diffSinceCommit({ worktreePath: integrationWt.worktreePath, baseCommitSha: integrationWt.baseCommitSha });
  const testResult = await runRepoVerifyCommand(integrationWt.worktreePath, resolvedVerify, {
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
      workers: workerSummaries,
    },
    receipts,
    usage: summarizeReceipts(receipts),
  };
}

function summarizeWorkerRuns(workerRuns) {
  return workerRuns.map(({ taskId, title, branchName, writePaths, commitSha, filesModified, status }) => ({
    taskId, title, branchName, writePaths, commitSha, filesModified, status,
  }));
}

function hasParallelFailure(conflicts, workerRuns) {
  return conflicts.length > 0 || workerRuns.some(w => w.status === 'failed');
}

/**
 * True Parallel Multi-Worktree Coding + Sequential Integration Merge Engine.
 *
 * Each independent task runs concurrently in its own physically isolated Git Worktree
 * with strict `allowedWritePaths` enforcement. Afterward, an integration worktree is
 * provisioned from `baseCommit` and merges each worker branch sequentially with `--no-ff`.
 * Any merge conflict triggers fail-closed abort (`git merge --abort`), reporting exact
 * conflicted paths while keeping host repository and worker branches intact.
 */
export async function runParallelWorktreeCoding({
  llmForRole,
  repoPath,
  sourceCommit = null,
  requirements,
  spec = null,
  tasks = [],
  worktreesRoot,
  runId,
  verifyCommand = null,
  maxTurns = 14,
  enforceWriteScope = true,
  tracer = null,
  signal,
} = {}) {
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: sourceCommit || undefined });
  const resolvedVerify = verifyCommand || inspection.testCommands[0]?.command || '';

  tracer?.log(
    'coding',
    'info',
    'parallel_worktree_start',
    `启动多 Worktree 真并行编码：共 ${tasks.length} 个独立任务（基线 ${inspection.sourceCommit.slice(0, 10)} · 技术栈 ${inspection.techStack}）。`,
  );

  const workerCtx = { inspection, worktreesRoot, runId, requirements, llmForRole, spec, resolvedVerify, maxTurns, enforceWriteScope, tracer, signal };
  const workerRuns = await Promise.all(tasks.map((task, index) => runSingleParallelWorker(task, index, workerCtx)));
  const receipts = workerRuns.flatMap(w => w.receipts || []);

  const integrationWt = await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: `${runId}-integrated`,
    baseCommit: inspection.sourceCommit,
  });

  const conflicts = await mergeWorkersIntoIntegration(integrationWt, workerRuns, tracer);
  await cleanupWorkerWorktrees(inspection.repoPath, workerRuns);
  const workerSummaries = summarizeWorkerRuns(workerRuns);

  if (hasParallelFailure(conflicts, workerRuns)) {
    return buildParallelFailureResult({ inspection, integrationWt, workerRuns, workerSummaries, conflicts, resolvedVerify, verifyCommand, receipts });
  }
  return finalizeParallelSuccess({ inspection, integrationWt, workerRuns, workerSummaries, runId, resolvedVerify, verifyCommand, receipts, tracer });
}
