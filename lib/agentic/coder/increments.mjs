import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles, readProjectFiles, validateProjectFiles } from '../../runtime/project-files.mjs';
import { commitCandidateWorkspace, computeSourceHash } from './workspace.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const planHash = ctx => hash(JSON.stringify(ctx.taskPlan.tasks));

// This runs only in a newly-created disposable candidate. A tree is a full
// snapshot, not an overlay: a file removed in a later increment stays removed.
async function restoreTree(workspace, files) {
  const target = validateProjectFiles(files);
  const keep = new Set(target.map(f => f.path));
  for (const prior of await readProjectFiles(workspace)) {
    if (!keep.has(prior.path)) await unlink(path.join(workspace, ...prior.path.split('/')));
  }
  await applyProjectFiles({ workspace, files: target });
  if (computeSourceHash(await readProjectFiles(workspace)) !== computeSourceHash(target)) {
    throw new Error('恢复源码与检查点不一致。');
  }
}

export async function restoreWorkingDraft(ctx, taskId) {
  const draft = ctx.draft;
  if (!draft) return;
  if (draft.taskId !== taskId || draft.planRevision !== ctx.taskPlan?.planRevision ||
      computeSourceHash(draft.files) !== draft.sourceHash) {
    throw new Error('未提交的草稿与任务或文件指纹不匹配，已停止恢复。');
  }
  const before = await readProjectFiles(ctx.workspace);
  await restoreTree(ctx.workspace, draft.files);
  ctx.draftBase = new Map(before.map(f => [f.path, f.content]));
  ctx.draft = null;
  ctx.tracer?.log('coding', 'info', 'restore_draft', '已恢复未交付的源码草稿，必须重新自测。');
}

// Store each distinct file body once. Restore history by reconstructing the
// deterministic Git commits in a new workspace, never by trusting an old path.
export async function saveIncrement(ctx, step, files) {
  if (!ctx.onIncrement || step.isFinalLayer) return;
  const catalog = ctx.increments ??= { planHash: planHash(ctx), contents: {}, commits: [] };
  const tree = files.map(({ path, content }) => {
    const sha256 = hash(content);
    catalog.contents[sha256] = content;
    return { path, sha256 };
  });
  catalog.commits.push({
    id: step.task.id, tree, commit: ctx.layerCommits.at(-1),
    taskStatus: structuredClone(ctx.taskStatuses[step.task.id]),
  });
  await ctx.onIncrement(catalog);
}

function readTree(catalog, tree) {
  const files = tree.map(({ path, sha256 }) => {
    const content = catalog.contents[sha256];
    if (typeof content !== 'string' || hash(content) !== sha256) throw new Error('增量文件校验失败。');
    return { path, content };
  });
  return validateProjectFiles(files);
}

export async function restoreIncrements(ctx, steps) {
  const catalog = ctx.increments;
  if (!catalog) return 0;
  if (catalog.planHash !== planHash(ctx) || catalog.commits.length >= steps.length) {
    throw new Error('增量检查点与当前任务计划不匹配，请重新规划。');
  }
  for (const [index, entry] of catalog.commits.entries()) {
    if (entry.id !== steps[index]?.task.id || entry.taskStatus.status !== 'passed') {
      throw new Error('增量任务顺序或验收状态已变化。');
    }
    const files = readTree(catalog, entry.tree);
    await restoreTree(ctx.workspace, files);
    const restored = await commitCandidateWorkspace({
      workspace: ctx.workspace, files, appendCommit: ctx.gitInitialized, commitMessage: entry.commit.message, signal: ctx.combinedSignal,
    });
    if (restored.candidateCommit !== entry.commit.commitSha || entry.taskStatus.commitSha !== entry.commit.commitSha) {
      throw new Error('增量提交无法复原，拒绝跨版本继续开发。');
    }
    ctx.gitInitialized = true;
    ctx.lastCommittedSha = restored.candidateCommit;
    ctx.lastShellHash = restored.shellHash;
    ctx.layerCommits.push(entry.commit);
    ctx.taskStatuses[entry.id] = entry.taskStatus;
  }
  ctx.emitTaskStatuses();
  ctx.tracer?.log('coding', 'success', 'increment_resume', '已按原始提交校验并恢复 ' + catalog.commits.length + ' 个增量。');
  return catalog.commits.length;
}
