import { assessTaskDifficulty } from './task-difficulty.mjs';
import { unityApiWarning } from './domain-packs/unity.mjs';
import {isNativeEngine} from '../../core/contracts.mjs';
import {matchesArtFile} from './art-provenance.mjs';
import { publishVisualQa } from '../../runtime/visual-publisher.mjs';
import { collectSnapshot } from './snapshot-evidence.mjs';
import { workerWriteScope } from './unity-write-scope.mjs';
import { digestText } from '../context.mjs';
import { buildOneShotRuntimeProofFeedback } from './runtime-proof.mjs';
import { createVerificationEvidenceBundle, verificationBundleMismatch, runtimeEvidence } from './brownfield-verification.mjs';
import { deliveryStrategyFor } from './windows-delivery.mjs';
import { resolveRuntimeProofPolicy, formatRuntimeProofContract, formatRuntimeProofBlock } from './runtime-proof.mjs';
import {activeFollowUpWave,completeFollowUpWave,followUpWritePaths} from './follow-up-waves.mjs';
import { currentExperience, recordUnityExperience, releaseExperience } from './unity-experience-evidence.mjs';
import { discoverLocalAssetPoolLibraries, formatExternalAssetCatalogPrompt, mountExternalAssets, resolveEffectiveExternalAssets, scanExternalAssetCatalog, syncExternalAssetJunctions } from '../../runtime/external-asset-pool.mjs';
import { collectRuntimePerfReport, evaluateApiTestVisualGate, visualFingerprints, evaluateVisualPolishGate, collectVisualQaEvidence, formatVisualQaReviewBlock } from './visual-qa-loop.mjs';
import { buildRepositoryProfile } from './repository-profile.mjs';
import { assessAutoMilestonePolicy, partitionTasksIntoMilestones, prepareArtAssetsWorktree, runAutoMilestoneTeam } from './auto-milestone.mjs';
import { collectDomainDesignReviewNotices } from './domain-packs/registry.mjs';
import { mergePresentationSpec } from '../spec/presentation-spec.mjs';
import { mergeExperienceContract } from '../spec/experience-contract.mjs';
import { defaultSandboxExecutable } from '../../runtime/sandbox-platform.mjs';
import { referencedEvidencePaths, verificationEvidencePaths } from './referenced-evidence.mjs';
import { validateDirectTask } from './director.mjs';
import { supervisorPlanner } from './supervisor-agent.mjs';
import { browserProofMatches, runBrowserSupplement } from './browser-supplement.mjs';
import { readGitSnapshot, includeSource } from '../../runtime/git-snapshot.mjs';
import { localUnityServer, localUnityId } from '../../runtime/unity-bootstrap.mjs';
import { localUnrealId, localUnrealServer } from '../../runtime/unreal-adapter.mjs';
import { captureRequirements } from '../spec/intake.mjs';
import { teamOptions, planRepair, repairFeedback } from './company-routing.mjs';
import { unityReviewRisks } from './unity-diagnostics.mjs';
import { compactReviewPatch } from './worker-context.mjs';
import { deliveryAppendix, isCurrentWindowsPlayer, prepareDelivery, shouldDeferWindowsDelivery, verifyDelivery } from './windows-delivery.mjs';
import { continuous } from './supervisor-recovery.mjs';
import { editorForProject, supportsUnitySession, withUnityCandidate } from '../../runtime/unity-candidate.mjs';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { createCheckpoint, inspectLocalGitRepo, resolveInsideWorktree } from '../../runtime/git-worktree.mjs';
import { onboardProject } from '../../runtime/project-onboarder.mjs';
import { readProjectManifest } from '../../runtime/project-manifest.mjs';
import { probeMcpServer } from '../../integrations/mcp-client.mjs';
import { createProjectAdapter } from '../../runtime/project-adapter.mjs';
import { runUniversalBrowserProbe, runUniversalInteractiveE2e } from '../acceptance/playwright-universal.mjs';
import { selectInitialTopology } from './topology-router.mjs';
import { inspectWorkerOutput } from './worker-supervisor.mjs';
import { freezeAndVerifyPublicContract } from './contract-freeze.mjs';
import { verifyExecutorPostRunBoundary } from '../executors/executor-protocol.mjs';
import { evaluateVerificationLevel } from './verification-level.mjs';
import { formatMemoryPromptContext } from '../memory/project-memory-store.mjs';
import { buildSelfImprovingPromptFeedback, distillAndRecordRunLessons } from '../memory/self-improving-loop.mjs';
import { runBrownfieldDeliveryStep, runRepoVerifyCommand } from '../brownfield.mjs';
import { runLayeredBrownfieldCoding } from '../parallel-coder.mjs';
import { buildMeetingAudit, buildMeetingHandoff, registerMeetingArtifacts } from '../nodes/meeting-evidence.mjs';
import { runRequirementsMeeting } from '../meeting.mjs';
import { runDesignReviewGate } from '../design-review.mjs';
import {
  computeCpmSchedule,
  generatePmTaskPlan,
  normalizeSpec,
  renderArchitectureMarkdown,
  renderSchedulePlanMarkdown,
  renderSpecMarkdown,
  renderTasksMarkdown,
  sanitizeRepositoryPath,
  validateTaskExecutionContracts, validateTaskDagStructure, attachCpmSchedule, analyzeParallelPlan,
} from '../planning.mjs';
import { deriveBaseline, bindDesign } from '../spec/design-basis.mjs';
import { requestDesignSpec } from '../spec/request.mjs';
import { extractJsonObject, summarizeReceipts } from '../llm.mjs';
import { runStaticAudit } from '../static-audit.mjs';
import { reviewCandidateAndTests } from '../acceptance/review.mjs';
import {
  buildDeliverySummary,
  buildPspPostmortemReport,
  buildReleaseReceipt,
  buildRtmMatrix,
  projectConsolidatedAppendices,
} from '../reports.mjs';
import { buildRunFactLedger } from '../fact-store.mjs';
import { evaluateRequirementCoverage, renderRequirementCoverageMarkdown } from '../requirement-coverage.mjs';
import { assertReleasePrerequisites, candidateIntegrationIssue, isNodeEnabledInGraph } from './node-registry.mjs';
import { assertMaterialChange, assertBaselineTests } from './change-evidence.mjs';
import { runSupplementTest, supplementTestMatches } from './supplement-test.mjs';
import { auditBehaviorPlan, expandBehaviorPlan, runIndependentTest, shouldAutoProbeBrownfield, syncIndependentTestRequirement } from './independent-test.mjs';
import {
  attachBrownfieldTestMetadata,
  buildFailedRepoTestResult,
  inspectWorktreeVerificationState,
  canForwardTestFailure, isReusableCodingTestResult,
  validateBrownfieldTestEvidence,
} from './brownfield-verification.mjs';

function buildBrownfieldMeetingOptions(ctx) {
  const { resolveLlm, requirements, startFromNodeId, humanFeedback, state, graph, tracer, ac } = ctx;
  const prevMeeting = state.meeting || {};
  const draft = startFromNodeId === 'meeting' && !humanFeedback?.trim() ? state.meetingDraft : null;
  return {
    llm: resolveLlm('spec'),
    compactKickoff: state.preparationPolicy?.mode === 'compact',
    repositoryProfile: state.repositoryProfile,
    requirements,
    meetingDraft: draft,
    saveMeetingDraft: async value => {
      state.meetingDraft = value;
      await ctx.saveMeetingDraft?.();
    },
    revisionFeedback: draft?.revisionFeedback ?? resolveNodeFeedback(ctx,'meeting') ?? state.directorInstructions?.meeting,
    previousPrd: prevMeeting.prd || null,
    parentBaselineId: prevMeeting.baseline?.baselineId || null,
    round: (prevMeeting.round || 0) + 1,
    enableCritiqueRound: graph.enableCrossCritique !== false,
    tracer,
    signal: ac.signal,
  };
}

function resolveRepositoryMeeting(ctx,discussion,source) {
  const {state,graph,tracer,requirements} = ctx;
  delete state.meetingDecision;
  const gate = graph.nodes?.find(n=>n.id==='meeting');
  if (gate?.requireHumanApproval || gate?.kind==='human_gate') return discussion;
  const audit = buildMeetingAudit(source,discussion);
  if (!audit.blockers.length) return discussion;
  // Keep disputed model claims out of the scope supplied to design and coding.
  const original = captureRequirements(requirements);
  if (!original.prd.inScope.length) throw Error('原文缺少可执行的需求条款。');
  const reason = '会议存在争议，主管按项目原始需求继续，争议稿仅供复核。';
  state.meetingDecision = {reason,blockers:audit.blockers,round:audit.round,sourceHash:original.baseline.sourceHash};
  tracer.registerArtifact({nodeId:'meeting',stageId:'meeting',kind:'json',name:'meeting-dispute.json',
    title:'会议争议与主管处理依据',content:JSON.stringify({decision:state.meetingDecision,audit},null,2)});
  tracer.log('meeting','warn','original_scope',reason);
  const note = [reason,'原文 SHA-256 '+original.baseline.sourceHash];
  return {...original,round:audit.round,receipts:discussion.receipts,usage:discussion.usage,
    minutesMarkdown:[discussion.minutesMarkdown,...note].join('\n\n'),
    prdMarkdown:['# 需求基线',...note,requirements].join('\n\n')};
}

async function execMeetingNode(ctx) {
  const { state, graph, tracer, receipts } = ctx;
  const fast = skipDiscussion(ctx);
  const discussion = fast ? captureFastMeeting(ctx) : await runRequirementsMeeting(buildBrownfieldMeetingOptions(ctx));
  const source = { workflowGraph: graph, effectiveRequirements: ctx.requirements };
  const meeting = fast ? discussion : resolveRepositoryMeeting(ctx,discussion,source);
  delete state.meetingDraft;
  state.meeting = meeting;
  for (const receipt of meeting.receipts) if (!receipts.includes(receipt)) receipts.push(receipt);
  registerMeetingArtifacts(tracer, meeting);
  const meetingAudit = buildMeetingAudit(source, meeting);
  const summary = fast ? '快速流程已登记原始需求，跳过讨论与表决。' : state.meetingDecision?.reason || '第 ' + meetingAudit.round + ' 轮需求会议形成 ' + meeting.prd.inScope.length + ' 条需求、' + meetingAudit.critiques.length + ' 条质疑。';
  tracer.finishNode('meeting', { summary, meetingAudit: {...meetingAudit, skippedDiscussion:fast}, handoffToNext: buildMeetingHandoff(source, meeting, summary) });
}

function resolveNodeFeedback(ctx, nodeId) {
  const targeted = ctx.reworkFeedbackByNode?.[nodeId];
  if (targeted) return targeted;
  return ctx.startFromNodeId === nodeId ? (ctx.humanFeedback || null) : null;
}

function appendFeedbackBlock(requirements, heading, feedback) {
  return feedback ? `${requirements}\n\n## ${heading}\n${feedback}` : requirements;
}

function resolveDesignReviewFindings(designReview) {
  if (!designReview) return [];
  if (Array.isArray(designReview.blockingFindings) && designReview.blockingFindings.length) {
    return designReview.blockingFindings;
  }
  if (designReview.verdict === 'pass' || designReview.incomplete) return [];
  const failedItems = (designReview.checklist || [])
    .filter(c => c.status === 'fail')
    .map(c => ({ id: c.id, title: c.item, detail: c.evidence, target: 'planning' }));
  return failedItems.length
    ? failedItems
    : [{ id: 'DRF-01', title: '前置设计评审待修订', detail: designReview.summary || '请按评审意见修订计划。', target: 'planning' }];
}

function withEngineContext(ctx,requirements) {
  const profile = ctx.state.repositoryProfile;
  if (!ctx.state.unityBootstrap && profile?.engine !== 'unity') return requirements;
  requirements += '\n'+unityApiWarning;
  if (profile?.productKind === 'interactive_game') {
    requirements += '\n按任务范围落实体验条款：角色轮廓易辨、场景地标清楚，采用用户语言（中文需求用中文）的可点击界面和入门引导，镜头平滑有阻尼、操作有反馈，调试面板默认收起。用 PlayMode 实测输入与结果。';
  }
  if (!ctx.state.unityBootstrap) return requirements + '\nUnity C#，沿用现有渲染管线和测试入口。';
  return requirements+'\n\n工程约束（不改变需求范围）\n'
    +'目标是 Unity 6 URP 工程，使用 C#，确保构建入口场景可运行。Node.js 仅启动测试。'
    +'Unity 6 可能启用 DisableSceneReload（EnterPlayModeOptions=3），编辑器点 Play 时不会触发 SceneManager.sceneLoaded；运行时入口引导脚本必须同时挂 [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)] 并做好幂等初始化，确保点 Play 绝不黑屏。'
    +'对输入驱动的交互，约定输入采样、逻辑响应和可观察状态的帧顺序。批处理测试需经过真实输入链，分别验证事件到达和业务状态变化，失败时给出各阶段数据，不能直接调用业务方法替代输入验收。'
    +'长链路 PlayMode 端到端测试（如场景巡视、载具/战斗/多终端连续流程）应使用错误汇总列表（Soft Assert：把各子阶段位移/蹲起/碰撞/界面/截图失败原因逐项收集到 List<string> failures，最后统一 Assert.IsEmpty），禁止在第一个子断言处早退隐匿后续缺陷。'
    +'模板的场景加载测试只证明工程可用，请按需求补充实际行为测试，保留既有断言和验收入口。';
}

function pinnedPaths(ctx, review=false) {
  const paths = referencedEvidencePaths({
    requirements: ctx.requirements, existingPaths: ctx.state.brownfield?.inspection?.existingPaths,
    memory: ctx.state.supervisorMemory, extra: [...ctx.requestedSources || [],...review && ctx.state.verificationPaths || []],
  });
  return paths.length ? (review ? paths.slice(0,16) : paths) : undefined;
}

function meetingExperience(state) {
  return state.meeting?.prd?.experienceContract;
}

function canUseDifficultyLlm(ctx) {
  const { run, state } = ctx;
  if (!run?.id || state.directorDirectTask) return false;
  const model = String(run.modelSelection?.model || '').trim().toLowerCase();
  return Boolean(model) && !/^(?:stub|fixture|fake|mock|local-test)\b/u.test(model);
}

async function ensureDifficulty(ctx, role = 'spec') {
  const {state,run,requirements,tracer,ac,receipts} = ctx;
  const input = {requirements,repositoryProfile:state.repositoryProfile,spec:state.spec};
  if (!state.taskDifficulty) {
    const llm = canUseDifficultyLlm(ctx) ? ctx.resolveLlm(role, pinnedPaths(ctx)) : null;
    state.taskDifficulty = await assessTaskDifficulty({...input,llm,
      signal:ac?.signal,tracer,onReceipt:receipt=>receipts.push(receipt)});
  }
  run.taskDifficulty = state.taskDifficulty;
  state.autoMilestone = assessAutoMilestonePolicy({...input,taskDifficulty:state.taskDifficulty});
}

async function execSpecNode(ctx) {
  const { resolveLlm, requirements, state, run, tracer, ac, receipts } = ctx;
  const design = deriveBaseline(tracer, state.meeting);
  await ensureDifficulty(ctx, 'spec');
  const specReqs = appendFeedbackBlock(withEngineContext(ctx,requirements), '规格补齐与返工指令', resolveNodeFeedback(ctx, 'spec') || state.directorInstructions?.spec);
  const patch=clauseRepair(state,requirements);
  const res = await requestDesignSpec({patch, taskDifficulty:state.taskDifficulty,
    llm: resolveLlm('spec', pinnedPaths(ctx)), requirements: specReqs, repositoryProfile: state.repositoryProfile, meeting: state.meeting, design, executionMode: 'brownfield', tracer,
    signal: ac.signal, onReceipt: receipt => receipts.push(receipt),
  });
  let parsed = {};
  try { parsed = extractJsonObject(res.content); } catch (err) {
    tracer.log('spec', 'warn', 'spec_json_parse', `规格 JSON 解析降级：${err?.message || 'invalid json'}`);
  }
  if (patch) parsed=mergeClauseRepair(patch,parsed);
  const experienceContract = mergeExperienceContract(meetingExperience(state), parsed.experienceContract);
  const presentationSpec = mergePresentationSpec(state.meeting, parsed.presentationSpec);
  const result = normalizeSpec({ ...parsed, experienceContract, presentationSpec }, requirements);
  preservePatchedSpec(patch,result);
  const coverage = evaluateRequirementCoverage(requirements, { spec: result.spec, prd: state.meeting?.prd ?? null });
  assertRepairCoverage(patch,coverage);
  const coverageMd = renderRequirementCoverageMarkdown(coverage);
  result.specMarkdown = `${renderSpecMarkdown(result.spec, requirements)}${coverageMd ? `\n${coverageMd}` : ''}`;
  bindDesign(result, design);
  const { spec, specHash, specMarkdown } = result;
  state.spec = spec;
  state.specHash = specHash;
  state.requirementCoverage = coverage;
  run.spec = spec;
  run.specRevision = specHash;
  run.requirementCoverage = coverage;
  if (coverage.uncoveredCount > 0) {
    const preview = coverage.uncoveredClauses.slice(0, 5).map(c => `[${c.id}] ${c.text.slice(0, 80)}`).join('；');
    tracer.log('spec', 'warn', 'spec_coverage_gap', `原始需求有 ${coverage.uncoveredCount}/${coverage.totalTrackableClauses} 条业务条款尚未映射进增量规格：${preview}`);
  }
  tracer.registerArtifact({ nodeId: 'spec', name: 'spec.md', title: '增量设计规格', stageId: 'spec', kind: 'markdown', content: specMarkdown });
  tracer.registerArtifact({ nodeId: 'spec', name: 'spec.json', title: '结构化增量设计规格', kind: 'json', content: spec });
  tracer.finishNode('spec', { proof: { count: spec.requirements?.length, uncovered: coverage.uncoveredCount,
    clauseIds: spec.requirements?.map(r => r.id) }, summary: `生成 ${spec.requirements?.length ?? 0} 条增量需求条款。` });
}

function consumeDirectPlan(ctx,findings) {
  const {state,run}=ctx;
  const raw=state.directorDirectTask;
  delete state.directorDirectTask;
  delete state.directorFastPlan;
  if (state.taskDifficulty?.difficulty === 'complex' || state.preparationPolicy?.requiredStages.length) return null;
  if (run.dispatchPolicy!=='supervisor-v1' || findings.length || resolveNodeFeedback(ctx,'planning')) return null;
  const card=validateDirectTask(raw,raw?.skipDesignReview);
  if (!card) return null;
  const {skipDesignReview,...task}=card;
  const tasks=[{...task,id:'TASK-001',phase:'coding',dependsOn:[],requirementIds:['REQ-001']}];
  const architecture={overview:task.description,layers:[{name:task.title,responsibility:task.description,files:task.writePaths}],
    dataFlow:task.description,persistence:'沿用仓库约定',verificationStrategy:task.acceptance.join('\n')};
  const instruction=[...new Set([state.directorInstructions?.planning,task.description].filter(Boolean))].join('\n');
  state.directorFastPlan={skipDesignReview,reason:task.title,instruction};
  return {source:'model',executionMode:'single_dev',tasks,architecture,schedule:computeCpmSchedule(tasks)};
}

function recordPlanningInventory(state,repo,requirements,run) {
  state.verificationPaths = verificationEvidencePaths(repo,state.onboarding?.manifest || run.projectManifest);
  state.repositoryProfile ??= buildRepositoryProfile({...repo,requirements,unityBootstrap:state.unityBootstrap});
  state.existingAssemblies = repo.existingPaths.filter(file => /\.asmdef$/iu.test(file));
}

async function recordLocalLibraries(ctx,manifest) {
  const profile = ctx.state.repositoryProfile;
  const relevant = ['unreal','unity'].includes(profile?.engine) || profile?.productKind === 'interactive_game' || Boolean(process.env.TASKFLOW_EXTERNAL_ASSETS_DIR);
  if (!relevant || manifest?.externalAssets?.length || ctx.state.localAssetPoolDiscovery) return;
  const {pools,libraries} = await discoverLocalAssetPoolLibraries();
  if (pools.length) ctx.state.localAssetPoolDiscovery = {pools,localAssetLibraries:libraries.slice(0,40)};
}

async function prepareAssetCatalog(ctx, worktreePath = null) {
  const { state, graph } = ctx;
  const root = graph?.targetRepoPath;
  if (!root || (!worktreePath && state.externalAssetCatalog)) return;
  const manifest = state.onboarding?.manifest || await readProjectManifest(root);
  const mounts = await resolveEffectiveExternalAssets({ manifest, repositoryProfile: state.repositoryProfile });
  if (!worktreePath) await recordLocalLibraries(ctx,manifest);
  state.evidenceMounts = mounts;
  if (!mounts.length) return;
  const active = worktreePath ? (await mountExternalAssets(worktreePath, mounts)).mounted : mounts;
  state.externalAssetCatalog = await scanExternalAssetCatalog(worktreePath || root, active);
}

function withAssetCatalog(ctx, requirements) {
  const block = formatExternalAssetCatalogPrompt(ctx.state.externalAssetCatalog);
  return block ? requirements + '\n\n' + block : requirements;
}

function planningFallbackSpec(ctx) {
  const { state, project, requirements, run } = ctx;
  if (state.spec) return state.spec;
  return {
    title: project.name,
    summary: requirements,
    requirements: run.dispatchPolicy
      ? [{ id: 'REQ-001', title: project.name, description: requirements, sourceQuote: requirements }]
      : [],
  };
}

function enforcePlanningContracts(taskPlan,repo,state) {
  const checked=validateTaskExecutionContracts({...taskPlan,existingPaths:repo.existingPaths,
    repositoryProfile:state.repositoryProfile,verificationContract:state.verificationContract});
  if (!checked.adjustments.length) return;
  const structure=validateTaskDagStructure({tasks:checked.tasks,rawTasks:checked.tasks,spec:state.spec || {},
    maxWritePathsPerTask:taskPlan.structure?.maxWritePathsPerTask || state.autoMilestone?.maxWritePathsPerTask || 8});
  if (!structure.ok) throw Object.assign(Error('调整后写入范围或依赖不符合任务约束 '+JSON.stringify(structure)),
    {code:'planning_contract_error',structure});
  const tasks=checked.tasks;
  const schedule=attachCpmSchedule(tasks);
  const parallelPlan=analyzeParallelPlan({tasks,layers:schedule.layers,executionMode:taskPlan.executionMode});
  const planRevision=digestText(JSON.stringify([taskPlan.planRevision,tasks,structure]));
  Object.assign(taskPlan,{structure,tasks,contractAdjustments:checked.adjustments,schedule,parallelPlan,planRevision});
}

async function execPlanningNode(ctx) {
  await prepareAssetCatalog(ctx);
  const { resolveLlm, requirements, project, state, run, tracer, ac, receipts } = ctx;
  const repo = await inspectLocalGitRepo({ repoPath: ctx.graph.targetRepoPath, expectedCommit: ctx.graph.sourceCommit || undefined });
  recordPlanningInventory(state,repo,requirements,run);
  state.unityAssetPaths = repo.existingPaths.filter(p => p.startsWith('Assets/') && !p.startsWith('Assets/ExternalAssets/'));
  await ensureDifficulty(ctx, 'planning');
  const designReviewFindings = resolveDesignReviewFindings(state.designReview);
  const directive=state.directorInstructions?.planning;
  const planningReqs = appendFeedbackBlock(appendFeedbackBlock(withAssetCatalog(ctx, withEngineContext(ctx,requirements)),'主管任务目标',directive), '规划修订与返工指令', resolveNodeFeedback(ctx, 'planning'));
  const taskPlan = consumeDirectPlan(ctx,designReviewFindings) ?? await generatePmTaskPlan({
    compact: run.dispatchPolicy === 'supervisor-v1',
    repositoryProfile: state.repositoryProfile,
    autoMilestone: state.autoMilestone, taskDifficulty:state.taskDifficulty,
    repository: {
      techStack: repo.techStack,
      existingPaths: repo.existingPaths.filter(sanitizeRepositoryPath).slice(0, 200),
      entryPoints: repo.entryPoints.filter(sanitizeRepositoryPath).slice(0, 30),
      testCommands: repo.testCommands.map(cmd => cmd.command),
    },
    designReviewFindings,
    previousTaskPlan: designReviewFindings.length && state.taskPlan?.tasks?.length ? state.taskPlan : null,
    llm: supervisorPlanner(ctx,resolveLlm('planning')),
    requirements: appendFeedbackBlock(planningReqs,'主管可调配的专业人员',state.directorSpecialists?.join('、')),
    spec: planningFallbackSpec(ctx),
    // Repository planning needs real write scopes and vertical M1 even with fast intake.
    workflowTemplate: run.workflowTemplate || 'standard',
    tracer,
    signal: ac.signal,
  });
  if (taskPlan.receipt) receipts.push(taskPlan.receipt);
  enforcePlanningContracts(taskPlan,repo,state);
  const schedule = taskPlan.schedule || computeCpmSchedule(taskPlan.tasks);
  delete state.topologyDecision;
  await ensureBrownfieldOnboardingAndTopology(ctx, taskPlan.tasks);
  state.taskPlan = taskPlan;
  delete state.team;
  delete state.directorCards;
  delete state.teamAssignment;
  run.taskStatuses = {};
  delete state.brownfieldLayerProgress;
  state.schedule = schedule;
  run.tasks = taskPlan.tasks;
  run.schedule = schedule;
  tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '增量架构设计', stageId: 'architecture', kind: 'markdown', content: renderArchitectureMarkdown(taskPlan.architecture, state.spec || { title: project.name }) });
  tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.md', title: '增量任务拆解', stageId: 'tasks', kind: 'markdown', content: renderTasksMarkdown(taskPlan.tasks, state.spec || { title: project.name }) });
  tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: 'PERT/CPM 进度计划', stageId: 'tasks', kind: 'markdown', content: renderSchedulePlanMarkdown(schedule) });
  tracer.finishNode('planning', { proof: { count: taskPlan.tasks.length }, summary: `拆解 ${taskPlan.tasks.length} 项增量任务，关键路径工期 ${schedule.totalExpectedHours}h。` });
}

function registerBrownfieldDesignReviewArtifacts(tracer, dr) {
  tracer.registerArtifact({ nodeId: 'design_review', name: 'design-review-report.md', title: '前置设计评审报告', stageId: 'review', kind: 'markdown', content: dr.designReviewMarkdown });
  tracer.registerArtifact({ nodeId: 'design_review', name: 'test-plan.md', title: '测试计划与矩阵', stageId: 'review', kind: 'markdown', content: dr.testPlanMarkdown });
  tracer.registerArtifact({ nodeId: 'design_review', name: 'risk-register.md', title: 'RMMM 风险登记册', stageId: 'review', kind: 'markdown', content: dr.riskRegisterMarkdown });
}

function buildDesignReviewOptions(ctx) {
  const { resolveLlm, requirements, project, state, tracer, ac } = ctx;
  const domainNotice = collectDomainDesignReviewNotices({
    requirements,
    repositoryProfile: state.repositoryProfile,
    state,
    graph: ctx.graph,
  });
  const reviewReqs = appendFeedbackBlock(
    appendFeedbackBlock(requirements, '平台前置资产声明', domainNotice),
    '主管评审重点',
    state.directorInstructions?.design_review,
  );
  return {
    taskDifficulty:state.taskDifficulty,
    llm: resolveLlm('review', pinnedPaths(ctx,true)),
    requirements: withAssetCatalog(ctx, reviewReqs),
    spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
    prd: state.meeting?.prd ?? null,
    taskPlan: state.taskPlan || { tasks: [] },
    schedule: state.schedule || null,
    executionMode: 'brownfield',
    adaptive: state.preparationPolicy?.mode === 'compact',
    workflowTemplate:ctx.run.workflowTemplate,
    existingPaths: state.unityAssetPaths || state.existingAssemblies,
    repositoryProfile: state.repositoryProfile,
    priorBlockingFindings: resolveDesignReviewFindings(state.designReview),
    tracer,
    signal: ac.signal,
  };
}

export async function designSnapshot(ctx, load=readGitSnapshot) {
  try {
    return await collectSnapshot(ctx,load);
  } catch (error) {
    ctx.ac.signal.throwIfAborted();
    throw Object.assign(Error('平台只读快照证据缺口 '+error.message),{code:'platform_evidence_gap'});
  }

}

function reviewChanges(state,options,sourceSnapshot) {
  const prior = state.reviewInputs;
  const spec = digestText(JSON.stringify(options.spec));
  const priorTestPlan = prior?.spec===spec ? state.designReview?.testPlan : undefined;
  const plan = digestText(JSON.stringify([options.taskPlan.tasks,options.taskPlan.architecture]));
  const snapshot = JSON.parse(sourceSnapshot || '{}');
  const evidence = snapshot.evidenceHash;
  const delta=reviewDelta(prior,options.taskPlan,state.snapshotHashes,snapshot);
  state.snapshotHashes = Object.fromEntries((snapshot.files || []).map(f=>[f.path,f.evidenceHash]));
  const matrix = digestText(JSON.stringify(priorTestPlan?.testMatrix || []));
  return {...options,sourceSnapshot,priorTestPlan,delta,inputHashes:{plan,evidence,spec,matrix,taskHashes:delta.taskHashes},
    planChanged:Boolean(prior && plan!==prior.plan), evidenceChanged:Boolean(prior && prior.evidence!==evidence),
    matrixChanged:Boolean(prior && (state.matrixChanged || prior.matrix!==matrix))};
}

async function execDesignReviewNode(ctx) {
  const { state, tracer, receipts } = ctx;
  await prepareAssetCatalog(ctx);
  const options = buildDesignReviewOptions(ctx);
  const snapshot = ctx.supplement || await designSnapshot(ctx);
  const drOptions = reviewChanges(state,options,snapshot);
  const dr = await runDesignReviewGate(drOptions);
  const matrix=digestText(JSON.stringify(dr.testPlan.testMatrix));
  state.reviewInputs = { ...drOptions.inputHashes, matrix };
  state.matrixChanged = matrix!==drOptions.inputHashes.matrix;
  const passed = !dr.incomplete && dr.verdict === 'pass';
  if (!passed && !dr.incomplete && !dr.blockingFindings?.length) {
    dr.blockingFindings = resolveDesignReviewFindings(dr);
  }
  state.designReview = dr;
  receipts.push(...(dr.receipts || []));
  registerBrownfieldDesignReviewArtifacts(tracer, dr);
  const summary = `前置设计评审${passed ? '通过' : '未通过'}（${dr.verdict}），识别 ${dr.risks.length} 项风险。`;
  tracer.finishNode('design_review', { status: passed ? 'passed' : 'failed', summary, proof: { count: dr.testPlan?.testMatrix?.length } });
  if (!passed) throw new Error(summary);
}

async function enforceBrownfieldContractFreeze(ctx, manifest) {
  const { state, run, graph } = ctx;
  const contractFiles = Array.isArray(manifest?.contractFiles) ? manifest.contractFiles : [];
  if (!contractFiles.length || !graph?.targetRepoPath || state.contractFreeze?.frozen) return contractFiles.length > 0;
  const freezeRes = await freezeAndVerifyPublicContract({
    workspace: graph.targetRepoPath,
    contractFiles,
    checkCommands: Array.isArray(manifest?.contractChecks) ? manifest.contractChecks : [],
    signal: ctx.ac?.signal,
  });
  state.contractFreeze = freezeRes;
  run.contractFreeze = freezeRes;
  if (!freezeRes.frozen) {
    throw new Error(`公共契约冻结校验未通过，阻止编码/并行展开：${freezeRes.blockers.join('；')}`);
  }
  return true;
}

function computeBrownfieldTopology(graph, manifest, state, tasks, hasSharedContracts) {
  return selectInitialTopology({
    tasks,
    coupledBugFix: graph?.workflowPreset === 'single_dev_mvp',
    hasSharedContracts,
    contractsFrozen: Boolean(state.contractFreeze?.frozen),
    isUnfamiliarRepo: Boolean(graph?.targetRepoPath && !manifest),
    maxDevelopers: Number(graph?.maxDevelopers || 3),
  });
}

async function ensureBrownfieldOnboardingAndTopology(ctx, tasks = []) {
  const { state, run, graph } = ctx;
  if (!state.onboarding && graph?.targetRepoPath) {
    state.onboarding = await onboardProject(graph.targetRepoPath, { dryRun: false }).catch(() => null);
    run.projectManifest = state.onboarding?.manifest || null;
  }
  const manifest = state.onboarding?.manifest || run.projectManifest || null;
  state.runtimeProofPolicy ??= resolveRuntimeProofPolicy({ manifest, spec: state.spec });
  const hasSharedContracts = await enforceBrownfieldContractFreeze(ctx, manifest);
  if (!state.topologyDecision || (tasks.length > 0 && state.topologyDecision.action !== 'add_readonly_diagnostician')) {
    state.topologyDecision = computeBrownfieldTopology(graph, manifest, state, tasks, hasSharedContracts);
    run.topologyDecision = state.topologyDecision;
  }
}

function appendCodingMemoryContext(requirements, memoryStore, projectId, paths = []) {
  if (!memoryStore || !projectId) return requirements;
  const entries = memoryStore.recall({ projectId, role: 'coding', paths, limit: 10 });
  const block = formatMemoryPromptContext(entries);
  const { block: selfLoopBlock } = buildSelfImprovingPromptFeedback({ memoryStore, projectId, role: 'coding' });
  return [requirements, block, selfLoopBlock].filter(Boolean).join('\n\n');
}

function serialWritePaths(taskPlan, llm) {
  if (!llm.nativeAgent) return null;
  const paths = taskPlan?.tasks?.flatMap(t => t.writePaths ?? []) || [];
  if (taskPlan && !paths.length) throw new Error('没有可用的编码写入范围，请从任务规划节点返工。');
  return paths.length ? [...new Set(paths)] : null;
}

function existingWorktreeRef(bf) {
  if (!bf?.worktreePath) return null;
  return { worktreePath: bf.worktreePath, branchName: bf.branchName, baseCommitSha: bf.baseCommitSha };
}

function shouldUseIncrementalRework(codingFeedback, existingWorktree, tracer) {
  const active = Boolean(codingFeedback && existingWorktree && existsSync(existingWorktree.worktreePath));
  if (active) {
    tracer.log('coding', 'info', 'incremental_rework_reuse', `复用已有集成工作区 ${existingWorktree.branchName} 执行定点增量返工，跳过全量并行重编。`);
  }
  return active;
}

function buildCodingCommonOptions(ctx, codingFeedback) {
  const { requirements, state, graph, worktreesRoot, runId, tracer, ac } = ctx;
  const assigned = appendFeedbackBlock(withAssetCatalog(ctx, withEngineContext(ctx,requirements)),'主管派工意见',state.directorInstructions?.coding);
  const baseReqs = appendFeedbackBlock(assigned, '运行态证明契约', formatRuntimeProofContract(state.runtimeProofPolicy,{deliveryStrategy:deliveryStrategyFor(ctx)}));
  return {
    repoPath: graph.targetRepoPath,
    sourceCommit: graph.sourceCommit || null,
    requirements: appendFeedbackBlock(baseReqs, ctx.state.pendingRecovery ? '主管自动返工' : '人工补充指令', codingFeedback),
    spec: state.spec || null,
    worktreesRoot,
    runId,
    tracer,
    signal: ac.signal,
  };
}

export function reuseTeamAssignment(state,feedback) {
  const saved = state.teamAssignment;
  const progress = state.brownfieldLayerProgress;
  if (!saved?.repair || !feedback || feedback === saved.feedback || !progress) return saved;
  const failed = Array.isArray(progress.workers)
    ? progress.workers.some(row => row?.status === 'failed')
    : Object.values(progress.statuses || {}).some(row => row?.status === 'failed');
  if (!failed) return saved;
  state.brownfield.headCommitSha = progress.headCommitSha || state.brownfield.headCommitSha;
  delete state.teamAssignment;
  delete state.brownfieldLayerProgress;
  return null;
}

async function resolveTeamAssignment(ctx, allTasks, feedback, existingWorktree, artStartPoint) {
  const { state } = ctx;
  const wave=activeFollowUpWave(state);
  if(wave) return waveAssignment(state,wave,existingWorktree);
  const saved = reuseTeamAssignment(state, repairFeedback(feedback));
  if (saved) return { assignment: saved, reused: true };
  const startPoint = existingWorktree && state.brownfield?.headCommitSha
    ? state.brownfield.headCommitSha
    : artStartPoint;
  const repair = existingWorktree && startPoint ? { existingIntegrationWt: existingWorktree, startPoint } : null;
  const tasks = feedback && repair ? await planRepair(ctx, state.team?.tasks || allTasks, feedback) : allTasks;
  const assignment = { tasks, repair, feedback: repairFeedback(feedback) };
  state.teamAssignment = assignment;
  return { assignment, reused: false };
}

async function runTeam(ctx, common, allTasks, feedback, existingWorktree, artStartPoint = null) {
  const { state, run } = ctx;
  const { assignment, reused } = await resolveTeamAssignment(ctx, allTasks, feedback, existingWorktree, artStartPoint);
  const saved = reused ? assignment : null;
  const {repair,tasks} = assignment;
  const result = await runLayeredBrownfieldCoding({
    ...common, ...repair, ...teamOptions(ctx,tasks,repair), isRepairPass:Boolean(feedback && repair && !assignment.waveId),
    ...(assignment.waveId?{runId:common.runId+'-'+assignment.waveId}:{}),
    requirements:appendFeedbackBlock(common.requirements,'主管交接',saved?.feedback && !common.requirements.includes(saved.feedback) ? saved.feedback : null),
    memoryForTask:task=>appendCodingMemoryContext('',ctx.memoryStore,ctx.projectId,task.writePaths),
    llmForRole:ctx.resolveLlm,
  });
  if (!result.checkpoint) {
    run.worktreePath = result.worktreePath;
    run.parallelIntegration=result.parallelSummary;
    const blocked = Object.entries(state.team?.statuses || {}).filter(([,row])=>row.status==='failed');
    throw Object.assign(Error(result.summary + blocked.map(([id,row])=>id+' '+row.reason).join('；')), {code:'team_blocked'});
  }
  delete state.teamAssignment;
  ctx.tracer.registerArtifact({nodeId:'coding',stageId:'tasks',name:'company-dispatch.json',
    title:'主管派工与集成记录',kind:'json',content:JSON.stringify(state.team,null,2)});
  return result;
}

function collectReviewBlockingIssues(review) {
  const aggregated = [...(review.blockingCodeDefects || []), ...(review.blockingVerificationGaps || [])];
  if (aggregated.length) return aggregated;
  return (review.seats || []).flatMap(seat =>
    (seat?.issues || []).filter(i => i?.severity === 'blocking' || i?.severity === 'critical'),
  );
}

function formatReviewReworkSummary(review) {
  if (!review || review.verdict === 'pass') return null;
  const issues = collectReviewBlockingIssues(review);
  if (!issues.length && !review.openBlockingIssues) return null;
  const lines = issues.slice(0, 16).map(i => {
    const loc = i.evidence?.path || i.file || i.target || 'review';
    const detail = String(i.detail || i.description || i.symptom || '').slice(0, 260);
    return `- [${loc}] ${i.title || '阻塞问题'}：${detail}`;
  });
  return `复用已有完成编码的隔离工作区，定点修复独立审查发现的以下阻塞项并保持原有全部测试通过：\n${lines.join('\n') || review.summary || '请按审查意见修复阻塞项。'}`;
}

export function deriveCodingRetryFeedback(state) {
  const failedTest = state?.brownfield?.testResult;
  if (failedTest?.ok === false) {
    const detail = String(failedTest.stderr || failedTest.stdout || '').trim().slice(0, 2000);
    return `复用已有完成编码的隔离工作区，定点修复以下未通过测试并确认全部变绿：\n${detail || '请运行仓库测试命令并修复所有失败用例。'}`;
  }
  return formatReviewReworkSummary(state?.review);
}

function resolveCodingReworkFeedback(ctx, existingWorktree) {
  const explicit = ctx.reworkFeedbackByNode?.coding || ctx.humanFeedback || null;
  if (explicit) return explicit;
  if (!existingWorktree || !existsSync(existingWorktree.worktreePath)) return null;
  return deriveCodingRetryFeedback(ctx.state);
}

function isTeamCodingEligible(state, allTasks) {
  const delegated = Boolean(state.directorCards?.length || state.followUpWaves?.length);
  return state.taskPlan?.source === 'model'
    && (allTasks.length > 1 || ((delegated || state.taskDifficulty?.difficulty !== 'simple') && allTasks[0]?.writePaths?.length > 1))
    && allTasks.every(t => t.writePaths?.length);
}

function waveFeedback(ctx,wave){
  if(!existingWorktreeRef(ctx.state.brownfield) || !existsSync(ctx.state.brownfield.worktreePath)) throw Error('增量工作树丢失');
  return [...new Set([wave.reason,ctx.reworkFeedbackByNode?.coding].filter(Boolean))].join('\n');
}

export function nextUnfinishedMilestone(state) {
  const planTasks = state?.taskPlan?.tasks || [];
  if (!state?.autoMilestone?.enabled || !planTasks.length) return null;
  const groups = partitionTasksIntoMilestones(planTasks, state.autoMilestone);
  if (groups.length < 2) return null;
  const allowDeferred = state.autoMilestone?.blockOnMilestoneFailure === false;
  const done = new Set(
    (state.milestones || [])
      .filter(m => m?.milestoneGateStatus === 'passed' || (allowDeferred && m?.milestoneGateStatus === 'deferred'))
      .map(m => m.milestoneId),
  );
  return groups.find(g => !done.has(g.id))?.id || null;
}

async function runWaveWithMilestoneGuard(ctx, common, allTasks, codingFeedback, existingWorktree, pendingMilestone) {
  const waveRes = await runTeam(ctx, common, allTasks, codingFeedback, existingWorktree);
  if (!pendingMilestone) return waveRes;
  if (!waveRes.ok) {
    return {
      ...waveRes,
      blockedMilestone: pendingMilestone,
      milestoneBlockingIssues: [waveRes.summary || `${pendingMilestone} 专项修复波未通过验证`],
    };
  }
  completeFollowUpWave(ctx.state, waveRes);
  ctx.state.blockedMilestone = pendingMilestone;
  const milestoneTasks = ctx.state.taskPlan?.tasks || allTasks;
  return runAutoMilestoneTeam({
    ctx,
    common,
    allTasks: milestoneTasks,
    repairFeedback: null,
    initialWorktree: existingWorktree,
    initialHead: waveRes.headCommitSha,
    verifiedMilestoneResult: waveRes,
    teamOptions,
    appendCodingMemoryContext,
  });
}

function milestoneInitialHead(state, artPrep) {
  return state?.brownfield?.headCommitSha || artPrep.startPoint;
}

export function hasCompletedAllMilestones(state) {
  return Boolean(
    state?.autoMilestone?.enabled
    && Array.isArray(state?.milestones)
    && state.milestones.length > 0
    && nextUnfinishedMilestone(state) === null,
  );
}

export function resolvePendingMilestone(state) {
  if (!state?.blockedMilestone && !state?.brownfield?.headCommitSha) return null;
  const pending = state.blockedMilestone || nextUnfinishedMilestone(state);
  if (pending) state.blockedMilestone = pending;
  return pending;
}

export function shouldRunMilestoneTeam({ state, allTasks, incrementalRework, skipCompletedMilestones }) {
  return !incrementalRework
    && !skipCompletedMilestones
    && Boolean(state.autoMilestone?.enabled)
    && partitionTasksIntoMilestones(allTasks, state.autoMilestone).length >= 2;
}

function canSkipCompletedMilestones(pendingMilestone, state, existingWorktree) {
  return Boolean(
    !pendingMilestone && hasCompletedAllMilestones(state)
    && existingWorktree && existsSync(existingWorktree.worktreePath) && state.brownfield?.headCommitSha,
  );
}

async function runBrownfieldCodingStrategy(ctx, allTasks) {
  const { state, tracer } = ctx;
  const existingWorktree = existingWorktreeRef(state.brownfield);
  const wave=activeFollowUpWave(state);
  const codingFeedback = wave ? waveFeedback(ctx,wave) : resolveCodingReworkFeedback(ctx,existingWorktree);
  const common = buildCodingCommonOptions(ctx, codingFeedback);
  const pendingMilestone = resolvePendingMilestone(state);
  const incrementalRework = !pendingMilestone && shouldUseIncrementalRework(codingFeedback, existingWorktree, tracer);
  const skipCompletedMilestones = canSkipCompletedMilestones(pendingMilestone, state, existingWorktree);
  const artPrep = incrementalRework || skipCompletedMilestones
    ? { worktree: existingWorktree, startPoint: null, assetPromptBlock: '' }
    : await prepareArtAssetsWorktree(ctx, common, existingWorktree);
  if (artPrep.assetPromptBlock) common.requirements = appendFeedbackBlock(common.requirements, '已就绪美术资产', artPrep.assetPromptBlock);
  const worktreeForRun = artPrep.worktree || existingWorktree;
  if(wave) return runWaveWithMilestoneGuard(ctx,common,allTasks,codingFeedback,existingWorktree,pendingMilestone);
  if (isTeamCodingEligible(state, allTasks)) {
    if (shouldRunMilestoneTeam({ state, allTasks, incrementalRework, skipCompletedMilestones })) {
      return runAutoMilestoneTeam({ ctx, common, allTasks, repairFeedback:codingFeedback, initialWorktree: worktreeForRun, initialHead: milestoneInitialHead(state, artPrep), teamOptions, appendCodingMemoryContext });
    }
    return runTeam(ctx, common, allTasks, incrementalRework ? codingFeedback : null, worktreeForRun, artPrep.startPoint);
  }
  return serialStrategy(ctx,{incrementalRework,allTasks,codingFeedback,common,worktreeForRun});
}

function recordCodingCheckpoint(ctx, bf) {
  if (!bf.checkpoint) return;
  const { store, runId, projectId, emitSse } = ctx;
  const label = bf.parallelSummary
    ? `主管集成提交（${bf.parallelSummary.workerCount} 路 / ${bf.diff.changedFiles.length} 文件）`
    : `Worktree 编码提交 (${bf.diff.changedFiles.length} 文件)`;
  const cp = store.recordCheckpoint?.(runId, {
    nodeId: 'coding',
    label,
    gitCommitSha: bf.checkpoint.commitSha,
    gitTag: bf.checkpoint.gitTag,
  });
  emitSse({
    projectId,
    runId,
    nodeId: 'coding',
    eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED,
    data: { checkpointId: cp?.id, gitTag: bf.checkpoint.gitTag, gitCommitSha: bf.checkpoint.commitSha },
  });
}

function formatCodingSummary(bf) {
  const testStatus = bf.ok ? '通过' : '失败';
  if (bf.parallelSummary) {
    return `动态集成（${bf.parallelSummary.workerCount} 项任务 → ${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，集成测试${testStatus}。`;
  }
  return `隔离 Worktree（${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，测试${testStatus}。`;
}

const HARD_SUPERVISION_VIOLATIONS = new Set(['frozen_test_tampering', 'out_of_scope_write', 'placeholder_only']);

function flattenPaths(items, fields) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    for (const field of fields) {
      const list = item?.[field];
      if (Array.isArray(list)) out.push(...list);
    }
  }
  return out;
}

export function gatherEnforcedPaths(state, bf) {
  const planTasks = state.taskPlan ? state.taskPlan.tasks : null;
  const teamTasks = state.teamAssignment ? state.teamAssignment.tasks : null;
  const workers = bf.parallelSummary ? bf.parallelSummary.workers : null;
  const recoveryAssignments = Array.isArray(state.recoveryLog)
    ? state.recoveryLog.flatMap(entry => (Array.isArray(entry?.assignments) ? entry.assignments : []))
    : null;
  const artFiles = state.artAssets ? state.artAssets.generatedFiles : [];
  return [...new Set([
    ...flattenPaths(planTasks, ['writePaths']),
    ...followUpWritePaths(state),
    ...flattenPaths(teamTasks, ['writePaths', 'repairPaths']),
    ...flattenPaths(workers, ['writePaths']),
    ...flattenPaths(recoveryAssignments, ['writePaths', 'repairPaths']),
    ...(artFiles || []),
  ])];
}

function collectEnforcedWritePaths(state, bf) {
  if (!bf) return [];
  if (Array.isArray(bf.enforcedWritePaths) && bf.enforcedWritePaths.length) return [...new Set([...bf.enforcedWritePaths,...gatherEnforcedPaths(state,bf)])];
  if (!bf.parallelSummary && !(state.taskPlan && state.taskPlan.source === 'model' && bf.nativeAgent)) return [];
  return gatherEnforcedPaths(state, bf);
}

export function supervisedPaths(state,bf,files) {
  const rules = collectEnforcedWritePaths(state,bf);
  const scope = workerWriteScope({...state.repositoryProfile,...bf.inspection},null,
    rules.length ? rules : fallbackWriteRules(state));
  if (scope) assertArtIntegrity(state.artAssets,bf.worktreePath);
  if (!scope) return rules;
  const staged=new Set(state.artAssets?.generatedFiles || []);
  const outside = files.filter(file => !scope.isAllowed(file) && !staged.has(file));
  if (outside.length) throw Object.assign(Error('Unity 写入越界 '+outside.join(', ')),{code:'worker_supervision_blocked'});
  return [...new Set([...rules,...files])];
}

function recordCodingSupervision(ctx, bf) {
  const { state, run } = ctx;
  const diff = bf.diff || {};
  const testResult = bf.testResult || null;
  const allowedWritePaths = supervisedPaths(state,bf,diff.changedFiles || []);
  const frozenTestPaths = Array.isArray(state.frozenTestPaths)
    ? state.frozenTestPaths
    : (Array.isArray(run.frozenTestPaths) ? run.frozenTestPaths : []);
  const touchedPaths = diff.changedFiles || [];
  const supervision = inspectWorkerOutput({
    task: { writePaths: allowedWritePaths },
    touchedPaths,
    diffText: diff.patch || '',
    frozenTestPaths,
    verificationRun: { executed: Boolean(testResult), ok: Boolean(testResult && testResult.ok) },
  });
  const beforeHashes = Object.fromEntries(touchedPaths.map(p => [p, 'before']));
  const afterHashes = Object.fromEntries(touchedPaths.map(p => [p, 'after']));
  const boundaryAudit = verifyExecutorPostRunBoundary({
    beforeHashes,
    afterHashes,
    allowedWritePaths,
    frozenTestPaths,
    readOnly: false,
  });
  state.supervision = supervision;
  run.workerSupervision = supervision;
  state.boundaryAudit = boundaryAudit;
  run.boundaryAudit = boundaryAudit;
  const hardViolations = supervision.violations.filter(v => HARD_SUPERVISION_VIOLATIONS.has(v.code));
  if (hardViolations.length > 0) {
    const summary = hardViolations.map(v => `${v.code}: ${v.detail}`).join('；');
    ctx.tracer?.log('coding', 'error', 'worker_supervision_blocked', `监督器拦截编码产物：${summary}`);
    throw Object.assign(
      new Error(`监督器拦截编码提交（${supervision.recommendedAction}）：${summary}`),
      { code: 'worker_supervision_blocked' },
    );
  }
}

function activeAssignments(state) {
  return activeFollowUpWave(state)?.tasks || state.directorCards || state.taskPlan?.tasks || [];
}

function assertCompleteCandidate(ctx) {
  const bf=ctx.state.brownfield;
  const issue=candidateIntegrationIssue(bf);
  if (!issue) return;
  bf.ok=false;
  if (!issue.milestoneId) throw Object.assign(Error(issue.message),issue);
  bf.blockedMilestone=issue.milestoneId;
  enforceMilestoneCompletion(ctx,bf);
}

export function enforceMilestoneCompletion({state,run},bf) {
  if (!bf?.blockedMilestone) {
    const unfinished = nextUnfinishedMilestone(state);
    if (unfinished) {
      bf.blockedMilestone = unfinished;
      bf.milestoneBlockingIssues = bf.milestoneBlockingIssues?.length
        ? bf.milestoneBlockingIssues
        : [`仍有未完成的自动里程碑 ${unfinished}，禁止跳过后续里程碑提前放行。`];
    } else {
      delete state.blockedMilestone;
      delete run.blockedMilestone;
      return;
    }
  }
  state.blockedMilestone = run.blockedMilestone = bf.blockedMilestone;
  state.brownfield = bf;
  const detail = bf.milestoneBlockingIssues?.length ? ' 阻塞原因：' + bf.milestoneBlockingIssues.join('；') : '';
  throw Object.assign(Error(bf.blockedMilestone+' 验收阻塞，保留候选提交 '+bf.headCommitSha+'，请从编码阶段恢复。'+detail),
    {code:'milestone_blocked', recoverable:true});
}

async function execCodingNode(ctx) {
  const { state, run, tracer, receipts } = ctx;
  const allTasks = activeAssignments(state);
  await ensureBrownfieldOnboardingAndTopology(ctx, allTasks);
  await prepareAssetCatalog(ctx, state.brownfield?.worktreePath);
  const previous=state.brownfield;
  const bf = await runBrownfieldCodingStrategy(ctx, allTasks);
  invalidateCandidate(state,previous,bf);
  await prepareAssetCatalog(ctx, bf.worktreePath);
  if (bf.testResult && run.lastRollback?.id) {
    bf.testResult = attachBrownfieldTestMetadata(bf.testResult, {
      worktreePath: bf.worktreePath,
      baseCommitSha: bf.baseCommitSha,
      rollbackId: run.lastRollback.id,
      runSource: 'coding',
    });
  }
  delete state.experienceEvidence;
  state.mcpVerification = run.mcpVerification = null;
  state.brownfield = bf;
  bf.runtimeProofPolicy = state.runtimeProofPolicy;
  delete state.brownfieldLayerProgress;
  for (const receipt of bf.receipts || []) if (!receipts.includes(receipt)) receipts.push(receipt);
  run.worktreePath = bf.worktreePath;
  run.gitBranch = bf.branchName;
  run.baseCommitSha = bf.baseCommitSha;
  run.brownfieldDiff = bf.diff;
  run.brownfieldTechStack = bf.inspection?.techStack || null;
  run.parallelIntegration = bf.parallelSummary || null;
  recordCodingSupervision(ctx, bf);
  recordCodingCheckpoint(ctx, bf);
  enforceMilestoneCompletion(ctx,bf);
  assertCompleteCandidate(ctx);
  completeFollowUpWave(state,bf);
  assertMaterialChange(bf.diff);
  syncIndependentTestRequirement(run, state, isNodeEnabledInGraph(ctx.graph, 'api_test'));
  await precheckCoding(ctx,bf);
  tracer.finishNode('coding', { summary: formatCodingSummary(bf),
    proof: { candidateCommit: bf.headCommitSha, files: bf.diff.changedFiles.length, milestoneGateStatus:bf.milestoneGateStatus, checked: true } });
}

function extractFailureExcerpt(stderr, stdout, exitCode, limit = 1600) {
  const raw = String(stderr || stdout || `exit ${exitCode}`).trim();
  if (raw.length <= limit) return raw;
  const errLines = raw.split(/\r?\n/u)
    .filter(line => /\b(?:error|fatal|failed|exception|assert|traceback|LNK\d+|C\d{4})\b/iu.test(line))
    .slice(-14)
    .join('\n');
  const tail = raw.slice(-Math.floor(limit / 2));
  const combined = errLines && !tail.includes(errLines.slice(-120)) ? `${errLines}\n---\n${tail}` : tail;
  return combined.slice(-limit);
}

function buildRepoTestSummary(testResult, testOk) {
  const tr = testResult || {};
  const command = tr.command || 'unknown';
  const exitCode = tr.exitCode ?? (testOk ? 0 : 1);
  const stderr = tr.stderr || (testResult ? '' : '尚未执行当前版本的目标仓库测试');
  const stdout = tr.stdout || '';
  const failureMsg = extractFailureExcerpt(stderr, stdout, exitCode, 1600);
  return {
    ok: testOk,
    command,
    exitCode,
    durationMs: tr.durationMs || 0,
    failures: testOk ? [] : [{ name: `repo-test (${command})`, message: failureMsg }],
    log: `${stdout}\n${stderr}`.trim(),
  };
}

function currentMcpEvidence(state) {
  const evidence = state?.mcpVerification;
  if (!evidence || (evidence.candidateCommit && evidence.candidateCommit !== state.brownfield?.headCommitSha)) return {};
  const { ok, executed, passedCount, failedCount, candidateCommit, editorVersion, results = [] } = evidence;
  return { mcpVerification: {
    ok, executed, passedCount, failedCount, candidateCommit, editorVersion,
    results: results.map(({ id, tool, ok, summary }) => ({ id, tool, ok, summary })),
  } };
}


function currentSupplement(bf) {
  const result=bf?.supplementTest;
  return result && result.head===bf.headCommitSha && result.base===bf.baseCommitSha ? {supplementTest:result} : {};
}

export function buildBrownfieldReviewExecution(testResult,state) {
  const sup=currentSupplement(state.brownfield).supplementTest;
  const testOk = Boolean(testResult?.ok);
  return {
    allPassed: testOk,
    mode: 'brownfield_repo_test',
    ...currentMcpEvidence(state),
    ...currentSupplement(state.brownfield),
    repoTest: buildRepoTestSummary(testResult, testOk),
    http: sup?.ok && sup.stack==='node' ? {ok:true,skipped:false,passed:1,failed:0,failures:[],log:String(sup.candidateOutput || '').slice(-1500)} :
      { ok: false, skipped: true, passed: 0, failed: 0, failures: [], log: '存量仓库以仓库自有测试命令为准，未运行独立 HTTP 契约测试。' },
    browserSuite: currentBrowserEvidence(state) ??
      { ok: false, skipped: true, passed: 0, failed: 0, failures: [], log: '' },
    consoleErrors: [],
  };
}

function currentBrowserEvidence(state) {
  if (browserProofMatches(state)) return state.browserProof;
  const probe=state.browserE2e;
  return probe?.commit && probe.commit===state.brownfield?.headCommitSha ? probe : null;
}

function finishBrownfieldReviewTrace(tracer, reviewOut) {
  const { complete, verdict, routing, openBlockingIssues, seats, metrics, bugTracker } = reviewOut;
  const passed = complete && verdict === 'pass' && routing === 'accepted' && openBlockingIssues === 0;
  const summary = `变更审查 ${verdict}，阻塞 ${openBlockingIssues} 项，${passed ? '允许提交候选分支' : '停止交付，请检查审查报告'}。` + (reviewOut.polishSummary || '');
  tracer.finishNode('review', {
    status: passed ? 'passed' : 'failed',
    summary,
    proof: { candidateCommit: reviewOut.candidateCommit },
    reviewSeats: { mode: reviewOut.reviewMode, complete, seats, metrics, bugTracker, routing, verdict, openBlockingIssues, reportArtifact: 'review-report-r1.md' },
  });
  if (!passed) throw new Error(summary);
}

function buildReviewHttpSummary(testResult, bf, behaviorPlan) {
  const parts = [testResult?.command || 'unknown'];
  if (currentSupplement(bf).supplementTest) parts.push(JSON.stringify(currentSupplement(bf)));
  if (bf.independentTest) {
    parts.push(JSON.stringify({ cases: behaviorPlan?.cases, independent: bf.independentTest }));
  }
  return parts.filter(Boolean).join('\n');
}

const MAX_REVIEW_FILES = 80;
const MAX_REVIEW_FILE_BYTES = 256 * 1024;

async function readReviewCandidateFile(worktreePath, relPath) {
  const normalized = String(relPath || '').replace(/\\/gu, '/').trim();
  if (!normalized) return null;
  try {
    const abs = resolveInsideWorktree(worktreePath, normalized);
    const info = await stat(abs);
    if (!info.isFile() || info.size > MAX_REVIEW_FILE_BYTES) return null;
    const raw = await readFile(abs);
    if (raw.includes(0)) return null;
    return { path: normalized, content: raw.toString('utf8') };
  } catch {
    return null;
  }
}

async function loadBrownfieldReviewFiles(worktreePath, diff) {
  const files = [];
  if (worktreePath && existsSync(worktreePath)) {
    const changed = Array.isArray(diff?.changedFiles) ? diff.changedFiles.slice(0, MAX_REVIEW_FILES) : [];
    for (const relPath of changed) {
      const entry = await readReviewCandidateFile(worktreePath, relPath);
      if (entry) files.push(entry);
    }
  }
  files.push({ path: 'brownfield-diff.patch', content: compactReviewPatch(diff?.patch || '# No diff\n',files) });
  return files;
}

function isReviewTest(file) {
  return /(?:^|[./_-])(?:test|spec)\.[cm]?[jt]sx?$/iu.test(file) ||
    /^Assets\/Tests\/.+\.cs$/iu.test(file) ||
    /(?:^|\/)test_[^/]+\.py$/iu.test(file) || /_test\.go$/u.test(file);
}

export function brownfieldReviewAudit(files, changedFiles = []) {
  const changed = new Set(changedFiles.map(file => file.replaceAll('\\', '/').trim()));
  return runStaticAudit(files.filter(file => changed.has(file.path) || isReviewTest(file.path)));
}

// Match review citations against the same pinned test sources the reader sees.
// Never resolve a model-supplied path or copy uncommitted working-tree files.
function isReviewManifest(file) {
  return /(?:^|\/)(?:package\.json|pyproject\.toml|go\.mod|Cargo\.toml|[^/]+\.csproj)$/iu.test(file) && includeSource(file);
}

export async function reviewTestSources(bf, files, signal, memory, requirements) {
  if (!bf.headCommitSha || !bf.worktreePath) return [];
  const known = new Set(files.map(f => f.path));
  const tests = new Set((bf.inspection?.existingPaths || [])
    .filter(file => !known.has(file) && isReviewTest(file)
      && !['http.test.mjs','browser.test.mjs'].includes(file) && includeSource(file)).slice(0, 8));
  const shared = referencedEvidencePaths({ requirements, existingPaths: bf.inspection?.existingPaths, memory })
    .filter(file => !known.has(file) && !tests.has(file));
  const manifests=(bf.inspection?.existingPaths || []).filter(file =>
    !known.has(file) && !tests.has(file) && !shared.includes(file) && isReviewManifest(file)).slice(0,4);
  const selected = new Set([...manifests, ...tests, ...shared].slice(0, 20));
  if (!selected.size) return [];
  const snapshot = await readGitSnapshot({repoPath:bf.worktreePath, commit:bf.headCommitSha, signal,
    include:file => selected.has(file), maxBytes:64 * 1024 * 1024, maxFiles:20});
  const result = [];
  let remaining = 64 * 1024;
  for (const [file, bytes] of snapshot) {
    if (bytes.length > remaining || bytes.includes(0)) continue;
    result.push({path:file,content:bytes.toString('utf8')});
    remaining -= bytes.length;
  }
  return result;
}

function bindRuntimePolicy(state, run, bf) {
  const manifest = state.onboarding?.manifest || run.projectManifest;
  state.runtimeProofPolicy ??= bf.runtimeProofPolicy || resolveRuntimeProofPolicy({ manifest, spec: state.spec });
  bf.runtimeProofPolicy = state.runtimeProofPolicy;
}

function hasCurrentWindowsDelivery(ctx, bf) {
  return isCurrentWindowsPlayer(ctx.state, bf?.headCommitSha, { requireReceipt: true });
}

async function ensureReviewBinding(ctx, bf, testResult) {
  bindRuntimePolicy(ctx.state, ctx.run, bf);
  if ((ctx.state.supplementPlan || ctx.state.supplementRequest) && !supplementTestMatches(ctx.state))
    throw Error('当前提交缺少匹配的独立补充测试结果，请重新验证。');
  if (ctx.state.runtimeProofPolicy.required || (ctx.reworkFeedbackByNode?.review && testResult)) {
    const liveSnapshot = await inspectCtxWorktree(ctx, false);
    const deferredWindows = shouldDeferWindowsDelivery(ctx) && !hasCurrentWindowsDelivery(ctx, bf);
    const binding = validateBrownfieldTestEvidence(testResult, {
      run: ctx.run, bf, liveSnapshot, candidateStage: deferredWindows,
    });
    bf.runtimeProof = binding.runtimeProof;
    if (!binding.ok) throw Object.assign(new Error(binding.blockers.join('；')), { code: 'review_candidate_changed' });
  }
}

function reviewRisks(ctx, files) {
  return [continuous(ctx) ? unityReviewRisks(files) : '',ctx.state.directorInstructions?.review].filter(Boolean).join('\n');
}

function browserReviewEvidence(state) {
  return browserProofMatches(state) ? JSON.stringify({plan:state.browserPlan,results:state.browserProof}) : '';
}

function changedLines(diff) {
  if ([diff.insertions,diff.deletions].every(n=>Number.isInteger(n) && n>=0)) return diff.insertions+diff.deletions;
  if (typeof diff.patch!=='string' || !diff.patch.trim()) return Infinity;
  return diff.patch.split('\n').filter(line=>/^[+-]/u.test(line) && !/^(?:\+\+\+|---)/u.test(line)).length;
}

function riskyReviewPath(file) {
  if (typeof file!=='string' || !file.trim()) return true;
  const p=file.replaceAll('\\','/');
  return /\.(?:html?|css|tsx|jsx|vue|svelte|cs|sql)$/iu.test(p) ||
    /(?:^|\/)(?:package(?:-lock)?\.json|migrations\/|\.github\/|public\/|frontend\/|auth|security|crypto|permission|session|token|middleware|server\.)/iu.test(p);
}

export function shouldUseParallelReviewSeats({run,graph,diff,state}) {
  if (graph?.workflowPreset==='single_dev_mvp') return false;
  if (run?.dispatchPolicy!=='supervisor-v1') return true;
  const files=diff?.changedFiles;
  if (!Array.isArray(files) || files.length<1 || files.length>2 || files.some(riskyReviewPath)) return true;
  return changedLines(diff)>120 || reviewNeedsTeam(state);
}

function reviewNeedsTeam(state) {
  const tasks=state?.team?.tasks || state?.taskPlan?.tasks || [];
  return tasks.length>1 || Boolean(state?.unityBootstrap || state?.mcpVerification || state?.review?.blockingCodeDefects?.length);
}

function reviewRevision(repoPath, commit) {
  return repoPath && commit ? { repoPath, commit } : null;
}

export async function prepareVisualQaReviewEvidence(ctx, bf) {
  const visualEvidence = await collectVisualQaEvidence(bf.worktreePath,{baseline:ctx.state.visualBaseline?.files}).catch(() => null);
  if (!visualEvidence?.screenshots?.length) {
    delete ctx.state.visualQa;
    return { visualEvidence: null, block: '' };
  }
  const prior=ctx.state.visualBaseline;
  const fresh=prior?.head===bf.headCommitSha && matchesCaptured(bf.verificationBundle,visualEvidence.screenshots);
  visualEvidence.manifest.candidateCommit=fresh?bf.headCommitSha:null;
  ctx.state.visualQa = visualEvidence.manifest;
  ctx.tracer?.registerArtifact({
    nodeId: 'review',
    stageId: 'visual_qa',
    name: 'visual-qa-manifest.json',
    title: '实机渲染截图视觉验收清单',
    kind: 'json',
    content: JSON.stringify(visualEvidence.manifest, null, 2),
  });
  return { visualEvidence, block: formatVisualQaReviewBlock(visualEvidence, ctx.state.repositoryProfile, ctx.state.spec?.presentationSpec) };
}

function enforceDeterministicVisualQaGate(reviewOut, visualEvidence) {
  if (!visualEvidence?.blockingIssues?.length) return;
  reviewOut.blockingCodeDefects = Array.isArray(reviewOut.blockingCodeDefects) ? reviewOut.blockingCodeDefects : [];
  for (const detail of visualEvidence.blockingIssues) {
    reviewOut.blockingCodeDefects.push({
      severity: 'blocking',
      category: 'visual_qa',
      title: '实机渲染截图预检失败',
      detail,
    });
  }
  reviewOut.verdict = 'fail';
  reviewOut.routing='rework_code';
  reviewOut.openBlockingIssues=(reviewOut.openBlockingIssues||0)+visualEvidence.blockingIssues.length;
}

function evaluateCandidatePolish(state, polishConfig, evidence, candidateCommit, reviewVerdict) {
  const previous = state.visualPolishState;
  const repeated = candidateCommit && previous?.lastCandidateCommit === candidateCommit;
  const completedPasses = Math.max(0, (previous?.completedPasses || 0) - (repeated ? 1 : 0));
  const gate = evaluateVisualPolishGate(evidence, { polishConfig, completedPasses, reviewVerdict });
  if (reviewVerdict === 'pass' && !gate.blockingDefects.length && candidateCommit) {
    state.visualPolishState = {
      completedPasses: Math.min(completedPasses + 1, polishConfig.maxPasses || 3, 5),
      lastCandidateCommit: candidateCommit,
    };
  }
  return gate;
}

export function applyVisualPolishReview(ctx, reviewOut, evidence, candidateCommit) {
  const { state } = ctx;
  const polishConfig = state.onboarding?.manifest?.visualPolish;
  if (!polishConfig?.enabled || !evidence?.screenshots?.length) return;
  const gate = evaluateCandidatePolish(state, polishConfig, evidence, candidateCommit, reviewOut.verdict);
  const details = gate.blockingDefects;
  addPolishAdvice(ctx,state,gate,details);
  if (!details.length) return;
  reviewOut.verdict = 'fail';
  reviewOut.routing = 'rework_code';
  reviewOut.openBlockingIssues = (reviewOut.openBlockingIssues || 0) + details.length;
  reviewOut.blockingCodeDefects ??= [];
  for (const detail of details) {
    reviewOut.blockingCodeDefects.push({ severity: 'blocking', category: 'visual_polish', title: '视觉打磨', detail });
  }
  reviewOut.polishSummary = details.join('；');
  reviewOut.reportMarkdown = '## 视觉打磨未通过，返回编码\n' + details.join('\n\n') + '\n\n' + (reviewOut.reportMarkdown || '');
}

function reviewExperienceContext(state) {
  return {
    repositoryProfile: state.repositoryProfile,
    experienceContract: state.spec?.experienceContract,
    experienceEvidence: currentExperience(state),
    presentationSpec: state.spec?.presentationSpec,
    evidenceManifest: state.evidenceManifest,
    experienceEvaluation: state.experienceEvaluation,
    impactAnalysis: state.impactAnalysis,
  };
}

async function resolveReviewDeliveryEvidence(ctx, candidateCommit) {
  const bf = ctx.state.brownfield || { headCommitSha: candidateCommit };
  if (shouldDeferWindowsDelivery(ctx) && !hasCurrentWindowsDelivery(ctx, bf)) {
    return 'Windows x64 独立构建与冷启动验收将在 review 全部通过后于 release 阶段同版本执行，当前无需因尚未打包 .exe 阻断审查。';
  }
  return verifyDelivery(ctx);
}

async function execReviewNode(ctx) {
  const { resolveLlm, requirements, state, tracer, ac, receipts } = ctx;
  const bf = state.brownfield || {};
  const diff = bf.diff || { changedFiles: [], statSummary: '', patch: '' };
  const testResult = bf.testResult || null;
  const reviewAttempt = Math.max(1, Number(tracer.snapshot().review?.attempt || 1));
  const candidateCommit = bf.headCommitSha || '';
  await ensureReviewBinding(ctx, bf, testResult);
  const candidateFiles = await loadBrownfieldReviewFiles(bf.worktreePath, diff);
  const sources = await reviewTestSources(bf, candidateFiles, ac.signal, state.supervisorMemory, requirements);
  candidateFiles.push(...sources);
  state.reviewEvidencePaths = candidateFiles.map(file=>file.path);
  const risks = reviewRisks(ctx,candidateFiles);
  const { visualEvidence, block: visualQaBlock } = await prepareVisualQaReviewEvidence(ctx, bf);
  const reviewContext = appendFeedbackBlock(withAssetCatalog(ctx, requirements), '主管复核线索，按实际需求查证，不直接判作缺陷', risks);
  const deliveryEvidence = await resolveReviewDeliveryEvidence(ctx, candidateCommit);
  const reviewOut = await reviewCandidateAndTests({
    ...reviewExperienceContext(state),
    reviewRevision: reviewRevision(bf.worktreePath, candidateCommit),
    llm: resolveLlm('review', candidateFiles.map(file => file.path)),
    requirements: appendFeedbackBlock(reviewContext, '同版复审需核查的证据',
      [ctx.reworkFeedbackByNode?.review, deliveryEvidence, formatRuntimeProofBlock(bf.runtimeProof), visualQaBlock].filter(Boolean).join('\n\n')),
    sourceHash: testResult?.treeSha || '',
    baseCommit: bf.baseCommitSha,
    reviewIdentity: { runId: ctx.runId, reviewId: [ctx.runId, candidateCommit, reviewAttempt].join('/') },
    reviewDataDir: ctx.worktreesRoot ? path.join(ctx.worktreesRoot, '_reviews', ctx.projectId) : null,
    candidateFiles,
    staticAudit: brownfieldReviewAudit(candidateFiles, diff.changedFiles),
    httpTestCode: buildReviewHttpSummary(testResult, bf, state.behaviorPlan),
    browserTestCode: browserReviewEvidence(state),
    executionResult: buildBrownfieldReviewExecution(testResult,state),
    attempt: reviewAttempt,
    round: reviewAttempt,
    candidateCommit,
    parallelSeats: shouldUseParallelReviewSeats({run:ctx.run,graph:ctx.graph,diff,state}),
    tracer,
    signal: ac.signal,
  });
  enforceDeterministicVisualQaGate(reviewOut, visualEvidence);
  applyVisualPolishReview(ctx, reviewOut, visualEvidence, candidateCommit);
  reviewOut.collectedAt=new Date().toISOString();
  reviewOut.reviewAttempt=reviewAttempt;
  reviewOut.candidateCommit = candidateCommit;
  reviewOut.testCommitSha = testResult?.commitSha || '';
  state.review = reviewOut;
  if (reviewOut.receipts) receipts.push(...reviewOut.receipts);
  tracer.registerArtifact({ nodeId: 'review', name: 'review-report-r1.md', title: '变更审查报告', stageId: 'export', kind: 'markdown', content: reviewOut.reportMarkdown });
  finishBrownfieldReviewTrace(tracer, reviewOut);
}

async function resolveWebWorktreeManifest(run, state) {
  const worktreePath = run.worktreePath || (state.brownfield && state.brownfield.worktreePath) || null;
  if (!worktreePath) return { worktreePath: null, manifest: null };
  const onboarded = await onboardProject(worktreePath, { dryRun: false }).catch(() => null);
  const manifest = onboarded ? onboarded.manifest : null;
  const canRunE2e = Boolean(
    manifest && ((manifest.commands && (manifest.commands.e2e || manifest.commands.start)) || manifest.staticDir),
  );
  return { worktreePath, manifest: canRunE2e ? manifest : null };
}

async function withEphemeralProbeWorkspace(worktreePath, fn) {
  const probeDir = await mkdtemp(path.join(os.tmpdir(), 'tf-bf-e2e-'));
  const gitRoot = path.resolve(worktreePath, '.git');
  const nmRoot = path.resolve(worktreePath, 'node_modules');
  try {
    const manifest = await readProjectManifest(worktreePath);
    const links = await syncExternalAssetJunctions(worktreePath, probeDir, manifest?.externalAssets);
    await cp(worktreePath, probeDir, {
      recursive: true,
      filter: src => {
        const resolved = path.resolve(src);
        return resolved !== gitRoot && resolved !== nmRoot && !links.skipResolvedPaths.has(resolved);
      },
    });
    if (existsSync(nmRoot)) {
      await symlink(nmRoot, path.join(probeDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    await links.remount();
    const prior=await visualFingerprints(probeDir);
    const result=await fn(probeDir);
    const unchanged=new Set((await visualFingerprints(probeDir)).filter(key=>prior.includes(key)).map(key=>key.slice(0,key.lastIndexOf('@'))));
    await publishVisualQa(probeDir,worktreePath,unchanged);
    return result;
  } finally {
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}

const BROWSER_E2E_CMD_RE = /\b(?:playwright|cypress|puppeteer|wdio|webdriver|testcafe)\b/iu;

function isDeclaredBrowserE2eCommand(manifest) {
  if (manifest?.commands?.e2eType === 'browser') return true;
  if (manifest?.commands?.e2eType === 'command') return false;
  return BROWSER_E2E_CMD_RE.test(String(manifest?.commands?.e2e || ''));
}

async function runDeclaredRepoE2eCommand(adapter, manifest, signal) {
  const res = await adapter.runE2e({ signal });
  const isBrowser = isDeclaredBrowserE2eCommand(manifest);
  const ok = Boolean(res.ok);
  const failureText = String(res.stderr || res.stdout || `exit ${res.exitCode}`).slice(0, 800);
  return {
    ok,
    runner: 'repo-e2e-command',
    verificationKind: isBrowser ? 'repo_browser_e2e' : 'repo_e2e_command',
    command: manifest.commands.e2e,
    realBrowserExecuted: isBrowser,
    interactionVerified: isBrowser && ok,
    passed: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    failures: ok ? [] : [{ name: manifest.commands.e2e, message: failureText }],
  };
}

async function executeRepoOrUniversalE2e(ctx, worktreePath, manifest) {
  return withEphemeralProbeWorkspace(worktreePath, async probeDir => {
    const adapter = createProjectAdapter({
      workspace: probeDir,
      manifest,
      commandTrustStore: ctx.commandTrustStore || null,
      trustRepoPath: ctx.graph?.targetRepoPath || worktreePath,
      extraEnv: {
        DB_PATH: path.join(probeDir, '.e2e-runtime.sqlite'),
        DATA_DIR: path.join(probeDir, '.e2e-data'),
      },
    });
    if (manifest.commands?.e2e) return runDeclaredRepoE2eCommand(adapter, manifest, ctx.ac?.signal);
    if (Array.isArray(manifest.e2eScenarios) && manifest.e2eScenarios.length > 0) {
      return runUniversalInteractiveE2e({ adapter, scenarios: manifest.e2eScenarios, timeoutMs: 30_000 });
    }
    return runUniversalBrowserProbe({ adapter, timeoutMs: 25_000 });
  });
}

async function execBrownfieldE2eNode(ctx) {
  const { tracer, state, run } = ctx;
  if (nativeProject(state)) {
    return tracer.finishNode('e2e_test',{status:'skipped',proof:{nativeProject:true},summary:'Unity / Unreal 原生项目跳过浏览器 E2E。'});
  }
  const { worktreePath, manifest } = await resolveWebWorktreeManifest(run, state);
  if (!worktreePath || !manifest) {
    const summary = '存量仓库没有配置独立浏览器执行器。请在仓库测试命令中运行端到端测试，或关闭独立 E2E 节点。';
    tracer.finishNode('e2e_test', { status: 'failed', summary });
    throw new Error(summary);
  }
  const probe = await executeRepoOrUniversalE2e(ctx, worktreePath, manifest);
  const candidateCommit = state.brownfield?.headCommitSha || null;
  state.browserE2e = {...probe,commit:candidateCommit};
  const e2eCommand = probe.command || 'playwright-universal';
  tracer.registerArtifact({
    nodeId: 'e2e_test',
    name: 'brownfield-e2e-results.json',
    title: '存量仓库端到端验收结果',
    kind: 'json',
    content: `${JSON.stringify(probe, null, 2)}\n`,
  });
  const failMsg = probe.failures.map(f => f.message).join('；') || '存量仓库浏览器验收失败。';
  const passSummary = probe.runner === 'repo-e2e-command'
    ? `目标仓库端到端测试（${e2eCommand}）通过。`
    : (probe.runner === 'playwright-universal-e2e'
      ? `通用 Playwright 交互式端到端验收通过（${probe.passed} 场景 / ${probe.interactiveActionsCount} 次交互）。`
      : '通用 Playwright 浏览器健康探针通过（L2 无白屏、无脚本报错，未含业务交互）。');
  tracer.finishNode('e2e_test', {
    status: probe.ok ? 'passed' : 'failed',
    summary: probe.ok ? passSummary : `端到端验收失败：${failMsg}`,
    testCommitSha: candidateCommit,
    testCommand: e2eCommand,
    testSuite: { ...probe, scriptArtifact: 'brownfield-e2e-results.json', logArtifact: 'brownfield-e2e-results.json' },
    proof: { checked: probe.ok, candidateCommit },
  });
  if (!probe.ok) throw new Error(failMsg);
}

function buildBrownfieldRtm(state, testOk) {
  const changedFiles = state.brownfield?.diff?.changedFiles || [];
  return buildRtmMatrix({
    prd: state.meeting?.prd || null,
    spec: state.spec || null,
    tasks: state.taskPlan?.tasks || [],
    candidateFiles: changedFiles.map(p => ({ path: p, content: '' })),
    testPlan: state.designReview?.testPlan || null,
    attempts: [{ attempt: 1, execution: { ok: testOk } }],
    review: state.review || null,
  });
}

function buildBrownfieldPsp(state, run, tracer, receipts, testOk) {
  return buildPspPostmortemReport({
    nodeTraces: tracer.snapshot(),
    schedule: state.schedule || null,
    staticAudit: null,
    bugTracker: [],
    attempts: [{ attempt: 1, ok: testOk }],
    usage: summarizeReceipts(receipts),
    controlMetrics: run.controlMetrics,
    workflowVersionTag: run.workflowVersionTag || 'v1.0',
  });
}

function formatBrownfieldTestLog(testResult) {
  const tr = testResult || {};
  const env = tr.environment;
  const envLine = env ? `${env.platform}/${env.arch}/${env.nodeVersion}` : 'unknown';
  const metaLines = [
    `$ ${tr.command || '(none)'}`,
    `exitCode=${tr.exitCode ?? 'unknown'} (${tr.durationMs || 0}ms)`,
    `commit=${tr.commitSha || 'unknown'} tree=${tr.treeSha || 'unknown'} dirty=${Boolean(tr.worktreeDirty)}`,
    `env=${envLine} executedAt=${tr.executedAt || 'unknown'}`,
  ];
  if (tr.errorCode) metaLines.push(`errorCode=${tr.errorCode}`);
  return [...metaLines, '',tr.stdout,tr.stderr,tr.diagnostics].join('\n').trim();
}

function registerBrownfieldTestLog(tracer, testResult) {
  tracer.registerArtifact({
    nodeId: 'api_test',
    name: 'brownfield-test.log',
    title: '目标仓库自有测试执行日志',
    stageId: 'export',
    kind: 'log',
    content: formatBrownfieldTestLog(testResult),
  });
}

async function inspectCtxWorktree(ctx, includeDiff) {
  const bf = ctx.state.brownfield || {};
  const worktreePath = ctx.run.worktreePath || bf.worktreePath || null;
  if (!worktreePath) return null;
  const inspectFn = ctx.inspectWorktree || inspectWorktreeVerificationState;
  return inspectFn({
    worktreePath,
    baseCommitSha: ctx.run.baseCommitSha || bf.baseCommitSha || null,
    verifyCommandOverride: bf.verifyCommandOverride || null,
    includeDiff,
  });
}

function buildReleaseVerificationRecord(bf, warnings) {
  const tr = bf?.testResult || {};
  return {
    commitSha: bf?.headCommitSha || null,
    treeSha: tr.treeSha || null,
    command: tr.command || null,
    environment: tr.environment || null,
    verifiedAt: new Date().toISOString(),
    warnings,
  };
}

function findArtifactText(tracer, name) {
  return tracer.listArtifacts().find(a => a.name === name && !a.versionOf)?.content || '';
}

function buildBrownfieldIntegrationMarkdown(ctx, bf) {
  const tr = bf.testResult || {};
  const branch = ctx.run?.gitBranch || bf.branchName || '—';
  const changedCount = (bf.diff?.changedFiles || []).length;
  return [
    `# 存量仓库验证明细（${ctx.project?.name || '存量项目'}）`,
    '',
    `- **候选分支**：\`${branch}\``,
    `- **测试命令**：\`${tr.command || '—'}\`（exit ${tr.exitCode ?? '—'} · ${tr.ok ? 'PASS' : 'FAIL'}）`,
    `- **变更文件数**：${changedCount}`,
    '',
  ].join('\n');
}

function collectBrownfieldAppendixInputs(ctx, rtm, psp, contextTelemetry) {
  const { state, tracer } = ctx;
  const doc = (val, name) => val || findArtifactText(tracer, name);
  return {
    spec: state.spec || { title: ctx.project?.name || '存量仓库增量交付' },
    prdMarkdown: doc(state.meeting?.prdMarkdown, 'prd.md'),
    specMarkdown: findArtifactText(tracer, 'spec.md'),
    architectureMarkdown: findArtifactText(tracer, 'architecture.md'),
    tasksMarkdown: findArtifactText(tracer, 'tasks.md'),
    designReviewMarkdown: doc(state.designReview?.designReviewMarkdown, 'design-review-report.md'),
    riskRegisterMarkdown: doc(state.designReview?.riskRegisterMarkdown, 'risk-register.md'),
    rtmMarkdown: rtm?.markdown || '',
    integrationMarkdown: buildBrownfieldIntegrationMarkdown(ctx, state.brownfield || {}),
    reviewMarkdown: doc(state.review?.reportMarkdown, 'review-report-r1.md'),
    pspMarkdown: psp?.markdown || '',
    contextTelemetry,
  };
}

function registerBrownfieldAppendices(ctx, { rtm, psp, contextTelemetry }) {
  const { tracer } = ctx;
  const appendices = projectConsolidatedAppendices(collectBrownfieldAppendixInputs(ctx, rtm, psp, contextTelemetry));
  tracer.registerArtifact({
    nodeId: 'release', name: 'appendix-requirements-design.md', title: '附录 A · 需求基线、架构与前置设计评审',
    stageId: 'export', kind: 'markdown', tier: 'appendix', content: appendices.requirementsDesign,
  });
  tracer.registerArtifact({
    nodeId: 'release', name: 'appendix-verification-rtm.md', title: '附录 B · 需求追踪矩阵与四层验收明细',
    stageId: 'export', kind: 'markdown', tier: 'appendix', content: appendices.verificationRtm,
  });
  tracer.registerArtifact({
    nodeId: 'release', name: 'appendix-review-metrics.md', title: '附录 C · 独立代码审查与 PSP 过程度量',
    stageId: 'export', kind: 'markdown', tier: 'appendix', content: appendices.reviewMetrics,
  });
}

function syncBrownfieldReleaseFacts(ctx, rtm) {
  if (typeof ctx.store?.replaceRunFacts !== 'function') return;
  const { state } = ctx;
  const ledger = buildRunFactLedger({
    projectId: ctx.projectId,
    runId: ctx.runId,
    requirements: ctx.requirements,
    meeting: state.meeting ?? null,
    spec: state.spec ?? null,
    requirementCoverage: state.requirementCoverage ?? null,
    taskPlan: state.taskPlan ?? null,
    testPlan: state.designReview?.testPlan ?? null,
    rtm,
    delivery: { candidateCommit: state.brownfield?.headCommitSha || null },
  });
  ctx.store.replaceRunFacts(ctx.projectId, ctx.runId, ledger.facts);
}

function writeReleaseDeliverySummary(ctx, { rtm, psp, warnings }) {
  const { state, run, tracer, receipts } = ctx;
  const contextTelemetry = ctx.contextTelemetry?.snapshot?.() ?? run.contextTelemetry ?? null;
  registerBrownfieldAppendices(ctx, { rtm, psp, contextTelemetry });
  const receipt = buildReleaseReceipt({
    projectId: ctx.projectId, runId: ctx.runId, executionMode: 'brownfield',
    status: 'completed', phase: 'completed', passed: true,
    candidateCommit: state.brownfield?.headCommitSha || null,
    releaseVerification: { status: 'checks_passed' },
  });
  run.releaseReceipt = receipt;
  tracer.registerArtifact({
    nodeId: 'release', name: 'RELEASE-RECEIPT.json', title: '交付封存与复验终态凭据',
    stageId: 'export', kind: 'json', tier: 'evidence', content: `${JSON.stringify(receipt, null, 2)}\n`,
  });
  const summary = buildDeliverySummary({
    status: 'completed', phase: 'completed', executionMode: 'brownfield',
    spec: state.spec || { title: ctx.project?.name || '存量仓库增量交付' },
    requirementCoverage: state.requirementCoverage ?? null,
    rtm, nodeTraces: tracer.snapshot(), artifacts: tracer.listArtifacts(),
    brownfieldState: state, gitBranch: run.gitBranch || null,
    usage: summarizeReceipts(receipts), contextTelemetry,
  });
  const { markdown: baseSummaryMd, ...summaryData } = summary;
  if (warnings.length) summaryData.verificationWarnings = warnings;
  let summaryMd = warnings.length
    ? `${baseSummaryMd}\n## 未验证项提示\n\n${warnings.map(item => `- ${item}`).join('\n')}\n`
    : baseSummaryMd;
  summaryMd += deliveryAppendix(ctx,summaryData);
  run.deliverySummary = summaryData;
  tracer.registerArtifact({
    nodeId: 'release', name: 'DELIVERY-SUMMARY.md', title: '交付总览报告（1+3 主入口）',
    stageId: 'export', kind: 'markdown', tier: 'summary', content: summaryMd,
  });
  syncBrownfieldReleaseFacts(ctx, rtm);
}

function finalizeBrownfieldLevelAndMemory(ctx, state, run, bf) {
  run.verificationLevel = evaluateVerificationLevel({
    brownfieldState: state,
    attempt: { browser: currentBrowserEvidence(state) },
    projectManifest: state.onboarding ? state.onboarding.manifest : null,
  });
  if (!ctx.memoryStore || !bf.headCommitSha) return;
  const files = bf.diff && bf.diff.changedFiles ? bf.diff.changedFiles.join(', ') : '';
  ctx.memoryStore.remember({
    projectId: ctx.projectId,
    role: 'shared',
    category: 'adr',
    modulePath: '*',
    title: `存量仓库完成改造 (${String(bf.headCommitSha).slice(0, 8)})`,
    content: `修改文件：${files}；验收等级：${run.verificationLevel.level}`,
    sourceRunId: ctx.runId,
  });
}

async function execReleaseNode(ctx) {
  try { return await releaseCandidate(ctx); }
  catch (error) {
    const category=releaseCategory(error);
    const diagnostic={category,stage:'release',responsibleStage:releaseOwner(category,shouldDeferWindowsDelivery(ctx)),message:error.message};
    ctx.state.releaseFailure=ctx.run.releaseFailure=diagnostic;
    ctx.tracer?.finishNode?.('release',{status:'failed',summary:error.message,proof:diagnostic});
    throw Object.assign(error,{category,code:error.code || category,...(error.faultOwner ? {faultOwner:error.faultOwner} : {})});
  }
}

function releaseCategory(error) {
  if (error.code==='milestone_blocked') return error.code;
  if (/Windows\.zip/iu.test(error.message) || error.code==='archive_failed') return 'archive_failed';
  if (error.code==='candidate_commit_mismatch') return error.code;
  if (error.code==='receipt_binding_mismatch') return 'delivery_receipt_missing';
  if (/不一致|不匹配|commit mismatch/iu.test(error.message)) return 'candidate_commit_mismatch';
  if (/审查|评审|review/iu.test(error.message)) return 'review_missing';
  return error.code || 'release_prerequisite_failed';
}

async function ensureReleaseWindowsDelivery(ctx, bf) {
  if (!shouldDeferWindowsDelivery(ctx)) {
    await verifyDelivery(ctx);
    return;
  }
  try {
    await prepareDelivery(ctx, ctx.buildWindowsPlayer, { nodeId: 'release' });
    if (bf.requiresWindowsProof) checkProof(ctx, bf, false, 'release');
  } catch (error) {
    if (error?.faultOwner === 'candidate') bf.ok = false;
    throw error;
  } finally {
    await recordUnityExperience(ctx);
  }
}

async function releaseCandidate(ctx) {
  delete ctx.state.releaseFailure;
  delete ctx.run.releaseFailure;
  assertCompleteCandidate(ctx);
  await ctx.unityHotRunner?.dispose();
  const { state, run, tracer, receipts } = ctx;
  const bf = state.brownfield || {};
  await ensureReleaseWindowsDelivery(ctx, bf);
  const liveSnapshot = await inspectCtxWorktree(ctx, false);
  const runSnapshot = { ...run, nodeTraces: tracer.snapshot(), artifacts: tracer.listArtifacts(), brownfieldState: state };
  const prereq = assertReleasePrerequisites(runSnapshot, { liveSnapshot });
  const warnings = Array.isArray(prereq.warnings) ? prereq.warnings : [];
  const testOk = Boolean(bf.testResult?.ok);
  const rtm = buildBrownfieldRtm(state, testOk);
  const psp = buildBrownfieldPsp(state, run, tracer, receipts, testOk);
  run.rtm = rtm;
  run.psp = psp;
  run.verificationWarnings = warnings;
  state.releaseVerification = buildReleaseVerificationRecord(bf, warnings);
  finalizeBrownfieldLevelAndMemory(ctx, state, run, bf);
  if (ctx.memoryStore) {
    try {
      distillAndRecordRunLessons({
        memoryStore: ctx.memoryStore,
        projectId: ctx.projectId,
        runId: ctx.runId,
        pspReport: psp,
        bugTracker: state.bugTracker ?? [],
        releasePassed: testOk,
        failureReason: testOk ? '' : warnings.join(' '),
      });
    } catch {
      // Best-effort self-improving memory writeback.
    }
  }
  tracer.registerArtifact({ nodeId: 'release', name: 'rtm-matrix.md', title: '端到端 RTM 需求追踪矩阵', stageId: 'export', kind: 'markdown', content: rtm.markdown });
  tracer.registerArtifact({ nodeId: 'release', name: 'psp-postmortem.md', title: 'PSP 过程度量与复盘报告', stageId: 'export', kind: 'markdown', content: psp.markdown });
  const experienceSuffix = releaseExperience(state,tracer);
  const warningSuffix = warnings.length ? `（未验证提示：${warnings.join(' ')}）` : '';
  tracer.finishNode('release', {
    summary: `存量仓库增量改造完成，候选分支 ${run.gitBranch || ''} 已就绪${warningSuffix}。${experienceSuffix}`,
    releasedCommitSha: bf.headCommitSha || null,
    proof: { checked: testOk },
    warnings,
  });
  writeReleaseDeliverySummary(ctx, { rtm, psp, warnings });
}

function resolvePreflightMcpServer(mcpStore, serverId, repoPath = '') {
  if (serverId === localUnityId) return localUnityServer();
  if (serverId === localUnrealId) return localUnrealServer(repoPath);
  if (!mcpStore || !serverId) return null;
  if (typeof mcpStore.resolveServer === 'function') {
    try { return mcpStore.resolveServer(serverId); } catch { return null; }
  }
  if (typeof mcpStore.resolve === 'function') return mcpStore.resolve(serverId);
  if (typeof mcpStore.get === 'function') return mcpStore.get(serverId);
  return null;
}

function managedUnity(ctx, server, verifiers) {
  return process.platform === 'win32' &&
    supportsUnitySession(server,verifiers,ctx.graph.targetRepoPath);
}

async function probeSinglePreflightMcpHost(ctx, serverId, verifiers) {
  const server = resolvePreflightMcpServer(ctx.mcpStore, serverId, ctx.graph?.targetRepoPath);
  if (!server || server.enabled === false) {
    return `${serverId}: 未配置或已停用`;
  }
  try {
    if (managedUnity(ctx,server,verifiers)) {
      if (!existsSync(server.command)) return serverId + ' 本地 Unity CLI 不存在';
      await editorForProject(ctx.graph.targetRepoPath);
      return null;
    }
    if (serverId === localUnityId) return '本地 Unity 仅支持 Windows 和只读状态检查。';
    await probeMcpServer(server, { signal: ctx.ac?.signal, timeoutMs: 12_000 });
    return null;
  } catch (error) {
    if (ctx.ac?.signal?.aborted) throw error;
    return `${serverId}: ${error?.message || 'MCP 外部宿主不可达'}`;
  }
}

function applyEngineBootstrapFlags(ctx, verifiers) {
  ctx.state.unityBootstrap = verifiers.some(v => v.serverId === localUnityId);
  ctx.state.unrealBootstrap = verifiers.some(v => v.serverId === localUnrealId);
  const profile = ctx.state.repositoryProfile;
  if (!profile) return;
  if (ctx.state.unityBootstrap) {
    profile.engine = 'unity';
    profile.verificationCapabilities.managedUnity = true;
  } else if (ctx.state.unrealBootstrap) {
    profile.engine = 'unreal';
    profile.verificationCapabilities.managedUnreal = true;
    profile.verificationCapabilities.graphicsCapture = true;
  }
}

async function preflightBrownfieldMcpHosts(ctx) {
  const repoPath = ctx.graph?.targetRepoPath;
  if (!repoPath) return;
  const manifest = await readProjectManifest(repoPath).catch(() => null);
  const verifiers = Array.isArray(manifest?.mcpVerifiers) ? manifest.mcpVerifiers : [];
  applyEngineBootstrapFlags(ctx, verifiers);
  if (!verifiers.length || (!ctx.mcpStore && !ctx.state.unityBootstrap && !ctx.state.unrealBootstrap)) return;
  const serverIds = [...new Set(verifiers.map(v => v?.serverId).filter(Boolean))];
  const issues = [];
  for (const serverId of serverIds) {
    const issue = await probeSinglePreflightMcpHost(ctx, serverId, verifiers);
    if (issue) issues.push(issue);
  }
  if (!issues.length) return;
  const msg = `运行前预检拦截：目标仓库 .taskflow/project.json 配置了 MCP 外部宿主验收，但当前不可用，已提前停止以避免空跑耗费额度。${issues.join('；')}。请检查宿主配置。本机 Unity 自动启动需要配置 Unity CLI 绝对路径、匹配版本编辑器和只读状态检查。`;
  ctx.tracer.finishNode('intake', { status: 'failed', summary: msg });
  throw Object.assign(new Error(msg), { code: 'mcp_host_unavailable' });
}

async function execIntakeNode(ctx) {
  const { tracer, requirements, run } = ctx;
  await preflightBrownfieldMcpHosts(ctx);
  await prepareAssetCatalog(ctx);
  tracer.registerArtifact({ nodeId: 'intake', name: 'requirements.md', title: '原始增量需求快照', stageId: 'intake', kind: 'markdown', content: requirements });
  tracer.finishNode('intake', { summary: `已锁定增量需求与基线提交 ${String(run.baseCommitSha || '').slice(0, 10)}。` });
}

async function runOrReuseBrownfieldApiTest({ state, run, bf, liveSnapshot, worktreePath, startFromNodeId, verifyFn, signal }) {
  const existing = bf.testResult;
  const context = {run,bf,liveSnapshot};
  const reused=startFromNodeId !== 'api_test' && await reuseCodingEvidence(context,state);
  bf.verificationTelemetry={verificationReused:reused,reuseSkipReason:reuseReason(startFromNodeId,reused,context)};
  if (reused) return existing;
  delete bf.verificationBundle;
  await visualBaseline(state,liveSnapshot,worktreePath);

  const command = liveSnapshot.expectedCommand || '';
  const baseCommitSha = run.baseCommitSha || bf.baseCommitSha || null;
  const rollbackId = run.lastRollback?.id || null;
  if (!command) {
    const failed = buildFailedRepoTestResult({
      command: '',
      stderr: '目标仓库当前版本未检测到可执行测试命令，拒绝伪造通过。',
      errorCode: 'missing_verify_command',
      actualExecuted: false,
      worktreePath,
      snapshot: liveSnapshot,
      baseCommitSha,
      rollbackId,
      runSource: 'api_test',
    });
    bf.testResult = failed;
    bf.verifyCommand = null;
    return failed;
  }

  const rawResult = await verifyFn(worktreePath, command, {
    signal,
    snapshot: liveSnapshot,
    baseCommitSha,
    rollbackId,
    runSource: 'api_test',
  });
  const testResult = attachBrownfieldTestMetadata(rawResult, {
    snapshot: liveSnapshot,
    worktreePath,
    baseCommitSha,
    rollbackId,
    runSource: 'api_test',
  });
  bf.testResult = testResult;
  bf.verifyCommand = testResult.command || command;
  return testResult;
}

function failApiTestNode(tracer, bf, result, message) {
  if (bf) {
    bf.testResult = result;
    bf.ok = false;
  }
  registerBrownfieldTestLog(tracer, result);
  tracer.finishNode('api_test', { status: 'failed', summary: message });
  throw new Error(message);
}

function ensureApiTestWorktreeReady(ctx, bf, worktreePath) {
  if (bf && worktreePath) return;
  const missing = buildFailedRepoTestResult({
    command: '',
    stderr: '未执行编码阶段或缺少隔离工作区路径，无法执行目标仓库测试。',
    errorCode: 'missing_worktree',
    actualExecuted: false,
    worktreePath,
    runSource: 'api_test',
  });
  failApiTestNode(ctx.tracer, bf, missing, '目标仓库测试失败：未执行编码阶段或缺少隔离工作区路径。');
}

function ensureLiveWorktreeSnapshot(ctx, bf, worktreePath, liveSnapshot) {
  if (liveSnapshot?.exists && liveSnapshot.isGitRepo) return;
  const missing = buildFailedRepoTestResult({
    command: liveSnapshot?.expectedCommand || bf.verifyCommand || '',
    stderr: liveSnapshot?.error || `隔离工作区不可用：${worktreePath}`,
    errorCode: liveSnapshot?.errorCode || 'missing_worktree',
    actualExecuted: false,
    worktreePath,
    rollbackId: ctx.run.lastRollback?.id || null,
    runSource: 'api_test',
  });
  failApiTestNode(ctx.tracer, bf, missing, missing.stderr);
}

export function classifyUnityCandidateError(error) {
  const msg = String(error?.message || error || '');
  if (/Unity 验收期间文件已变化，证据无效。/u.test(msg)) {
    return Error('Unity 隔离验收未完成。' + msg
      + '（常见根因：候选工程内 [InitializeOnLoad] 编辑器脚本在加载阶段写入或标脏了受跟踪项目文件，请改为仅在构建回调 IPreprocessBuildWithReport 中写盘，启动加载时保持只读。）');
  }
  return Object.assign(Error('Unity 隔离验收未完成。' + msg), { code: 'mcp_host_unavailable' });
}

async function verifyCandidateHost(ctx, worktreePath, manifest) {
  const server = resolvePreflightMcpServer(ctx.mcpStore, manifest.mcpVerifiers[0].serverId, worktreePath);
  const signal = ctx.ac?.signal;
  const verify = (workspace, bound) => createProjectAdapter({
    workspace,manifest,mcpStore:bound ? {resolveServer:id=>id===bound.id ? bound : null} : { resolveServer: id => resolvePreflightMcpServer(ctx.mcpStore, id, workspace) },
  }).verifyMcp({signal});
  if (!managedUnity(ctx,server,manifest.mcpVerifiers)) return verify(worktreePath);
  try {
    return await withUnityCandidate({server,signal,repoPath:worktreePath,cacheRepoPath:ctx.graph?.targetRepoPath,verify,
      commit:ctx.state.brownfield.headCommitSha,
      log:message=>ctx.tracer.log('api_test','info','unity_candidate',message)});
  } catch (error) {
    signal?.throwIfAborted();
    throw classifyUnityCandidateError(error);
  }
}

async function runOptionalBrownfieldMcpVerifiers(ctx, worktreePath) {
  const manifest = ctx.state.onboarding?.manifest || null;
  if (!manifest?.mcpVerifiers?.length || (!ctx.mcpStore && !ctx.state.unityBootstrap && !ctx.state.unrealBootstrap)) return '';
  const mcpRes = await verifyCandidateHost(ctx,worktreePath,manifest);
  ctx.state.mcpVerification = mcpRes;
  ctx.run.mcpVerification = mcpRes;
  if (!mcpRes.ok) {
    const detail = mcpRes.results.filter(r => !r.ok).map(r => `${r.id}: ${r.summary}`).join('；');
    ctx.tracer.finishNode('api_test', { status: 'failed', summary: `MCP 外部宿主验收失败：${detail}` });
    throw new Error(`MCP 外部宿主验收失败：${detail}`);
  }
  return ` MCP 外部宿主验收通过（${mcpRes.passedCount}/${mcpRes.executed}）。`;
}

function verificationFailure(testResult,evidence,bf) {
  if (testResult.ok && evidence.runtimeProof?.status === 'failed')
    return '运行态证明失败 ' + buildOneShotRuntimeProofFeedback(evidence.runtimeProof,bf.runtimeProofPolicy);
  return resolveApiTestFailureReason(testResult,evidence);
}

function buildApiVerificationError(testResult, evidence, bf) {
  const reason = verificationFailure(testResult, evidence, bf);
  if (testResult.ok && evidence.runtimeProof?.status === 'failed') {
    return runtimeProofFailureError(reason, evidence.runtimeProof);
  }
  return new Error(reason);
}

function resolveApiTestFailureReason(testResult, evidence) {
  if (testResult.errorCode === 'missing_verify_command' || testResult.errorCode === 'unsupported_verify_command') {
    return testResult.stderr || evidence.blockers[0];
  }
  return evidence.blockers[0] || `目标仓库测试命令失败（exit ${testResult.exitCode ?? 1}）`;
}

function validateRecheck(pending,liveSnapshot) {
  if (pending?.action !== 'recheck') return false;
  if (liveSnapshot.dirty !== false || pending.head !== liveSnapshot.headCommitSha) {
    throw Object.assign(Error('复验时工作区或版本已变化，保留现场。'),{code:'worker_supervision_blocked'});
  }
  return true;
}

async function hasRuntimeDependencies(bf, signal) {
  try {
    const files = await readGitSnapshot({ repoPath: bf.worktreePath, commit: bf.headCommitSha,
      signal, include: file => file === 'package.json', maxBytes: 1024 * 1024 });
    const manifest = JSON.parse(files.get('package.json').toString('utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return true;
    const { dependencies = {} } = manifest;
    return !dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)
      || Object.keys(dependencies).length > 0;
  } catch {
    signal.throwIfAborted();
    return true;
  }
}

async function verifyIndependentBehavior(ctx, forced) {
  const { state, run } = ctx;
  const bf = state.brownfield;
  if (!forced) {
    if (run.dispatchPolicy !== 'supervisor-v1' || !shouldAutoProbeBrownfield({
      run, bf, state, sandboxAvailable: Boolean(defaultSandboxExecutable()),
      hasRuntimeDependencies: await hasRuntimeDependencies(bf, ctx.ac.signal),
    })) return null;
  }
  bf.ok = false;
  const result = forced ? await runIndependentTest(ctx) : await runIndependentTest(ctx, undefined, { optional: true });
  bf.ok = true;
  return result;
}

async function verifyExtras(ctx, state, bf, forcedIndependent) {
  if (state.behaviorAuditRequest) {
    const req=state.behaviorAuditRequest;
    delete state.behaviorAuditRequest;
    bf.independentTestRequired=true;
    bf.ok=false;
    await auditBehaviorPlan(ctx,req.reason);
  }
  if (state.behaviorExpandRequest) {
    const req=state.behaviorExpandRequest;
    delete state.behaviorExpandRequest;
    bf.independentTestRequired=true;
    bf.ok=false;
    await expandBehaviorPlan(ctx,req.detail);
  }
  const result = await verifyIndependentBehavior(ctx, forcedIndependent);
  const independent = Boolean(result);
  let extra = result ? `基线复现 ${result.reproduced} 项，候选通过 ${result.passed}/${result.total} 项独立测试。` : '';
  extra+=await verifySupplements(ctx,state,bf);
  return { independent, extra };
}

async function verifySupplements(ctx,state,bf){
  const errors=[];
  let extra='';
  bf.ok=false;
  if (state.supplementRequest || state.supplementPlan) {
    try {
      const sup=await runSupplementTest(ctx);
      extra+=' 独立补充测试（'+sup.stack+'）基线复现缺陷且候选通过。';
    } catch(error){ errors.push(error); }
  }
  ctx.ac.signal.throwIfAborted();
  if (state.browserRequest) {
    try {
      const browser=await runBrowserSupplement(ctx);
      extra+=' 浏览器交互补证通过 '+browser.interactiveActionsCount+' 次操作。';
    } catch(error){ errors.push(error); }
  }
  if(errors.length===1) throw errors[0];
  if(errors.length) throw new AggregateError(errors,errors.map(e=>e.message).join('；'));
  bf.ok=true;
  return extra;
}

function resetUnityEvidence(state,run) {
  if (state.repositoryProfile?.engine !== 'unity') return;
  delete state.experienceEvidence;
  delete state.evidenceManifest;
  state.mcpVerification = run.mcpVerification = null;
}

async function checkApiVisuals({state,tracer},bf,worktreePath) {
  const perfReport = await collectRuntimePerfReport(worktreePath).catch(() => null);
  const evidence = state.visualBaseline
    ? await collectVisualQaEvidence(worktreePath,{baseline:state.visualBaseline.files}) : null;
  if (!evidence?.screenshots.length && !perfReport) return;
  const gate = evaluateApiTestVisualGate(evidence,{perfReport,polishConfig:state.onboarding?.manifest?.visualPolish});
  state.visualQa = {...evidence?.manifest,blockingIssues:gate.blockingIssues,candidateCommit:bf.headCommitSha};
  bf.visualGateStatus=gate.ok?'passed':'blocked';
  if (gate.ok) return;
  bf.ok = false;
  tracer.registerArtifact({nodeId:'api_test',stageId:'visual_qa',name:'api-test-visual-qa.json',
    title:'视觉验收失败',kind:'json',content:JSON.stringify(state.visualQa,null,2)});
  const summary = '视觉验收失败：'+gate.blockingIssues.join('；');
  tracer.finishNode('api_test',{status:'failed',summary});
  throw Error(summary);
}

export async function execApiTestNode(ctx) {
  assertCompleteCandidate(ctx);
  const { tracer, state, run, startFromNodeId, runRepoVerify } = ctx;
  const bf = state.brownfield;
  const worktreePath = run.worktreePath || bf?.worktreePath;
  ensureApiTestWorktreeReady(ctx, bf, worktreePath);
  bindRuntimePolicy(state, run, bf);

  const liveSnapshot = await inspectCtxWorktree(ctx, true);
  ensureLiveWorktreeSnapshot(ctx, bf, worktreePath, liveSnapshot);
  resetUnityEvidence(state,run);
  configureWindowsProof(ctx,bf);
  const rechecking = validateRecheck(ctx.state.pendingRecovery,liveSnapshot);

  if (liveSnapshot.headCommitSha) bf.headCommitSha = liveSnapshot.headCommitSha;
  if (liveSnapshot.diff) {
    bf.diff = liveSnapshot.diff;
    run.brownfieldDiff = liveSnapshot.diff;
  }

  const forcedIndependent = syncIndependentTestRequirement(run, state, true);
  if (forcedIndependent) {
    bf.ok = false;
    bf.independentTest = null;
    assertMaterialChange(bf.diff);
    await assertBaselineTests(bf, ctx.ac.signal);
  }
  const verifyFn = verificationRunner(ctx,runRepoVerify);
  const testResult = await runOrReuseBrownfieldApiTest({ state, run, bf, liveSnapshot, worktreePath,
    startFromNodeId: forceVerification(ctx,forcedIndependent,rechecking) ? 'api_test' : startFromNodeId, verifyFn, signal:ctx.ac.signal });
  logVerification(ctx,bf,testResult);
  const evidence = validateBrownfieldTestEvidence(testResult, { run, bf, liveSnapshot, candidateStage:true });
  bf.runtimeProof = evidence.runtimeProof;
  if (bf.runtimeProof?.status === 'failed') {
    tracer.registerArtifact({ nodeId: 'api_test', name: 'runtime-proof-audit.json',
      title: '运行态证明审计', kind: 'json', content: JSON.stringify(bf.runtimeProof, null, 2) });
  }
  recordGateStatuses(bf,testResult,evidence);
  bf.ok = evidence.ok;
  registerBrownfieldTestLog(tracer, testResult);

  if (!evidence.ok) {
    await recordUnityExperience(ctx);
    const err = buildApiVerificationError(testResult, evidence, bf);
    tracer.finishNode('api_test', { status: 'failed', summary: err.message });
    throw err;
  }

  let { independent, extra } = await verifyExtras(ctx,state,bf,forcedIndependent);
  recordTestedCandidate(ctx, bf, testResult);
  try {
    extra += await runOptionalBrownfieldMcpVerifiers(ctx, worktreePath);
    await checkApiVisuals(ctx,bf,worktreePath);
    if (shouldDeferWindowsDelivery(ctx)) {
      extra += ' Windows x64 独立构建与冷启动将在 review 全部通过后于 release 阶段统一执行。';
    } else {
      extra += await prepareDelivery(ctx, ctx.buildWindowsPlayer);
      if (bf.requiresWindowsProof) checkProof(ctx,bf,false);
    }
  } catch (error) {
    bf.ok=false;
    throw error;
  } finally {
    await recordUnityExperience(ctx);
  }
  tracer.finishNode('api_test', {
    summary: `目标仓库自带测试（${testResult.command}）全部通过（${testResult.durationMs || 0}ms · ${String(testResult.commitSha || '').slice(0, 10)}）。` + extra,
    testCommitSha: testResult.commitSha,
    testCommand: testResult.command,
    proof: { candidateCommit: bf.headCommitSha, checked: testResult.ok, independent, ...bf.verificationTelemetry },
  });
}

function recordTestedCandidate(ctx, bf, testResult) {
  const { run, tracer } = ctx;
  run.lastTestedCandidate = {
    commitSha: bf.headCommitSha, treeSha: testResult.treeSha, command: testResult.command,
    executedAt: testResult.executedAt, branch: bf.branchName, repoPath: ctx.graph.targetRepoPath,
  };
  tracer.registerArtifact({
    nodeId: 'api_test', name: 'tested-candidate.md', title: '最近通过仓库测试的候选版本', stageId: 'export', kind: 'markdown',
    content: [
      '# 最近通过仓库测试的候选版本', '',
      '此记录仅证明仓库测试通过。独立审查、宿主验收与发布状态请查看对应节点。', '',
      '提交 ' + bf.headCommitSha, '代码树 ' + testResult.treeSha, '',
      '在目标仓库目录执行下列命令，可在相邻的独立目录查看该版本，已有目录不会被覆盖。', '',
      '    git worktree add --detach ../preview-' + bf.headCommitSha.slice(0, 12) + ' ' + bf.headCommitSha,
    ].join('\n'),
  });
}

async function execCustomNode(nodeId, cfg, ctx) {
  const { tracer, run, store, runId } = ctx;
  if (cfg.kind === 'checkpoint') {
    if (!run.worktreePath) {
      const msg = `检查点节点「${cfg.title}」缺少已创建的隔离 Worktree，无法创建真实检查点。`;
      tracer.finishNode(nodeId, { status: 'failed', summary: msg });
      throw new Error(msg);
    }
    const cpRes = await createCheckpoint({ worktreePath: run.worktreePath, runId, nodeId, message: `chore(${runId}): custom checkpoint ${nodeId}` });
    store.recordCheckpoint?.(runId, { nodeId, label: cfg.title, gitCommitSha: cpRes.commitSha, gitTag: cpRes.gitTag });
    tracer.finishNode(nodeId, { proof: { tag: cpRes.gitTag, candidateCommit: cpRes.commitSha },
      summary: `已创建真实工作区检查点 ${cpRes.gitTag}（${cpRes.commitSha.slice(0, 8)}）。` });
    return;
  }
  if (cfg.kind === 'human_gate') {
    tracer.finishNode(nodeId, { summary: `人工门禁节点「${cfg.title}」已到达，等待人工审批决策。` });
    return;
  }
  const msg = `自定义节点「${cfg.title || nodeId}」（kind=${cfg.kind || 'unknown'}）尚未绑定执行处理器，禁止伪造通过。`;
  tracer.finishNode(nodeId, { status: 'failed', summary: msg });
  throw new Error(msg);
}

const BROWNFIELD_NODE_HANDLERS = {
  intake: execIntakeNode,
  meeting: execMeetingNode,
  spec: execSpecNode,
  planning: execPlanningNode,
  design_review: execDesignReviewNode,
  coding: execCodingNode,
  api_test: execApiTestNode,
  e2e_test: execBrownfieldE2eNode,
  review: execReviewNode,
  release: execReleaseNode,
};

/**
 * Dispatch execution of a single brownfield workflow node.
 * @param {string} nodeId
 * @param {Object} cfg
 * @param {Object} ctx
 */
export async function executeBrownfieldNode(nodeId, cfg, ctx) {
  const handler = BROWNFIELD_NODE_HANDLERS[nodeId];
  if (handler) {
    return handler(ctx);
  }
  return execCustomNode(nodeId, cfg, ctx);
}

function waveAssignment(state,wave,existingWorktree){
  if(!existingWorktree || state.brownfield.headCommitSha!==wave.baseCommit) throw Error('增量批次基线变化');
  if(state.teamAssignment){
    if(state.teamAssignment.waveId!==wave.id || state.teamAssignment.repair.startPoint!==wave.baseCommit) throw Error('增量派工断点不匹配');
    return {assignment:state.teamAssignment,reused:true};
  }
  wave.status='running';
  const assignment={waveId:wave.id,tasks:wave.tasks,feedback:wave.reason,
    repair:{existingIntegrationWt:existingWorktree,startPoint:wave.baseCommit}};
  state.teamAssignment=assignment;
  return {assignment,reused:false};
}

async function serialStrategy(ctx,{incrementalRework,allTasks,codingFeedback,common,worktreeForRun}){
  const {state,resolveLlm}=ctx;
  if (incrementalRework && state.pendingRecovery?.action === 'diagnose' && allTasks.length === 1) {
    const [card] = await planRepair(ctx, allTasks, codingFeedback);
    common.requirements = appendFeedbackBlock(common.requirements, '主管诊断', card.owner + ' · ' + card.reason);
  }
  const llm = resolveLlm('coding',allTasks.length===1?allTasks[0]:undefined);
  common.requirements = appendCodingMemoryContext(common.requirements, ctx.memoryStore, ctx.projectId);
  return runBrownfieldDeliveryStep({
    ...common,
    llm,
    existingWorktree: worktreeForRun,
    taskPlan: state.taskPlan || null,
    allowedWritePaths: serialWritePaths(state.taskPlan, llm,state.taskDifficulty),
  });
}

function invalidateCandidate(state,previous,bf){
  if(previous?.enforcedWritePaths || state.followUpWaves?.length) bf.enforcedWritePaths=[...new Set([
    ...previous?.enforcedWritePaths||[],...bf.enforcedWritePaths||[],...gatherEnforcedPaths(state,bf)])];
  if(previous?.headCommitSha!==bf.headCommitSha){
    delete state.review;
    delete state.visualQa;
    delete state.browserProof;
    delete state.polishAdvice;
    delete state.goalRelease;
  }
}

function addPolishAdvice(ctx,state,gate,details){
  if(ctx.run?.dispatchPolicy==='supervisor-v1') state.polishAdvice=gate.polishFeedback || '';
  else if (gate.requestPolishPass && ctx.polishReworkAvailable !== false) details.push(gate.polishFeedback);
}

async function visualBaseline(state,liveSnapshot,worktreePath){
  const files = await visualFingerprints(worktreePath).catch(()=>null);
  state.visualBaseline = files ? {head:liveSnapshot.headCommitSha,files} : null;
}

function skipDiscussion(ctx) {
  const gate = ctx.graph.nodes?.find(n => n.id === 'meeting');
  return ctx.run?.workflowTemplate === 'fast' && ctx.run.requirePrdApproval === false &&
    !gate?.requireHumanApproval && gate?.kind !== 'human_gate';
}

function captureFastMeeting(ctx) {
  delete ctx.state.meetingDecision;
  const meeting = captureRequirements(ctx.requirements);
  const criteria = meeting.prd.inScope.flatMap(item => {
    const match = /^\s*(?:[-*•]\s*)?(EXP-\d{2,})\s*[：:–—-]\s*(.+)/iu.exec(item.requirement);
    return match ? [{id:match[1],outcome:match[2]}] : [];
  });
  const experienceContract = mergeExperienceContract(ctx.state.experienceContract,{criteria}) || {criteria:[]};
  const prd = {...meeting.prd,experienceContract};
  const prdHash = digestText(JSON.stringify(prd));
  return {...meeting, prd, prdHash, baseline:{...meeting.baseline,sha256:prdHash},
    experienceContract, sourceHash:meeting.baseline.sourceHash, skippedDiscussion:true};
}

function configureWindowsProof(ctx,bf) {
  bf.deliveryStrategy = deliveryStrategyFor(ctx);
  bf.requiresWindowsProof = Boolean(bf.runtimeProofPolicy?.required && bf.deliveryStrategy==='unity_platform_windows');
  delete bf.windowsReceipt;
}

function forceVerification(ctx,independent,rechecking) {
  return rechecking || ctx.forceFreshRun || ctx.run.forceFreshRun || (independent && !ctx.state.brownfield.verificationBundle);
}

function runtimeProofFailureError(reason, runtimeProof) {
  const faultOwner = runtimeProof?.failureSource || 'candidate';
  return Object.assign(Error(reason), {
    code: faultOwner === 'candidate' ? 'runtime_proof_failed' : 'runtime_proof_evidence_error',
    faultOwner,
  });
}

function checkProof(ctx,bf,candidate,stageNodeId=null) {
  bf.runtimeProof = runtimeEvidence(ctx.run,bf,null,bf.testResult,candidate);
  bf.runtimeProofStatus=bf.runtimeProof.ok?'passed':'blocked';
  if (bf.runtimeProof.ok) return;
  const err = runtimeProofFailureError(buildOneShotRuntimeProofFeedback(bf.runtimeProof,bf.runtimeProofPolicy), bf.runtimeProof);
  if (err.faultOwner === 'candidate') bf.ok = false;
  const nodeId = stageNodeId || (candidate ? 'coding' : 'api_test');
  ctx.tracer.registerArtifact({nodeId,name:'runtime-proof-audit.json',title:'运行态证明审计',kind:'json',
    content:JSON.stringify(bf.runtimeProof,null,2)});
  throw err;
}

export async function precheckCoding(ctx,bf) {
  if (bf.blockedMilestone) enforceMilestoneCompletion(ctx,bf);
  assertCompleteCandidate(ctx);
  delete bf.verificationBundle;
  const result = bf.testResult;
  if (!result?.actualExecuted || result.skipped) return;
  bindRuntimePolicy(ctx.state,ctx.run,bf);
  configureWindowsProof(ctx,bf);
  if (bf.runtimeProofPolicy.required) {
    if (result.ok) checkProof(ctx,bf,true);
    else bf.runtimeProof = runtimeEvidence(ctx.run,bf,null,result,true);
  }
  if (!result.ok || !result.visualBaseline || !result.executionId) return;
  const {screenshots} = await collectVisualQaEvidence(bf.worktreePath,{baseline:result.visualBaseline.files});
  bf.verificationBundle = createVerificationEvidenceBundle({
    candidateCommit:result.commitSha, sourceHash:result.treeSha, commandFingerprint:digestText(result.command),
    executionId:result.executionId,passed:true,runtimeProof:bf.runtimeProof || {ok:true,status:'not_required'},
    visualBaseline:result.visualBaseline,capturedScreenshots:screenshots,testResult:result,
  });
}

function matchesCaptured(bundle,shots) {
  if (!bundle) return true;
  const keys = items => items.map(s => JSON.stringify([s.path,s.modifiedAt,s.sha256])).sort();
  return JSON.stringify(keys(shots)) === JSON.stringify(keys(bundle.capturedScreenshots));
}

async function reuseCodingEvidence(context,state) {
  const {bf,liveSnapshot} = context;
  const result = bf.testResult;
  if (canForwardTestFailure(result,context)) {
    state.visualBaseline = result.visualBaseline || null;
    return true;
  }
  if (!isReusableCodingTestResult(result,context)) return false;
  const bundle = bf.verificationBundle;
  if (!bundle) {
    state.visualBaseline = result.visualBaseline || null;
    return !result.executionId && !bf.requiresWindowsProof;
  }
  context.reason=verificationBundleMismatch(bundle,{candidateCommit:liveSnapshot.headCommitSha,
    sourceHash:liveSnapshot.treeSha,commandFingerprint:digestText(liveSnapshot.expectedCommand || ''),
    executionId:result.executionId});
  if (context.reason) return false;
  if (bundle.visualBaseline.head !== liveSnapshot.headCommitSha || bundle.executionId !== result.executionId) return false;
  const evidence = await collectVisualQaEvidence(bf.worktreePath,{baseline:bundle.visualBaseline.files});
  if (!matchesCaptured(bundle,evidence.screenshots)) {
    context.reason='screenshots_changed';
    return false;
  }
  state.visualBaseline = structuredClone(bundle.visualBaseline);
  return true;
}

function reuseReason(start,reused,context) {
  if (reused) return null;
  if (start==='api_test') return 'fresh_requested';
  return context.reason || (context.bf.verificationBundle ? 'test_not_reusable' : 'bundle_missing');
}

function logVerification(ctx,bf,result) {
  bf.verificationTelemetry.libraryCacheHit=result.libraryCacheHit ?? null;
  ctx.tracer.log?.('api_test','info','verification_reuse',JSON.stringify(bf.verificationTelemetry));
}

function clauseRepair(state,requirements) {
  if (!state.spec?.requirements?.length || !state.requirementCoverage?.uncoveredCount) return null;
  const coverage=evaluateRequirementCoverage(requirements,{spec:state.spec,prd:state.meeting?.prd});
  const covered=coverage.clauses.filter(c=>c.status==='covered').map(c=>c.id);
  if (!covered.length || !coverage.uncoveredCount || coverage.uncoveredCount>3) return null;
  return {spec:state.spec,missing:coverage.uncoveredClauses.map(({id,text})=>({id,text})),covered};
}

export function mergeClauseRepair({spec,missing},parsed) {
  const requirements=[...spec.requirements];
  const ids=new Set(requirements.map(r=>r.id));
  let next=1;
  for (const clause of missing) {
    const row=parsed.additions?.find(r=>r.clauseId===clause.id);
    if (!row?.description) throw Object.assign(Error('规格补丁缺少 '+clause.id),{code:'missing_node_evidence'});
    while (ids.has('REQ-'+String(next).padStart(3,'0'))) next++;
    requirements.push({...row,id:'REQ-'+String(next++).padStart(3,'0'),sourceQuote:clause.text});
  }
  return {...spec,requirements};
}

function assertRepairCoverage(patch,coverage) {
  if (!patch) return;
  const covered=new Set(coverage.clauses.filter(c=>c.status==='covered').map(c=>c.id));
  const failed=[...patch.covered,...patch.missing.map(c=>c.id)].filter(id=>!covered.has(id));
  if (failed.length) throw Object.assign(Error('规格补丁未通过完整覆盖检查 '+failed.join(',')),{code:'missing_node_evidence'});
}

function nativeProject(state) {
  return isNativeEngine(state.repositoryProfile) || isNativeEngine(state.brownfield?.inspection) || state.unityBootstrap || state.unrealBootstrap;
}

function recordGateStatuses(bf,testResult,evidence) {
  bf.repositoryTestStatus = testResult.ok ? 'passed' : 'blocked';
  bf.runtimeProofStatus = evidence.runtimeProof.ok ? 'passed' : 'blocked';
}

function assertArtIntegrity(assets,root) {
  for (const file of assets?.generatedFiles || []) {
    if (!matchesArtFile(assets,root,file))
      throw Object.assign(Error('平台文件内容已变化 '+file),{code:'worker_supervision_blocked'});
  }
}

function verificationRunner(ctx,custom) {
  const runner=ctx.unityHotRunner;
  if (custom) return (root,command,options)=>custom(root,command,{...options,unityHotRunner:runner});
  if (ctx.state.repositoryProfile?.engine!=='unity') return runRepoVerifyCommand;
  return async (root,command,options)=>{
    const warm=await runner?.ensureWarm?.();
    if (warm) ctx.tracer.log?.('api_test','info','unity_hot_runner',JSON.stringify(warm));
    return runRepoVerifyCommand(root,command,{...options,repoPath:ctx.graph.targetRepoPath,tracer:ctx.tracer});
  };
}

function fallbackWriteRules(state) {
  const planned=state.taskPlan?.tasks?.flatMap(t=>t.writePaths || []);
  return planned?.length ? planned : ['Assets'];
}

function releaseOwner(category, deferredWindows = false) {
  if (category==='review_missing') return 'review';
  if (category==='archive_failed' || category==='delivery_receipt_missing') return deferredWindows ? 'release' : 'api_test';
  if (category==='milestone_blocked' || category==='parallel_merge_conflict') return 'coding';
  return 'release';
}

function preservePatchedSpec(patch,result) {
  if (!patch) return;
  const before=patch.spec.requirements;
  const additions=result.spec.requirements.slice(before.length);
  result.spec={...patch.spec,requirements:[...before,...additions]};
  result.specHash=digestText(JSON.stringify(result.spec));
}

function reviewDelta(prior,plan,hashes,snapshot) {
  const taskHashes=Object.fromEntries(plan.tasks.map(t=>[t.id,digestText(JSON.stringify(t))]));
  const changedIds=Object.keys(taskHashes).filter(id=>taskHashes[id]!==prior?.taskHashes?.[id]);
  const removedIds=Object.keys(prior?.taskHashes || {}).filter(id=>!Object.hasOwn(taskHashes,id));
  const files=(snapshot.files || []).filter(f=>!f.evidenceHash || hashes?.[f.path]!==f.evidenceHash);
  return {taskHashes,changedIds,removedIds,snapshot:{...snapshot,files}};
}
