import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles } from '../../runtime/project-files.mjs';
import { verifyWebShell } from '../../runtime/web-delivery.mjs';
import { computeSourceHash, runCandidateGit } from './workspace.mjs';
import { runSyntaxCheck } from './self-check.mjs';
import {
  failedTaskLedgerEntry, hashTaskFiles, invalidateTaskLedger, isTaskReusableForRecovery, isTaskTestFile,
  newTaskLedgerEntry, ownedTaskFiles, persistTaskLedger, verifyTaskAcceptanceEvidence,
} from './task-ledger.mjs';

export function updateTaskLedger(ctx, id, entry, actuals = {}) {
  ctx.taskLedger[id] = entry;
  ctx.taskStatuses[id] = { ...ctx.taskStatuses[id], ...entry, ...actuals };
  if (!entry.blockedByTasks) delete ctx.taskStatuses[id].blockedByTasks;
}

export function markTaskFailures(ctx, failures) {
  for (const { id, reason, evidence } of failures) {
    if (ctx.taskLedger[id]?.status === 'passed') continue;
    updateTaskLedger(ctx, id, failedTaskLedgerEntry(ctx.taskLedger[id], reason, evidence));
  }
  const failedIds = Object.keys(ctx.taskLedger).filter(id => ctx.taskLedger[id].status === 'failed');
  const affectedDownstreamTaskIds = invalidateTaskLedger([...ctx.tasksById.values()], ctx.taskLedger, failedIds);
  for (const id of affectedDownstreamTaskIds) {
    updateTaskLedger(ctx, id, ctx.taskLedger[id]);
  }
  ctx.emitTaskStatuses();
  return affectedDownstreamTaskIds;
}

export function recordTaskPass(ctx, task, assessment, commit, actuals = {}) {
  const entry = newTaskLedgerEntry(task, ctx.taskLedger[task.id].layer);
  updateTaskLedger(ctx, task.id, {
    ...entry, status: 'passed', candidateCommit: commit, commitSha: commit,
    writtenFiles: actuals.writtenFiles ?? assessment.files.map(file => file.path),
    fileHashes: hashTaskFiles(assessment.files), acceptanceEvidence: assessment.evidence,
  }, actuals);
}

export function assessRecoveryTasks(ctx, tasks, files) {
  const blocked = new Set(ctx.taskRecoveryState.failedTaskIds ?? []);
  for (const task of tasks) {
    const entry = ctx.taskLedger[task.id];
    if (entry.status === 'invalidated' || (entry.status === 'passed'
      && !isTaskReusableForRecovery({ task, ledgerEntry: entry, currentFiles: files }))) blocked.add(task.id);
  }
  invalidateTaskLedger(tasks, ctx.taskLedger, [...blocked]);
  for (const task of tasks) {
    const entry = ctx.taskLedger[task.id];
    if (blocked.has(task.id) && entry.status === 'passed') {
      updateTaskLedger(ctx, task.id, { ...failedTaskLedgerEntry(entry, 'Candidate or task changed'), status: 'invalidated' });
    } else updateTaskLedger(ctx, task.id, entry);
  }
}

export function reusableTask(ctx, task, files) {
  return isTaskReusableForRecovery({
    task, ledgerEntry: ctx.taskLedger[task.id], currentFiles: files,
    failedOrInvalidatedIds: Object.values(ctx.taskLedger)
      .filter(entry => ['failed', 'invalidated'].includes(entry.status)).map(entry => entry.taskId),
  });
}

function priorOwnerVerified(ctx, file) {
  return Object.values(ctx.taskLedger).some(entry => entry.layer !== ctx.activeLayer
    && entry.status === 'passed' && entry.acceptanceEvidence?.checklistVerified
    && entry.fileHashes[file.path] === hashTaskFiles([file])[file.path]);
}

export async function assessLayerTasks(ctx, tasks, files, baseFiles, { reuse = false, stageCheck = ctx.lastStageCheck } = {}) {
  const sourceHash = computeSourceHash(files, { profile: ctx.projectProfile });
  const checklist = ctx.codingChecklists.slice(ctx.stageChecklistStart).findLast(item => item.sourceHash === sourceHash)?.checklist;
  const checklistPaths = new Set(checklist?.checks.filter(item => item.status === 'pass').map(item => item.evidence.path));
  const owned = tasks.map(task => ownedTaskFiles(task, files));
  const uniqueFiles = [...new Set(owned.flat())];
  const syntax = await runSyntaxCheck(ctx.workspace, uniqueFiles, ctx.combinedSignal);
  const tests = stageCheck?.sourceHash === sourceHash ? stageCheck.tests : null;
  return tasks.map((task, index) => {
    const taskFiles = owned[index];
    const previouslyVerified = reuse && taskFiles.length > 0 && taskFiles.every(file => priorOwnerVerified(ctx, file));
    const ownedChecklist = taskFiles.some(file => checklistPaths.has(file.path));
    const ownedTests = tests?.ok && taskFiles.some(file => isTaskTestFile(file.path));
    const evidence = verifyTaskAcceptanceEvidence({
      task, workspaceFiles: files, baseFiles, syntaxErrors: syntax.errors,
      checklistVerified: Boolean(checklist?.ok || previouslyVerified),
      stageCheckOk: stageCheck?.sourceHash === sourceHash && stageCheck.ok,
      testsSummary: tests, isPreexistingReuse: reuse, previouslyVerified,
      taskCoverageVerified: Boolean(ownedChecklist || ownedTests),
    });
    return { task, files: taskFiles, evidence };
  });
}

export async function restoreRecoveryWorkspace(ctx) {
  const state = ctx.taskRecoveryState;
  if (state?.candidateBundle && state.lastCommittedSha) {
    const git = args => runCandidateGit(ctx.workspace, args, { signal: ctx.combinedSignal });
    await git(['init', '--quiet', '--template=', '--object-format=sha1']);
    await git(['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--no-tags', '--', state.candidateBundle, 'HEAD']);
    await git(['checkout', '--quiet', '--detach', state.lastCommittedSha]);
    ctx.gitInitialized = true;
    ctx.restoredCandidateBundle = true;
    ctx.lastCommittedSha = state.lastCommittedSha;
    ctx.lastShellHash = (await verifyWebShell({ workspace: ctx.workspace })).hash;
  }
}

export async function replaceCodingFiles(ctx, current, preserved) {
  await applyProjectFiles({ workspace: ctx.workspace, files: preserved, profile: ctx.projectProfile });
  const keep = new Set(preserved.map(file => file.path));
  for (const file of current) {
    if (!keep.has(file.path)) await rm(path.join(ctx.workspace, file.path));
  }
}

export async function persistCodingRecovery(ctx) {
  const { taskLedger, persistenceDir, taskStatuses, layerCommits, lastCommittedSha } = ctx;
  const failedTaskIds = Object.keys(taskLedger).filter(id => taskLedger[id].status === 'failed');
  const affectedDownstreamTaskIds = Object.keys(taskLedger).filter(id => taskLedger[id].status === 'invalidated');
  const files = ctx.preservedFiles ?? [];
  let candidateBundle = ctx.candidateBundle ?? null;
  if (lastCommittedSha && ctx.gitInitialized && persistenceDir && candidateBundle?.sha !== lastCommittedSha) {
    await mkdir(persistenceDir, { recursive: true, mode: 0o700 });
    ctx.bundleDir ??= await mkdtemp(path.join(persistenceDir, 'candidate-history-'));
    const bundlePath = path.join(ctx.bundleDir, `${lastCommittedSha}.bundle`);
    await runCandidateGit(ctx.workspace, ['bundle', 'create', bundlePath, 'HEAD']);
    candidateBundle = { sha: lastCommittedSha, path: bundlePath };
    ctx.candidateBundle = candidateBundle;
  }
  if (!ctx.subWorkflow) await persistTaskLedger({ taskLedger, persistenceDir, tracer: ctx.tracer });
  return {
    files, preservedFiles: files, lastCommittedSha, taskStatuses, taskLedger, layerCommits,
    failedTaskIds, affectedDownstreamTaskIds, candidateBundle: candidateBundle?.path ?? null, shellHash: ctx.lastShellHash,
  };
}

export async function captureCommittedFiles(ctx) {
  ctx.preservedFiles = await readProjectFiles(ctx.workspace, { profile: ctx.projectProfile });
}
