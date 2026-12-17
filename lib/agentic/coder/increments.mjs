import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { commitCandidateWorkspace, computeSourceHash } from './workspace.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const planHash = ctx => hash(JSON.stringify(ctx.taskPlan.tasks));

// This runs only in a newly-created disposable candidate. A tree is a full
// snapshot, not an overlay: a file removed in a later increment stays removed.
async function restoreTree(workspace, files, filePolicy = null) {
  const target = validateProjectFiles(files, filePolicy);
  const keep = new Set(target.map(f => f.path));
  for (const prior of await readProjectFiles(workspace, filePolicy)) {
    if (!keep.has(prior.path)) await unlink(path.join(workspace, ...prior.path.split('/')));
  }
  await applyProjectFiles({ workspace, files: target, policy: filePolicy });
  if (computeSourceHash(await readProjectFiles(workspace, filePolicy), filePolicy) !== computeSourceHash(target, filePolicy)) {
    throw new Error('恢复源码与检查点不一致。');
  }
}

export async function restoreWorkingDraft(ctx, taskId) {
  const draft = ctx.draft;
  if (!draft) return;
  if (draft.taskId !== taskId || draft.planRevision !== ctx.taskPlan?.planRevision ||
      computeSourceHash(draft.files, ctx.filePolicy) !== draft.sourceHash) {
    throw new Error('未提交的草稿与任务或文件指纹不匹配，已停止恢复。');
  }
  const before = await readProjectFiles(ctx.workspace, ctx.filePolicy);
  await restoreTree(ctx.workspace, draft.files, ctx.filePolicy);
  ctx.draftBase = new Map(before.map(f => [f.path, f.content]));
  ctx.draft = null;
  ctx.tracer?.log('coding', 'info', 'restore_draft', '已恢复未交付的源码草稿，必须重新自测。');
}

function buildCatalogTree(catalog, files) {
  return files.map(({ path: filePath, content }) => {
    const sha256 = hash(content);
    catalog.contents[sha256] = content;
    return { path: filePath, sha256 };
  });
}

// A rejected candidate may be inspected or used as repair context, but it
// never belongs to the replayable list of verified commits.
export async function saveRejectedBatch(ctx, draft, metadata) {
  if (!draft || !ctx.taskPlan?.tasks || !ctx.onRejectedBatch) return;
  const catalog = ctx.increments ??= { planHash: planHash(ctx), contents: {}, commits: [] };
  const rejected = catalog.rejectedBatches ??= [];
  rejected.push({
    ...metadata, affectedTaskIds: [...draft.affectedTaskIds],
    tree: buildCatalogTree(catalog, draft.files),
    sourceHash: computeSourceHash(draft.files, ctx.filePolicy),
  });
  await ctx.onRejectedBatch(catalog);
}

// Store each distinct file body once. Restore history by reconstructing the
// deterministic Git commits in a new workspace, never by trusting an old path.
export async function saveIncrement(ctx, step, files) {
  if (!ctx.onIncrement || step.isFinalLayer) return;
  const catalog = ctx.increments ??= { planHash: planHash(ctx), contents: {}, commits: [] };
  const tree = buildCatalogTree(catalog, files);
  catalog.commits.push({
    kind: 'single',
    id: step.task.id,
    tree,
    commit: ctx.layerCommits.at(-1),
    taskStatus: structuredClone(ctx.taskStatuses[step.task.id]),
  });
  await ctx.onIncrement(catalog);
}

/**
 * Persist a completed parallel-layer batch snapshot keyed by all merged taskIds
 * so resumption reconstructs the exact deterministic batch commit.
 */
export async function saveParallelIncrement(ctx, { layer, taskIds }, files) {
  if (!ctx.onIncrement || !Array.isArray(taskIds) || !taskIds.length) return;
  const catalog = ctx.increments ??= { planHash: planHash(ctx), contents: {}, commits: [] };
  const tree = buildCatalogTree(catalog, files);
  const taskStatuses = Object.fromEntries(
    taskIds.map(id => [id, structuredClone(ctx.taskStatuses[id])]),
  );
  catalog.commits.push({
    kind: 'parallel_batch',
    layer,
    taskIds: [...taskIds],
    tree,
    commit: ctx.layerCommits.at(-1),
    taskStatuses,
  });
  await ctx.onIncrement(catalog);
}

function readTree(catalog, tree, filePolicy = null) {
  const files = tree.map(({ path: filePath, sha256 }) => {
    const content = catalog.contents[sha256];
    if (typeof content !== 'string' || hash(content) !== sha256) throw new Error('增量文件校验失败。');
    return { path: filePath, content };
  });
  return validateProjectFiles(files, filePolicy);
}

function validateParallelBatchEntry(entry, stepsById, restoredIds) {
  const ids = Array.isArray(entry.taskIds) ? entry.taskIds : [];
  if (!ids.length) throw new Error('并行增量批次缺少任务编号。');
  const expectedSha = entry.commit?.commitSha;
  for (const id of ids) {
    const status = entry.taskStatuses?.[id];
    if (!stepsById.has(id) || restoredIds.has(id) || status?.status !== 'passed') {
      throw new Error('并行增量任务或验收状态已变化。');
    }
    if (status.commitSha !== expectedSha) {
      throw new Error('并行增量提交无法复原，拒绝跨版本继续开发。');
    }
  }
  return ids;
}

function validateIncrementEntry(entry, stepsById, restoredIds) {
  if (entry.kind === 'parallel_batch') {
    return validateParallelBatchEntry(entry, stepsById, restoredIds);
  }
  const id = entry.id;
  if (!stepsById.has(id) || restoredIds.has(id) || entry.taskStatus?.status !== 'passed') {
    throw new Error('增量任务顺序或验收状态已变化。');
  }
  if (entry.taskStatus.commitSha !== entry.commit?.commitSha) {
    throw new Error('增量提交无法复原，拒绝跨版本继续开发。');
  }
  return [id];
}

function applyRestoredStatuses(ctx, entry) {
  if (entry.kind === 'parallel_batch') {
    for (const id of entry.taskIds) ctx.taskStatuses[id] = entry.taskStatuses[id];
    return;
  }
  ctx.taskStatuses[entry.id] = entry.taskStatus;
}

/**
 * Restore single-task and parallel-batch increments into a fresh disposable workspace.
 * Returns a Set of completed task IDs (and attaches `.count` for legacy callers).
 */
export async function restoreIncrements(ctx, steps) {
  const catalog = ctx.increments;
  const restoredIds = new Set();
  if (!catalog) return restoredIds;
  const stepsById = new Map(steps.map(s => [s.task.id, s]));
  const totalRestoredPlanned = catalog.commits.reduce(
    (sum, entry) => sum + (entry.kind === 'parallel_batch' ? (entry.taskIds?.length ?? 0) : 1),
    0,
  );
  if (catalog.planHash !== planHash(ctx) || totalRestoredPlanned >= steps.length) {
    throw new Error('增量检查点与当前任务计划不匹配，请重新规划。');
  }
  for (const batch of catalog.rejectedBatches ?? []) {
    const history = ctx.conflictHistory ??= new Set();
    for (const id of batch.affectedTaskIds) history.add(id);
  }

  let linearIdx = 0;
  for (const entry of catalog.commits) {
    if (!entry.kind && entry.id !== steps[linearIdx]?.task.id) {
      throw new Error('增量任务顺序或验收状态已变化。');
    }
    const ids = validateIncrementEntry(entry, stepsById, restoredIds);
    const files = readTree(catalog, entry.tree, ctx.filePolicy);
    await restoreTree(ctx.workspace, files, ctx.filePolicy);
    const restored = await commitCandidateWorkspace({
      workspace: ctx.workspace,
      files,
      appendCommit: ctx.gitInitialized,
      skipShell: Boolean(ctx.filePolicy),
      commitMessage: entry.commit.message,
      signal: ctx.combinedSignal,
    });
    if (restored.candidateCommit !== entry.commit.commitSha) {
      throw new Error('增量提交无法复原，拒绝跨版本继续开发。');
    }
    ctx.gitInitialized = true;
    ctx.lastCommittedSha = restored.candidateCommit;
    ctx.lastShellHash = restored.shellHash;
    ctx.layerCommits.push(entry.commit);
    applyRestoredStatuses(ctx, entry);
    for (const id of ids) restoredIds.add(id);
    linearIdx += ids.length;
  }
  ctx.emitTaskStatuses();
  ctx.tracer?.log('coding', 'success', 'increment_resume', `已按原始提交校验并恢复 ${restoredIds.size} 个增量任务。`);
  return restoredIds;
}
