import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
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
import { runSyntaxCheck } from './coder/self-check.mjs';
import {
  computeDownstreamTaskIds, failedTaskLedgerEntry, hashTaskFiles, invalidateTaskLedger, isTaskReusableForRecovery,
  newTaskLedgerEntry, ownedTaskFiles, persistTaskLedger, verifyTaskAcceptanceEvidence,
} from './coder/task-ledger.mjs';
import { isWithinWriteScope } from './coder/write-scope.mjs';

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

async function readOwnedGitFiles(repoPath, commit, task) {
  const tree = await runGitIn(repoPath, ['ls-tree', '-rz', commit]);
  const entries = tree.stdout.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    const [mode, , oid] = line.slice(0, tab).split(' ');
    return { path: line.slice(tab + 1), mode, oid };
  });
  return Promise.all(ownedTaskFiles(task, entries)
    .filter(file => /^100[67]/u.test(file.mode)).map(async file => {
      const { stdout } = await execFileAsync('git', ['cat-file', 'blob', file.oid], {
        cwd: repoPath, encoding: 'buffer', windowsHide: true, timeout: 20_000, maxBuffer: 16 * 1024 * 1024,
      });
      return { path: file.path, content: stdout };
    }));
}

function summarizeWorkerTests(result) {
  const count = name => {
    const match = new RegExp('^# ' + name + ' (\\d+)\\r?$', 'mu').exec(result.stdout);
    return match ? Number(match[1]) : null;
  };
  const passed = count('pass');
  const failed = count('fail');
  return { ok: result.ok, passed, failed, skipped: passed === 0 && failed === 0 };
}

async function verifyBrownfieldWorker(ctx, task, wt, result) {
  const candidateCommit = result.checkpoint?.commitSha || result.headCommitSha;
  const files = await readOwnedGitFiles(ctx.inspection.repoPath, candidateCommit, task);
  const writtenFiles = result.diff.changedFiles;
  if (ctx.enforceWriteScope && writtenFiles.some(file => !isWithinWriteScope(file, task.writePaths ?? []))) {
    throw new Error('Worker ' + task.id + ' committed changes outside writePaths.');
  }
  const syntax = await runSyntaxCheck(wt.worktreePath, files, ctx.signal);
  const testsSummary = summarizeWorkerTests(result.testResult);
  const changedOwnedFile = files.some(file => writtenFiles.includes(file.path));
  const evidence = verifyTaskAcceptanceEvidence({
    task, workspaceFiles: files, syntaxErrors: syntax.errors, testsSummary,
    stageCheckOk: result.testResult.ok, checklistVerified: false,
    taskCoverageVerified: changedOwnedFile && result.testResult.ok,
  });
  const entry = newTaskLedgerEntry(task, ctx.layers.get(task.id));
  if (!evidence.verified) return failedTaskLedgerEntry(entry, evidence.failureReason, evidence);
  return {
    ...entry, status: 'passed', candidateCommit, commitSha: candidateCommit,
    writtenFiles, fileHashes: hashTaskFiles(files), acceptanceEvidence: evidence,
    branchName: wt.branchName, sourceCommit: ctx.inspection.sourceCommit, verifyCommand: ctx.resolvedVerify,
  };
}

async function restoreBrownfieldWorker(ctx, task) {
  const entry = ctx.previousTaskLedger?.[task.id];
  if (entry?.status !== 'passed' || ctx.invalidated.has(task.id)
    || entry.sourceCommit !== ctx.inspection.sourceCommit || entry.verifyCommand !== ctx.resolvedVerify) return null;
  if (!/^[a-f0-9]{40,64}$/u.test(entry.candidateCommit ?? '')) return null;
  try {
    const files = await readOwnedGitFiles(ctx.inspection.repoPath, entry.candidateCommit, task);
    if (isTaskReusableForRecovery({ task, ledgerEntry: entry, currentFiles: files })) {
      return { ...entry, title: task.title || task.id, filesModified: entry.writtenFiles, reused: true, modelCalls: 0 };
    }
  } catch {
    return null;
  }
  return null;
}

async function prepareWorkerBase(ctx, task, wt) {
  const dependencies = (task.dependsOn ?? []).filter(id => Object.hasOwn(ctx.taskLedger, id));
  for (const dependency of dependencies) {
    await runGitIn(wt.worktreePath, ['merge', '--no-edit', ctx.taskLedger[dependency].candidateCommit]);
  }
  const head = await runGitIn(wt.worktreePath, ['rev-parse', 'HEAD']);
  return { ...wt, baseCommitSha: head.stdout.trim() };
}

async function runBrownfieldWorker(ctx, task) {
  const previous = await restoreBrownfieldWorker(ctx, task);
  if (previous) return previous;
  for (const id of computeDownstreamTaskIds(ctx.tasks, [task.id])) ctx.invalidated.add(id);
  const { inspection, worktreesRoot, llmForRole, requirements, spec, maxTurns, enforceWriteScope, tracer, signal } = ctx;
  const workerKey = ctx.executionId + '-' + task.id;
  let wt;
  let result;
  let entry;
  try {
    wt = await provisionWorktree({ repoPath: inspection.repoPath, worktreesRoot, runId: workerKey, baseCommit: inspection.sourceCommit });
    wt = await prepareWorkerBase(ctx, task, wt);
    result = await runBrownfieldDeliveryStep({
      llm: typeof llmForRole === 'function' ? llmForRole('coding', task) : llmForRole,
      repoPath: inspection.repoPath, sourceCommit: inspection.sourceCommit,
      requirements: [requirements, '## Assigned parallel task', '- Task ID: ' + task.id,
        '- Title: ' + (task.title || task.id), '- Goal: ' + (task.goal || task.description || '')].join('\n'),
      spec, taskPlan: { tasks: [task] }, worktreesRoot, runId: workerKey,
      verifyCommand: ctx.resolvedVerify, maxTurns, allowedWritePaths: enforceWriteScope ? task.writePaths : null,
      existingWorktree: wt, tracer, signal,
    });
    entry = await verifyBrownfieldWorker(ctx, task, wt, result);
  } catch (error) {
    entry = failedTaskLedgerEntry(newTaskLedgerEntry(task, ctx.layers.get(task.id)), error.message);
  } finally {
    if (wt) await removeWorktree({ repoPath: inspection.repoPath, ...wt, keepBranch: true }).catch(() => {});
  }
  return summarizeBrownfieldWorker(task, wt, entry, result);
}

function summarizeBrownfieldWorker(task, wt, entry, result) {
  return { ...entry, title: task.title || task.id, branchName: wt?.branchName ?? null,
    filesModified: entry.writtenFiles, receipts: result?.receipts ?? [],
    error: entry.acceptanceEvidence?.failureReason ?? null };
}

async function mergeBrownfieldWorker(ctx, worker) {
  if (worker.status !== 'passed') return worker;
  const cwd = ctx.integrationWt.worktreePath;
  const merge = await runGitIn(cwd, ['merge', '--no-ff', worker.candidateCommit, '-m', 'merge(parallel): integrate ' + worker.taskId], { allowFailure: true });
  if (merge.ok) return worker;
  const unresolved = await runGitIn(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']);
  const files = unresolved.stdout.split('\0').filter(Boolean);
  ctx.conflicts.push(...(files.length ? files : [worker.taskId + ':merge-conflict']));
  await runGitIn(cwd, ['merge', '--abort']);
  const error = 'Merge failed for ' + worker.taskId + ': ' + (files.join(', ') || merge.stderr.trim());
  ctx.tracer?.log('coding', 'error', 'parallel_merge_conflict', error);
  return { ...worker, ...failedTaskLedgerEntry(worker, error), error };
}

async function runBrownfieldTaskBatches(ctx) {
  const remaining = new Set(ctx.tasks);
  const workers = [];
  for (let layer = 0; remaining.size; layer += 1) {
    const ready = [...remaining].filter(task => (task.dependsOn ?? []).every(id =>
      !Object.hasOwn(ctx.taskLedger, id) || ctx.taskLedger[id].status === 'passed'));
    if (!ready.length) break;
    for (const task of ready) {
      remaining.delete(task);
      ctx.layers.set(task.id, layer);
    }
    const completed = await Promise.all(ready.map(task => runBrownfieldWorker(ctx, task)));
    for (const actual of completed.sort((a, b) => a.taskId.localeCompare(b.taskId))) {
      const worker = await mergeBrownfieldWorker(ctx, actual);
      ctx.taskLedger[worker.taskId] = workerLedgerEntry(worker);
      workers.push(worker);
    }
  }
  const failed = workers.filter(worker => worker.status === 'failed').map(worker => worker.taskId);
  invalidateTaskLedger(ctx.tasks, ctx.taskLedger, failed);
  return workers;
}

function workerLedgerEntry({ receipts, ...entry }) {
  return entry;
}

async function finishBrownfieldParallel(ctx, workers) {
  const { inspection, integrationWt, resolvedVerify, executionId, taskLedger, conflicts, tracer } = ctx;
  const { worktreePath, branchName, baseCommitSha } = integrationWt;
  await persistTaskLedger({ taskLedger, persistenceDir: ctx.persistenceDir, tracer });
  const incomplete = Object.values(taskLedger).some(task => task.status !== 'passed');
  const testResult = incomplete
    ? { ok: false, exitCode: 1, command: resolvedVerify, durationMs: 0, stdout: '',
      stderr: conflicts.length ? 'Merge conflicts: ' + conflicts.join(', ') : 'Parallel worker failed or is blocked' }
    : await runRepoVerifyCommand(worktreePath, resolvedVerify);
  const checkpoint = incomplete ? null : await createCheckpoint({
    worktreePath, runId: executionId, nodeId: 'coding', message: 'feat(parallel): integrated ' + workers.length + ' worktree workers',
  });
  const diff = await diffSinceCommit({ worktreePath, baseCommitSha });
  const receipts = workers.flatMap(worker => worker.receipts ?? []);
  tracer?.registerArtifact({
    nodeId: 'coding', name: 'brownfield-diff.patch', title: 'Integrated worktree Git diff',
    stageId: 'export', kind: 'code', content: diff.patch || '# No diff generated\n',
  });
  tracer?.log('coding', testResult.ok ? 'success' : 'warn', 'parallel_worktree_integrated',
    'Integrated ' + Object.values(taskLedger).filter(task => task.status === 'passed').length + ' of ' + ctx.tasks.length + ' workers.');
  return {
    ok: testResult.ok, summary: testResult.ok ? 'Integrated worktree verification passed.' : testResult.stderr,
    inspection, worktreePath, branchName, baseCommitSha, headCommitSha: diff.headCommitSha,
    checkpoint, diff, testResult, filesModified: diff.changedFiles, receipts, usage: summarizeReceipts(receipts),
    parallelSummary: {
      enabled: true, workerCount: workers.length, integrationBranch: branchName, mergedCommitSha: checkpoint?.commitSha ?? null,
      conflicts: [...new Set(conflicts)], workers: workers.map(workerLedgerEntry), taskLedger,
    },
  };
}

export async function runParallelWorktreeCoding(options = {}) {
  const {
    repoPath, sourceCommit = null, tasks = [], worktreesRoot, runId, verifyCommand, tracer,
    previousTaskLedger = null,
  } = options;
  const inspection = await inspectLocalGitRepo({ repoPath, expectedCommit: sourceCommit || undefined });
  const resolvedVerify = verifyCommand || inspection.testCommands[0]?.command || 'npm test';
  const executionId = previousTaskLedger ? runId + '-retry-' + randomUUID().slice(0, 8) : runId;
  const integrationWt = await provisionWorktree({
    repoPath: inspection.repoPath, worktreesRoot, runId: executionId + '-integrated', baseCommit: inspection.sourceCommit,
  });
  const failed = Object.values(previousTaskLedger ?? {}).filter(entry => entry.status !== 'passed').map(entry => entry.taskId);
  const ctx = {
    maxTurns: 14, enforceWriteScope: true, ...options, tasks, inspection, resolvedVerify, executionId, integrationWt,
    persistenceDir: options.persistenceDir ?? path.join(worktreesRoot, executionId),
    conflicts: [], layers: new Map(), invalidated: new Set(computeDownstreamTaskIds(tasks, failed)),
    taskLedger: Object.fromEntries(tasks.map(task => [task.id, newTaskLedgerEntry(task)])),
  };
  tracer?.log('coding', 'info', 'parallel_worktree_start', 'Starting ' + tasks.length + ' worktree tasks.');
  const workers = await runBrownfieldTaskBatches(ctx);
  return finishBrownfieldParallel(ctx, workers);
}
