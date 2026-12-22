import { collectVisualQaEvidence, evaluateApiTestVisualGate, visualFingerprints } from './visual-qa-loop.mjs';
import { createCheckpoint, inspectLocalGitRepo, provisionWorktree } from '../../runtime/git-worktree.mjs';
import { planBrownfieldParallelLayers, runLayeredBrownfieldCoding } from '../parallel-coder.mjs';
import {
  formatGeneratedAssetsPromptBlock,
  runArtAssetPipeline,
  shouldGenerateVisualAssets,
} from './art-asset-pipeline.mjs';

const LARGE_PROJECT_RE = /多里程碑|一次性.*(?:跑完|完整|大型)|尽可能复杂|大型项目|完整商业级|多子系统|多模块|跨系统|multi[- ]?(?:module|system)|(?:模块|子系统|服务).*(?:模块|子系统|服务)/iu;

export const AUTO_MILESTONE_MAX_WRITE_PATHS = 8;
export const AUTO_MILESTONE_INPUT_TOKEN_BUDGET = 16_000_000;

function isLargeProjectTrigger(reqText, reqCount) {
  const modules=new Set(reqText.match(/[\p{L}\d]{2,16}(?:模块|子系统|服务)|\b\w+\s+(?:service|module|subsystem)\b/giu));
  return LARGE_PROJECT_RE.test(reqText) || reqCount>=8 || modules.size>=3 || (reqCount>=6 && reqText.length>=700);
}

export function assessAutoMilestonePolicy({ requirements = '', repositoryProfile = null, spec = null } = {}) {
  const reqCount = Array.isArray(spec?.requirements) ? spec.requirements.length : 0;
  const enabled = isLargeProjectTrigger(String(requirements || ''), reqCount);
  if (!enabled) {
    return { enabled: false, maxMilestones: 1, maxTasksTotal: 8, maxWritePathsPerTask: 6, recommendedInputTokenBudget: null };
  }
  return {
    enabled: true,
    maxMilestones: 3,
    maxTasksTotal: 15,
    maxWritePathsPerTask: AUTO_MILESTONE_MAX_WRITE_PATHS,
    recommendedInputTokenBudget: AUTO_MILESTONE_INPUT_TOKEN_BUDGET,
  };
}

function normalizeMilestoneTag(raw) {
  const text = String(raw || '').trim().toUpperCase();
  const match = /^M?([1-9])$/u.exec(text);
  return match ? `M${match[1]}` : null;
}

function explicitMilestoneGroups(tasks) {
  const tagged = tasks.map(t => ({ task: t, tag: normalizeMilestoneTag(t.milestone || t.milestoneId) }));
  const uniqueTags = [...new Set(tagged.map(x => x.tag).filter(Boolean))].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (uniqueTags.length < 2 || tagged.some(x => !x.tag)) return null;

  const rankById = new Map(tagged.map(x => [String(x.task.id), uniqueTags.indexOf(x.tag)]));
  for (const { task, tag } of tagged) {
    const rank = uniqueTags.indexOf(tag);
    for (const dep of task.dependsOn || []) {
      const depRank = rankById.get(String(dep));
      if (depRank !== undefined && depRank > rank) return null;
    }
  }
  return uniqueTags.map((id, idx) => ({
    id,
    index: idx + 1,
    title: `里程碑 ${id}`,
    tasks: tagged.filter(x => x.tag === id).map(x => x.task),
  }));
}

function balanceLayersIntoMilestones(tasks, maxMilestones) {
  const layers = planBrownfieldParallelLayers(tasks, 4);
  if (layers.length <= 1 || tasks.length < 7) {
    return [{ id: 'M1', index: 1, title: '全量增量交付', tasks }];
  }
  const targetBuckets = Math.min(maxMilestones, layers.length, tasks.length >= 10 ? 3 : 2);
  const targetSize = Math.ceil(tasks.length / targetBuckets);
  const buckets = [];
  let current = [];
  for (let i = 0; i < layers.length; i += 1) {
    const layerTasks = layers[i].tasks;
    const remainingLayers = layers.length - i;
    const remainingBuckets = targetBuckets - buckets.length;
    const shouldSplit = current.length > 0
      && (current.length + layerTasks.length > targetSize || remainingLayers === remainingBuckets)
      && buckets.length < targetBuckets - 1;
    if (shouldSplit) {
      buckets.push(current);
      current = [...layerTasks];
    } else {
      current.push(...layerTasks);
    }
  }
  if (current.length) buckets.push(current);
  return buckets.map((group, idx) => ({
    id: `M${idx + 1}`,
    index: idx + 1,
    title: `自动里程碑 M${idx + 1}`,
    tasks: group,
  }));
}

export function partitionTasksIntoMilestones(tasks, { maxMilestones = 3 } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  if (list.length <= 1) return [{ id: 'M1', index: 1, title: '增量交付', tasks: list }];
  const explicit = explicitMilestoneGroups(list);
  if (explicit) return explicit;
  return balanceLayersIntoMilestones(list, maxMilestones);
}

export function buildAutoMilestonePlanningPromptNote(policy) {
  if (!policy?.enabled) return '';
  return [
    'LARGE-PROJECT AUTO-MILESTONE MODE:',
    `- This is a large multi-subsystem project. Plan up to ${policy.maxTasksTotal} cohesive tasks (up to ${policy.maxWritePathsPerTask} writePaths each) grouped into 2–${policy.maxMilestones} sequential milestones by tagging every task with "milestone": "M1" | "M2" | "M3".`,
    '- Milestone progression rule: M1 = playable core architecture & primary loop (compiles & passes core tests on its own); M2 = deep simulation / AI / traffic / wanted / secondary systems (compiles & passes regression tests); M3 = visual polish, generated art asset binding, missions, audio/UI & full integration tests.',
    '- NEVER let an earlier milestone task depend on a later milestone task. Every milestone MUST leave the repository compiling cleanly with green tests so Taskflow can run automatic milestone CI gates between M1 -> M2 -> M3 without human intervention.',
  ].join('\n');
}

export async function prepareArtAssetsWorktree(ctx, common, existingWorktree) {
  const { state, graph, worktreesRoot, runId, tracer, ac, receipts, resolveLlm } = ctx;
  if (state.artAssets) {
    return {
      worktree: existingWorktree,
      startPoint: existingWorktree ? state.brownfield?.headCommitSha : null,
      assetPromptBlock: formatGeneratedAssetsPromptBlock(state.artAssets, state.repositoryProfile),
    };
  }
  if (!shouldGenerateVisualAssets({
    requirements: ctx.requirements,
    repositoryProfile: state.repositoryProfile,
    spec: state.spec,
  })) {
    return { worktree: existingWorktree, startPoint: null, assetPromptBlock: '' };
  }
  const inspection = await inspectLocalGitRepo({ repoPath: graph.targetRepoPath, expectedCommit: graph.sourceCommit || undefined });
  const integrationWt = existingWorktree || await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: `${runId}-integrated`,
    baseCommit: inspection.sourceCommit,
  });
  const artResult = await runArtAssetPipeline({
    llm: resolveLlm('coding',{capability:'asset_pipeline'}),
    worktreePath: integrationWt.worktreePath,
    requirements: common.requirements,
    repositoryProfile: state.repositoryProfile,
    spec: state.spec,
    signal: ac.signal,
    tracer,
    receipts,
  });
  const checkpoint = await createCheckpoint({
    worktreePath: integrationWt.worktreePath,
    runId,
    nodeId: 'art',
    message: `feat(art): generated ${artResult.generatedFiles.length} visual assets for ${runId}`,
    paths: artResult.generatedFiles,
  });
  state.artAssets = artResult;
  return {
    worktree: integrationWt,
    startPoint: checkpoint.commitSha,
    assetPromptBlock: formatGeneratedAssetsPromptBlock(artResult, state.repositoryProfile),
  };
}

function scopeMilestoneTasks(milestoneTasks) {
  const localIds = new Set(milestoneTasks.map(t => String(t.id)));
  return milestoneTasks.map(t => ({
    ...t,
    dependsOn: (t.dependsOn || []).filter(dep => localIds.has(String(dep))),
  }));
}

function buildMilestoneFailureFeedback(milestone, result) {
  const detail = String(result?.testResult?.stderr || result?.testResult?.stdout || '').trim().slice(0, 2000);
  return `自动里程碑 ${milestone.id} 集成后编译或核心测试未通过，请在当前工作区定点修复以下问题后再推进下一里程碑：\n${detail || '请运行仓库测试命令并修复失败用例。'}`;
}

async function runOneMilestonePass({ ctx, common, milestone, tasks, integrationWt, startPoint, teamOptions, appendCodingMemoryContext, repairNote = null }) {
  const repairRef = { existingIntegrationWt: integrationWt, startPoint };
  const milestoneNote = [
    `当前自动里程碑：${milestone.id}（${milestone.title}，共 ${tasks.length} 项任务）。前面里程碑与已生成美术资产均已在当前工作区提交，请在现有代码之上增量实现并确保本里程碑编译与测试全部通过。`,
    repairNote || '',
  ].filter(Boolean).join('\n\n');
  const result = await runLayeredBrownfieldCoding({
    ...common,
    ...repairRef,
    ...teamOptions(ctx, tasks, repairRef),
    runId: `${common.runId}-${milestone.id}${repairNote ? '-fix' : ''}`,
    requirements: `${common.requirements}\n\n## 自动里程碑指令\n${milestoneNote}`,
    memoryForTask: task => appendCodingMemoryContext('', ctx.memoryStore, ctx.projectId, task.writePaths),
    llmForRole: ctx.resolveLlm,
  });
  if (!result.checkpoint) {
    ctx.run.worktreePath = result.worktreePath;
    const blocked = Object.entries(ctx.state.team?.statuses || {}).filter(([, row]) => row.status === 'failed');
    throw Object.assign(
      Error(`自动里程碑 ${milestone.id} 阻塞：${result.summary}${blocked.map(([id, row]) => `${id} ${row.reason}`).join('；')}`),
      { code: 'team_blocked' },
    );
  }
  return result;
}

async function checkpoint(ctx,root,baseline) {
  const evidence = await collectVisualQaEvidence(root,{baseline});
  if (!evidence.screenshots.length) return null;
  const gate = evaluateApiTestVisualGate(evidence,{polishConfig:ctx.state.onboarding?.manifest?.visualPolish});
  ctx.tracer?.log('coding',gate.ok?'info':'warn','early_visual_checkpoint',
    gate.ok?'里程碑截图通过视觉检查':gate.blockingIssues.join('；'));
  return {...evidence.manifest,...gate};
}

function reportMilestone(tracer,milestone,scopedTasks,total,res,visualQa) {
  const head = res.headCommitSha;
  const summaryRow = { milestoneId: milestone.id, taskIds: scopedTasks.map(t => t.id), headCommitSha: head,
    ok: Boolean(res.ok), changedFiles: res.diff?.changedFiles?.length || 0 };
  if (visualQa) {
    summaryRow.visualQa = visualQa;
    summaryRow.ok &&= visualQa.ok;
  }
  tracer?.registerArtifact({ nodeId:'coding', stageId:'milestones', name:`milestone-${milestone.id}.json`,
    title:`自动里程碑 ${milestone.id} 阶段报告`, kind:'json', content:JSON.stringify(summaryRow,null,2) });
  tracer?.log('coding', summaryRow.ok ? 'success' : 'warn', 'milestone_done',
    `自动里程碑 ${milestone.id}/${total} 完成（${head.slice(0,10)} · 阶段验收${summaryRow.ok ? '通过' : '待后续复验'}）`);
  return summaryRow;
}

function needsRepair(baseline,res,visualQa) {
  return baseline && (!res.ok || visualQa?.ok === false);
}

async function resampleCheckpoint(ctx,root,beforeFix,initial) {
  if (!initial) return null;
  const after = await checkpoint(ctx,root,beforeFix);
  return {initial,...(after || {ok:false,blockingIssues:['修复后未生成新截图'],
    collectedAt:new Date().toISOString(),screenshotCount:0,blankCount:0,screenshots:[]})};
}

export async function executeMilestoneWithAutoRepair({ runPass=runOneMilestonePass, ctx, common, milestone, total, integrationWt, currentHead, teamOptions, appendCodingMemoryContext }) {
  const { state, tracer } = ctx;
  const scopedTasks = scopeMilestoneTasks(milestone.tasks);
  tracer?.log('coding', 'info', 'milestone_start', `自动里程碑 ${milestone.id}/${total} 开始（${scopedTasks.length} 项任务：${scopedTasks.map(t => t.id).join(', ')}）`);
  delete state.brownfieldLayerProgress;
  const root = integrationWt.worktreePath;
  const baseline = milestone.index < total ? await visualFingerprints(root) : null;
  const options = {ctx, common, milestone, tasks: scopedTasks, integrationWt, teamOptions, appendCodingMemoryContext};
  let res = await runPass({...options,startPoint:currentHead});
  const receipts = [...(res.receipts || [])];
  let head = res.headCommitSha;
  let visualQa = baseline && res.ok ? await checkpoint(ctx,root,baseline) : null;
  if (needsRepair(baseline,res,visualQa)) {
    tracer?.log('coding', 'warn', 'milestone_auto_repair', `自动里程碑 ${milestone.id} 门禁未通过，就地触发 1 轮定点修复后再进入下一里程碑。`);
    delete state.brownfieldLayerProgress;
    const beforeFix = visualQa ? await visualFingerprints(root) : null;
    res = await runPass({
      ...options, startPoint: head,
      repairNote: visualQa ? '请定点修复视觉缺陷并重新生成截图：'+visualQa.blockingIssues.join('；') : buildMilestoneFailureFeedback(milestone, res),
    });
    visualQa = await resampleCheckpoint(ctx,root,beforeFix,visualQa);
    receipts.push(...(res.receipts || []));
    head = res.headCommitSha;
  }
  const summaryRow = reportMilestone(tracer,milestone,scopedTasks,total,res,visualQa);
  return { res, head, receipts, summaryRow };
}

export async function runAutoMilestoneTeam({
  ctx,
  common,
  allTasks,
  initialWorktree,
  initialHead,
  teamOptions,
  appendCodingMemoryContext,
}) {
  const { state, graph, worktreesRoot, runId } = ctx;
  const milestones = partitionTasksIntoMilestones(allTasks, state.autoMilestone);
  const inspection = await inspectLocalGitRepo({ repoPath: graph.targetRepoPath, expectedCommit: graph.sourceCommit || undefined });
  const integrationWt = initialWorktree || await provisionWorktree({
    repoPath: inspection.repoPath,
    worktreesRoot,
    runId: `${runId}-integrated`,
    baseCommit: inspection.sourceCommit,
  });

  let currentHead = initialHead || inspection.sourceCommit;
  let lastResult = null;
  const allReceipts = [];
  const milestoneSummaries = [];

  for (const milestone of milestones) {
    const out = await executeMilestoneWithAutoRepair({
      ctx, common, milestone, total: milestones.length, integrationWt, currentHead, teamOptions, appendCodingMemoryContext,
    });
    currentHead = out.head;
    allReceipts.push(...out.receipts);
    milestoneSummaries.push(out.summaryRow);
    lastResult = out.res;
  }

  state.milestones = milestoneSummaries;
  delete state.teamAssignment;
  return {
    ...lastResult,
    receipts: allReceipts,
    milestoneSummaries,
    enforcedWritePaths: [...new Set([...allTasks.flatMap(t => t.writePaths || []), ...(state.artAssets?.generatedFiles || [])])],
  };
}
