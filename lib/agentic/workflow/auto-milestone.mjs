import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {artProvenance, matchesArtFile} from './art-provenance.mjs';
import { evaluatePresentationScenarios } from '../experience/scenario-evaluator.mjs';
import { normalizeEvidenceManifest } from '../experience/evidence-manifest.mjs';
import { collectVisualQaEvidence, evaluateApiTestVisualGate, visualFingerprints } from './visual-qa-loop.mjs';
import { createCheckpoint, diffSinceCommit, inspectLocalGitRepo, provisionWorktree } from '../../runtime/git-worktree.mjs';
import { runRepoVerifyCommand, stripPriorityFeedbackSections } from '../brownfield.mjs';
import { planBrownfieldParallelLayers, runLayeredBrownfieldCoding } from '../parallel-coder.mjs';

const execFileAsync = promisify(execFile);
import {
  formatGeneratedAssetsPromptBlock,
  runArtAssetPipeline,
  shouldGenerateVisualAssets,
} from './art-asset-pipeline.mjs';

import { largeScope } from './task-difficulty.mjs';

export const AUTO_MILESTONE_MAX_WRITE_PATHS = 12;

function legacyScope(requirements,repositoryProfile,spec) {
  const rows = spec?.requirements || [];
  const text = String(requirements || '');
  const game = repositoryProfile?.productKind === 'interactive_game' || ['unity','unreal'].includes(repositoryProfile?.engine);
  const features = text + JSON.stringify(rows);
  const systems = [/走路|移动|跑步|步行|walking/iu,/骑车|驾驶|载具|driving/iu,/聊天|对话|dialogue/iu,
    /探索|exploration/iu,/战斗|combat/iu,/交易|商店|trading/iu,/建造|crafting/iu];
  return largeScope(text,rows.length,repositoryProfile) || (game && systems.filter(rule=>rule.test(features)).length >= 3);
}

export function assessAutoMilestonePolicy({ requirements = '', repositoryProfile = null, spec = null, taskDifficulty = null } = {}) {
  if (taskDifficulty?.difficulty === 'simple') {
    return {enabled:false,maxMilestones:1,maxTasksTotal:4,maxWritePathsPerTask:12,recommendedInputTokenBudget:null,recommendedExecutionMode:'single_dev'};
  }
  const enabled = taskDifficulty?.difficulty === 'complex' || legacyScope(requirements,repositoryProfile,spec);
  if (!enabled) {
    return { enabled: false, maxMilestones: 1, maxTasksTotal: 12, maxWritePathsPerTask: 8, recommendedInputTokenBudget: null };
  }
  return {
    enabled: true,
    ...(taskDifficulty ? {recommendedExecutionMode:'multi_dev',planningStrategy:'vertical_first'} : {}),
    deferIntermediateVerify: ['unity', 'unreal'].includes(repositoryProfile?.engine),
    maxMilestones: 8,
    maxTasksTotal: 32,
    maxWritePathsPerTask: AUTO_MILESTONE_MAX_WRITE_PATHS,
    recommendedInputTokenBudget: null,
  };
}

function normalizeMilestoneTag(raw) {
  const text = String(raw || '').trim().toUpperCase();
  const match = /^M?([1-9]|1[0-2])$/u.exec(text);
  return match ? `M${match[1]}` : null;
}

export function explicitMilestoneGroups(tasks) {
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
  const targetBuckets = Math.min(maxMilestones, layers.length, Math.max(2, Math.ceil(tasks.length / 4)));
  const targetSize = Math.ceil(tasks.length / targetBuckets);
  const buckets = [];
  let current = [];
  for (let i = 0; i < layers.length; i += 1) {
    const layerTasks = layers[i].tasks;
    const remainingLayers = layers.length - i;
    const remainingBuckets = targetBuckets - buckets.length;
    const shouldSplit = current.length > 0
      && (current.length + layerTasks.length > targetSize || remainingLayers === remainingBuckets - 1)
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

export function partitionTasksIntoMilestones(tasks, { maxMilestones = 8 } = {}) {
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
    `- Scale the plan to the actual subsystems, up to ${policy.maxTasksTotal} cohesive tasks with up to ${policy.maxWritePathsPerTask} writePaths each. For new (0→1) or template interactive products use vertical_first: M1 is a cohesive playable Walking Skeleton led by one primary task with modular files verifying input/focus, native asset fidelity, rendering and UI/HUD before M2..Mn expand subsystems in parallel. Mature brownfield repositories may use module_parallel.`,
    `- Group tasks into 2–${policy.maxMilestones} sequential milestones M1..Mn. Set "milestone" on every task. Start with a working core, then integrate and verify each subsystem.`,
    '- Never depend on a later milestone. Each milestone must compile and pass its tests before the next begins.',
  ].join('\n');
}

export async function prepareArtAssetsWorktree(ctx, common, existingWorktree) {
  const { state, graph, worktreesRoot, runId, tracer, ac, receipts, resolveLlm } = ctx;
  if (canReuseArt(state.artAssets,existingWorktree)) {
    return {
      worktree: existingWorktree,
      startPoint: state.brownfield?.headCommitSha || state.artAssets.provenance[0].stagedCommit,
      assetPromptBlock: formatGeneratedAssetsPromptBlock(state.artAssets, state.repositoryProfile),
    };
  }
  delete state.artAssets;
  const assetContext = {
    repoPath: graph.targetRepoPath || null,
    worktreePath: existingWorktree?.worktreePath || null,
    externalAssetCatalog: state.externalAssetCatalog || null,
    externalAssets: state.onboarding?.manifest?.externalAssets || null,
  };
  if (!shouldGenerateVisualAssets({
    requirements: ctx.requirements,
    repositoryProfile: state.repositoryProfile,
    spec: state.spec,
    ...assetContext,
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
    ...assetContext,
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
  state.artAssets = {...artResult,provenance:artProvenance(integrationWt.worktreePath,artResult.generatedFiles,checkpoint.commitSha)};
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

function taskPaths(task) {
  const tests = Array.isArray(task.tests) ? task.tests : [task.tests];
  return [...task.writePaths || [], ...tests,task.ownedTestPath]
    .filter(p=>typeof p==='string' && p).map(p=>p.replaceAll('\\','/').toLowerCase().replace(/^\.\//u,''));
}

function ownersFor(tasks,file) {
  const direct = tasks.filter(t=>taskPaths(t).some(p=>file===p || file.endsWith('/'+p) || file.startsWith(p.replace(/\/$/u,'')+'/')));
  if (direct.length) return direct;
  const basename = file.split('/').pop();
  return tasks.filter(t=>taskPaths(t).some(p=>p.split('/').pop()===basename));
}

export function selectReworkTasks(tasks,failureText,existingCommit) {
  if (!existingCommit) return tasks;
  if (!failureText) return tasks;
  const text = String(failureText).replaceAll('\\','/').toLowerCase();
  const files = text.replace(/command=[^\r\n]*?[,，]\s*exitcode=-?\d+/gu,'').match(/[\p{L}\d_./-]+\.[a-z][a-z0-9]{0,11}\b/gu) || [];
  const owners = new Set(files.flatMap(file=>ownersFor(tasks,file)));
  if (!owners.size || owners.size===tasks.length) return tasks;
  return scopeMilestoneTasks(tasks.filter(t=>owners.has(t)));
}

function repairOptions(options,startPoint,repairNote,diagnostics='') {
  return {...options,startPoint,repairNote,tasks:selectReworkTasks(options.tasks,[repairNote,diagnostics].join('\n'),startPoint)};
}

function failureDetails(result) {
  return [result?.testResult?.stderr,result?.testResult?.stdout].filter(Boolean).join('\n').trim();
}

function clipFailureDetail(raw) {
  const text = String(raw || '').trim();
  if (text.length <= 2600) return text;
  return `${text.slice(0, 800)}\n...\n${text.slice(-1800)}`;
}

function buildMilestoneFailureFeedback(milestone, result) {
  const detail = clipFailureDetail(failureDetails(result));
  return `自动里程碑 ${milestone.id} 集成后编译或核心测试未通过，请在当前工作区定点修复以下问题后再推进下一里程碑：\n${detail || '请运行仓库测试命令并修复失败用例。'}`;
}

async function gitQuery(cwd, args) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
    return { ok: true, stdout: String(stdout || '').trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function detectAheadIntegrationHead(worktreePath, recordedHead, lastRollback) {
  if (!worktreePath || !recordedHead || lastRollback) return null;
  const head = await gitQuery(worktreePath, ['rev-parse', 'HEAD']);
  if (!head.ok || !head.stdout || head.stdout === recordedHead) return null;
  const dirty = await gitQuery(worktreePath, ['status', '--porcelain']);
  if (!dirty.ok || dirty.stdout) return null;
  const anc = await gitQuery(worktreePath, ['merge-base', '--is-ancestor', recordedHead, head.stdout]);
  if (!anc.ok) return null;
  const subj = await gitQuery(worktreePath, ['log', '-1', '--format=%s', head.stdout]);
  return /^(?:feat\(parallel\): integrated |merge\(parallel\): integrate )/u.test(subj.stdout) ? head.stdout : null;
}

async function verifyAheadMilestoneHead({ ctx, common, inspection, integrationWt, head, skipFinalVerify = false }) {
  const resolvedVerify = common?.verifyCommand || inspection?.testCommands?.[0]?.command || '';
  const diff = await diffSinceCommit({ worktreePath: integrationWt.worktreePath, baseCommitSha: integrationWt.baseCommitSha });
  const testResult = skipFinalVerify
    ? { ok: true, skipped: true, exitCode: 0, command: resolvedVerify, durationMs: 0, stdout: '', stderr: '', commitSha: diff.headCommitSha || head, actualExecuted: false }
    : await runRepoVerifyCommand(integrationWt.worktreePath, resolvedVerify, {
      baseCommitSha: integrationWt.baseCommitSha,
      runSource: 'coding',
      repoPath: inspection.repoPath,
      tracer: ctx.tracer,
      signal: common?.signal,
    });
  const headCommitSha = diff.headCommitSha || head;
  return {
    ok: Boolean(testResult.ok),
    summary: skipFinalVerify
      ? `复用已集成提交 ${headCommitSha.slice(0, 10)}，中间测试后置至最终里程碑。`
      : `复用已集成提交 ${headCommitSha.slice(0, 10)} 复验，测试${testResult.ok ? '通过' : '失败'}。`,
    inspection,
    worktreePath: integrationWt.worktreePath,
    branchName: integrationWt.branchName,
    baseCommitSha: integrationWt.baseCommitSha,
    headCommitSha,
    verifyCommand: resolvedVerify || null,
    checkpoint: { commitSha: headCommitSha },
    diff,
    testResult,
    filesModified: diff.changedFiles,
    receipts: [],
  };
}

function inPlaceRepairOptions(options, head, note, diagnostics) {
  const freshCommon = options.common
    ? { ...options.common, requirements: stripPriorityFeedbackSections(options.common.requirements) }
    : options.common;
  return repairOptions({ ...options, common: freshCommon }, head, note, diagnostics);
}

async function runOneMilestonePass({ ctx, common, milestone, tasks, integrationWt, startPoint, teamOptions, appendCodingMemoryContext, repairNote = null, skipFinalVerify = false }) {
  const repairRef = { existingIntegrationWt: integrationWt, startPoint };
  const verifyScopeHint = skipFinalVerify
    ? '中间里程碑仅完成隔离编码与集成提交，完整回归测试与体验门禁将在最终里程碑统一执行。'
    : '请在现有代码之上增量实现并确保本里程碑编译与测试全部通过。';
  const milestoneNote = [
    `当前自动里程碑：${milestone.id}（${milestone.title}，共 ${tasks.length} 项任务）。前面里程碑与已生成美术资产均已在当前工作区提交，${verifyScopeHint}`,
    repairNote || '',
  ].filter(Boolean).join('\n\n');
  const result = await runLayeredBrownfieldCoding({
    ...common,
    ...repairRef,
    ...teamOptions(ctx, tasks, repairRef),
    isRepairPass:Boolean(repairNote),
    skipFinalVerify,
    runId: `${common.runId}-${milestone.id}${repairNote ? '-fix' : ''}`,
    requirements: `${common.requirements}\n\n## 自动里程碑指令\n${milestoneNote}`,
    memoryForTask: task => appendCodingMemoryContext('', ctx.memoryStore, ctx.projectId, task.writePaths),
    llmForRole: ctx.resolveLlm,
  });
  if (!result.checkpoint) {
    ctx.run.worktreePath = result.worktreePath;
    ctx.run.parallelIntegration=result.parallelSummary;
    const blocked = Object.entries(ctx.state.team?.statuses || {}).filter(([, row]) => row.status === 'failed');
    throw Object.assign(
      Error(`自动里程碑 ${milestone.id} 阻塞：${result.summary}${blocked.map(([id, row]) => `${id} ${row.reason}`).join('；')}`),
      { code: 'team_blocked' },
    );
  }
  return result;
}

function needsFrames(state,milestone) {
  if (state.onboarding?.manifest?.visualPolish?.requireMilestoneScreenshots===true) return true;
  const scenarios=state.spec?.presentationSpec?.scenarios || [];
  return scenarios.some(s=>belongsToMilestone(s,milestone) &&
    s.requiredEvidence?.some(e=>e==='full_frame' || e==='motion_sequence'));
}

function belongsToMilestone(s,milestone) {
  if (s.milestone) return s.milestone===milestone.id;
  return milestone.tasks.some(t=>t.scenarioIds?.includes(s.id) ||
    s.experienceIds?.some(id=>t.experienceIds?.includes(id)));
}

async function checkpoint(ctx,root,baseline,opts) {
  const evidence = await collectVisualQaEvidence(root,{baseline});
  if (!evidence.screenshots.length) return opts?.requireVisualEvidence===true ? {
    ok:false,collectedAt:new Date().toISOString(),screenshotCount:0,blankCount:0,screenshots:[],
    blockingIssues:['里程碑缺少必需的实机完整画面截图证据'],
  } : null;
  const gate = evaluateApiTestVisualGate(evidence,{polishConfig:ctx.state.onboarding?.manifest?.visualPolish});
  ctx.tracer?.log('coding',gate.ok?'info':'warn','early_visual_checkpoint',
    gate.ok?'里程碑截图通过视觉检查':gate.blockingIssues.join('；'));
  return {...evidence.manifest,...gate};
}

function reportMilestone({tracer,state},milestone,scopedTasks,total,res,visualQa,issues) {
  const head = res.headCommitSha;
  const summaryRow = { milestoneId: milestone.id, taskIds: scopedTasks.map(t => t.id), headCommitSha: head,
    ok: Boolean(res.ok), changedFiles: res.diff?.changedFiles?.length || 0 };
  if (issues?.length) summaryRow.blockingIssues=issues;
  if (visualQa) {
    summaryRow.visualQa = visualQa;
    summaryRow.ok &&= visualQa.ok;
  }
  Object.assign(summaryRow,gateStatuses(res,visualQa,issues,summaryRow.ok));
  if (deferFailure(summaryRow,state,milestone,total)) summaryRow.milestoneGateStatus='deferred';
  tracer?.registerArtifact({ nodeId:'coding', stageId:'milestones', name:`milestone-${milestone.id}.json`,
    title:`自动里程碑 ${milestone.id} 阶段报告`, kind:'json', content:JSON.stringify(summaryRow,null,2) });
  tracer?.log('coding', summaryRow.ok ? 'success' : 'warn', 'milestone_done',
    `自动里程碑 ${milestone.id}/${total} 完成（${head.slice(0,10)} · 阶段验收${summaryRow.ok ? '通过' : '待后续复验'}）`);
  return summaryRow;
}

function needsRepair(baseline,res,visualQa,allowFinalRepair = false) {
  return (baseline || allowFinalRepair) && (!res.ok || visualQa?.ok === false);
}

async function resampleCheckpoint(ctx,root,beforeFix,initial,opts) {
  if (!initial) return opts.requireVisualEvidence ? checkpoint(ctx,root,beforeFix,opts) : null;
  const after = await checkpoint(ctx,root,beforeFix,opts);
  return {initial,...(after || {ok:false,blockingIssues:['修复后未生成新截图'],
    collectedAt:new Date().toISOString(),screenshotCount:0,blankCount:0,screenshots:[]})};
}

function evaluationIssues(evaluation,id,excluded=new Set()) {
  if (!evaluation) return [];
  const rows=[...evaluation.blockingFailures || [],...evaluation.scenarioResults || []];
  if (!rows.length && evaluation.ok===false) return ['scenario_evaluation_failed'];
  return rows.filter(s=>!excluded.has(s.scenarioId || s.id || s)).filter(s=>(!s.milestone || s.milestone===id) && s.core!==false && s.verdict!=='pass')
    .map(s=>typeof s==='string' ? s : [s.scenarioId || 'scenario_failed',...s.reasons || []].join(' '));
}

function inScope(s,milestone) {
  if (!s.milestone && !s.experienceIds?.length && !milestone.tasks.some(t=>t.scenarioIds?.includes(s.id))) return true;
  return belongsToMilestone(s,milestone);
}

export function milestoneExperienceIssues({milestone,presentationSpec,evidenceManifest,experienceEvaluation,candidateCommit}) {
  const all = presentationSpec?.scenarios || [];
  const scenarios = all.filter(s=>inScope(s,milestone));
  const excluded = new Set(all.filter(s=>!scenarios.includes(s)).map(s=>s.id));
  const issues=evaluationIssues(experienceEvaluation,milestone.id,excluded);
  if (!evidenceManifest) return [...new Set(issues)];
  const manifest=normalizeEvidenceManifest(evidenceManifest);
  if (manifest.milestone && manifest.milestone!==milestone.id && !scenarios.length) return issues;
  if (candidateCommit && manifest.candidateCommit && candidateCommit!==manifest.candidateCommit) issues.push('candidate_commit_mismatch');
  const evaluation=evaluatePresentationScenarios({presentationSpec:{scenarios},manifest});
  issues.push(...evaluationIssues(evaluation,milestone.id));
  for (const e of manifest.entries) {
    if (e.verdict==='invalidated' && !presentationSpec?.scenarios?.some(s=>s.id===e.scenarioId))
      issues.push('evidence_invalidated '+e.id);
  }
  return [...new Set(issues)];
}

function experienceIssues(state,input,milestone,res) {
  const evidenceManifest=res.evidenceManifest || input.evidenceManifest || state.evidenceManifest;
  const experienceEvaluation=res.experienceEvaluation || input.experienceEvaluation || state.experienceEvaluation;
  if (!evidenceManifest && !experienceEvaluation) return null;
  const presentationSpec=input.presentationSpec || state.spec?.presentationSpec;
  return milestoneExperienceIssues({milestone,presentationSpec,evidenceManifest,experienceEvaluation,candidateCommit:res.headCommitSha});
}

function gateResult(res,issues) {
  return issues.length ? {...res,ok:false,blockingIssues:[...res.blockingIssues || [],...issues]} : res;
}

export function milestoneOptions(common,state,milestone) {
  const scenarios = state.spec?.presentationSpec?.scenarios;
  if (!scenarios?.length || !common) return common;
  const selected = scenarios.filter(s=>inScope(s,milestone));
  const ids = new Set([...milestone.tasks,...selected].flatMap(row=>row.experienceIds || []));
  const flows = state.runtimeProofPolicy?.requiredFlowIds || [];
  const scoped = flows.filter(id=>ids.has(id) || selected.some(s=>s.id===id));
  const spec = {...state.spec,presentationSpec:{...state.spec.presentationSpec,scenarios:selected}};
  const requirements = flows.length ? common.requirements?.replace('\n'+JSON.stringify(flows),'\n'+JSON.stringify(scoped)) : common.requirements;
  return {...common,spec,requirements};
}

async function runInPlaceRepairAttempt({ runPass, options, res, head, visualQa, opts, ctx, root, milestone, receipts }) {
  const { state, tracer } = ctx;
  tracer?.log('coding', 'warn', 'milestone_auto_repair', `自动里程碑 ${milestone.id} 门禁未通过，就地触发 1 轮定点修复后再进入下一里程碑。`);
  delete state.brownfieldLayerProgress;
  const beforeFix = visualQa || opts.requireVisualEvidence ? await visualFingerprints(root) : null;
  const note = visualQa ? '请定点修复视觉缺陷并重新生成截图：'+visualQa.blockingIssues.join('；') : buildMilestoneFailureFeedback(milestone, res);
  try {
    const fixed = await runPass(inPlaceRepairOptions(options, head, note, failureDetails(res)));
    const nextVisualQa = await resampleCheckpoint(ctx, root, beforeFix, visualQa, opts);
    receipts.push(...(fixed.receipts || []));
    return { res: fixed, head: fixed.headCommitSha, visualQa: nextVisualQa };
  } catch (repairErr) {
    if (repairErr?.code !== 'team_blocked' || !res?.checkpoint || !head) throw repairErr;
    tracer?.log('coding', 'warn', 'milestone_auto_repair_fallback', `自动里程碑 ${milestone.id} 就地修复未产生有效改动，保留本轮已集成提交 ${head.slice(0, 10)} 与测试结果供后续恢复。`);
    return { res, head, visualQa };
  }
}

async function recoverAheadHeadIfNeeded({ state, initialWorktree, initialHead, runPass, integrationWt, ctx }) {
  if (!state.blockedMilestone || !initialWorktree || !initialHead || runPass !== runOneMilestonePass) return null;
  const ahead = await detectAheadIntegrationHead(integrationWt.worktreePath, initialHead, ctx.run?.lastRollback);
  if (ahead) {
    ctx.tracer?.log('coding', 'info', 'milestone_head_recovered', `自动里程碑恢复：检测到集成工作区已推进至 ${ahead.slice(0, 10)}（高于旧记录 ${initialHead.slice(0, 10)}），先复验最新提交再定向修复。`);
  }
  return ahead;
}

function isDeferredVerifyPolicy(state) {
  if (state?.autoMilestone?.deferIntermediateVerify === true) return true;
  if (state?.autoMilestone?.deferIntermediateVerify === false) return false;
  return process.env.TASKFLOW_DEFER_MILESTONE_VERIFY === '1';
}

function shouldDeferIntermediateVerify(state, milestone, total) {
  return milestone.index < total && isDeferredVerifyPolicy(state);
}

function repairPoolOptions(options, state, input, milestone, total) {
  if (milestone.index < total || !isDeferredVerifyPolicy(state) || !Array.isArray(input.allTasks) || !input.allTasks.length) {
    return options;
  }
  return { ...options, tasks: scopeMilestoneTasks(input.allTasks) };
}

async function captureMilestoneBaseline(deferVerify, state, milestone, total, root) {
  if (deferVerify) return { opts: { requireVisualEvidence: false }, baseline: null };
  const opts = { requireVisualEvidence: needsFrames(state, milestone) };
  const baseline = (milestone.index < total || opts.requireVisualEvidence) ? await visualFingerprints(root) : null;
  return { opts, baseline };
}

export async function executeMilestoneWithAutoRepair(input) {
  const { runPass=runOneMilestonePass, ctx, common, milestone, total, integrationWt, currentHead, teamOptions, appendCodingMemoryContext, verifyRecoveredHead }=input;
  const { state, tracer } = ctx;
  const scopedTasks = scopeMilestoneTasks(milestone.tasks);
  const deferVerify = shouldDeferIntermediateVerify(state, milestone, total);
  tracer?.log('coding', 'info', 'milestone_start', `自动里程碑 ${milestone.id}/${total} 开始（${scopedTasks.length} 项任务：${scopedTasks.map(t => t.id).join(', ')}${deferVerify ? ' · 测试后置至最终里程碑' : ''}）`);
  delete state.brownfieldLayerProgress;
  const root = integrationWt.worktreePath;
  const { opts, baseline } = await captureMilestoneBaseline(deferVerify, state, milestone, total, root);
  const options = {ctx, common:milestoneOptions(common,state,milestone), milestone, tasks: scopedTasks, integrationWt, teamOptions, appendCodingMemoryContext, skipFinalVerify: deferVerify};
  const passBase = input.repairNote ? repairPoolOptions(options, state, input, milestone, total) : options;
  let res = verifyRecoveredHead
    ? await verifyRecoveredHead()
    : await runPass(repairOptions(passBase,currentHead,input.repairNote));
  const receipts = [...(res.receipts || [])];
  let head = res.headCommitSha;
  const finalDeferredVerify = milestone.index >= total && isDeferredVerifyPolicy(state);
  let visualQa = baseline && res.ok ? await checkpoint(ctx,root,baseline,opts) : null;
  if (!deferVerify && needsRepair(baseline,res,visualQa,finalDeferredVerify)) {
    const repairBase = repairPoolOptions(options, state, input, milestone, total);
    ({ res, head, visualQa } = await runInPlaceRepairAttempt({ runPass, options: repairBase, res, head, visualQa, opts, ctx, root, milestone, receipts }));
  }
  const issues=deferVerify ? null : experienceIssues(state,input,milestone,res);
  res=gateResult(res,issues || []);
  const summaryRow = reportMilestone(ctx,milestone,scopedTasks,total,res,visualQa,issues);
  return { res, head, receipts, summaryRow };
}

function priorMilestones(state,index) {
  return (state.milestones || []).slice(0,index);
}
function milestoneRepairNote(state, milestone, initialHead, repairFeedback) {
  if (state.blockedMilestone !== milestone.id || !initialHead) return null;
  const issues = state.brownfield?.milestoneBlockingIssues || [];
  const hint = issues.some(s => /截图/u.test(s))
    ? '请在 PlayMode 测试中通过 Camera.Render()/RenderTexture 采集至少 1 张真实非空白 PNG 画面截图并写入项目根目录 visual-qa/shot_milestone.png。'
    : '';
  const parts = [repairFeedback, failureDetails(state.brownfield), ...issues, hint].filter(Boolean);
  return parts.join('\n') || '请修复里程碑验收问题';
}

function summaryBlockingIssues(row) {
  return [...(row.blockingIssues || []), ...(row.visualQa?.blockingIssues || [])];
}

function recoveredHeadVerifier({ verifiedMilestoneResult, recoveredAheadHead, milestoneId, blockedMilestone, ctx, common, inspection, integrationWt, skipFinalVerify = false }) {
  if (milestoneId !== blockedMilestone) return null;
  if (verifiedMilestoneResult) return () => verifiedMilestoneResult;
  if (recoveredAheadHead) return () => verifyAheadMilestoneHead({ ctx, common, inspection, integrationWt, head: recoveredAheadHead, skipFinalVerify });
  return null;
}

export async function runAutoMilestoneTeam({
  evidenceManifest,experienceEvaluation,presentationSpec,repairFeedback,
  ctx,
  common,
  allTasks,
  runPass = runOneMilestonePass,
  initialWorktree,
  initialHead,
  verifiedMilestoneResult = null,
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

  let recoveredAheadHead = await recoverAheadHeadIfNeeded({ state, initialWorktree, initialHead, runPass, integrationWt, ctx });
  let currentHead = recoveredAheadHead || initialHead || inspection.sourceCommit;
  let lastResult = null;
  const allReceipts = [];
  const resumeIndex = Math.max(0,milestones.findIndex(m=>m.id===state.blockedMilestone));
  const milestoneSummaries = priorMilestones(state,resumeIndex);

  let blockedMilestone;
  let milestoneBlockingIssues = [];
  for (const milestone of milestones.slice(resumeIndex)) {
    const verifyRecoveredHead = recoveredHeadVerifier({
      verifiedMilestoneResult, recoveredAheadHead, milestoneId: milestone.id, blockedMilestone: state.blockedMilestone,
      ctx, common, inspection, integrationWt, skipFinalVerify: shouldDeferIntermediateVerify(state, milestone, milestones.length),
    });
    const out = await executeMilestoneWithAutoRepair({
      evidenceManifest,experienceEvaluation,presentationSpec,allTasks,
      repairNote: milestoneRepairNote(state, milestone, initialHead, repairFeedback),
      ...(verifyRecoveredHead ? { verifyRecoveredHead } : {}),
      runPass, ctx, common, milestone, total: milestones.length, integrationWt, currentHead, teamOptions, appendCodingMemoryContext,
    });
    verifiedMilestoneResult = null;
    recoveredAheadHead = null;
    currentHead = out.head;
    allReceipts.push(...out.receipts);
    milestoneSummaries.push(out.summaryRow);
    lastResult = out.res;
    if (out.summaryRow.milestoneGateStatus==='blocked') {
      blockedMilestone=milestone.id;
      milestoneBlockingIssues=summaryBlockingIssues(out.summaryRow);
      break;
    }
  }

  state.milestones = milestoneSummaries;
  delete state.teamAssignment;
  return {
    ...lastResult,
    ...aggregateGates(milestoneSummaries),
    ...(blockedMilestone ? {ok:false,blockedMilestone,milestoneBlockingIssues} : {}),
    receipts: allReceipts,
    milestoneSummaries,
    enforcedWritePaths: [...new Set([...allTasks.flatMap(t => t.writePaths || []), ...(state.artAssets?.generatedFiles || [])])],
  };
}

function outcome(ok) {
  if (ok==null) return 'deferred';
  return ok ? 'passed' : 'blocked';
}

function gateStatuses(res,visual,issues,ok) {
  return {milestoneGateStatus:outcome(ok),visualGateStatus:outcome(visual?.ok),
    experienceGateStatus:issues ? outcome(!issues.length) : 'deferred',
    repositoryTestStatus:res.testResult?.skipped ? 'deferred' : outcome(res.testResult?.ok),
    runtimeProofStatus:outcome(res.runtimeProof?.ok)};
}

function aggregateGates(rows) {
  const last=rows.at(-1);
  const result={};
  for (const key of ['milestoneGateStatus','visualGateStatus','experienceGateStatus','repositoryTestStatus','runtimeProofStatus']) {
    result[key]=rows.some(row=>row[key]==='blocked') ? 'blocked' : last?.[key];
  }
  if (result.milestoneGateStatus!=='blocked' && rows.some(row=>!row.ok)) result.milestoneGateStatus='deferred';
  return result;
}

function canReuseArt(assets,worktree) {
  if (!assets?.generatedFiles?.length || !worktree) return false;
  return assets.generatedFiles.every(file=>matchesArtFile(assets,worktree.worktreePath,file));
}

function deferFailure(row,state,milestone,total) {
  return !row.ok && milestone.index<total && state.autoMilestone?.blockOnMilestoneFailure===false;
}
