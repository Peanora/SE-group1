import { existsSync } from 'node:fs';
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { createCheckpoint, inspectLocalGitRepo } from '../../runtime/git-worktree.mjs';
import { onboardProject } from '../../runtime/project-onboarder.mjs';
import { createProjectAdapter } from '../../runtime/project-adapter.mjs';
import { runUniversalBrowserProbe, runUniversalInteractiveE2e } from '../acceptance/playwright-universal.mjs';
import { selectInitialTopology } from './topology-router.mjs';
import { inspectWorkerOutput } from './worker-supervisor.mjs';
import { freezeAndVerifyPublicContract } from './contract-freeze.mjs';
import { verifyExecutorPostRunBoundary } from '../executors/executor-protocol.mjs';
import { evaluateVerificationLevel } from './verification-level.mjs';
import { formatMemoryPromptContext } from '../memory/project-memory-store.mjs';
import { runBrownfieldDeliveryStep, runRepoVerifyCommand } from '../brownfield.mjs';
import { planBrownfieldParallelLayers, runLayeredBrownfieldCoding, runParallelWorktreeCoding, selectParallelWorktreeBatch } from '../parallel-coder.mjs';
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
} from '../planning.mjs';
import { deriveBaseline, bindDesign } from '../spec/design-basis.mjs';
import { requestDesignSpec } from '../spec/request.mjs';
import { extractJsonObject, summarizeReceipts } from '../llm.mjs';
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
import { assertReleasePrerequisites, isNodeEnabledInGraph } from './node-registry.mjs';
import { assertMaterialChange, assertBaselineTests } from './change-evidence.mjs';
import { requiresIndependentTest, runIndependentTest } from './independent-test.mjs';
import {
  attachBrownfieldTestMetadata,
  buildFailedRepoTestResult,
  inspectWorktreeVerificationState,
  isReusableCodingTestResult,
  validateBrownfieldTestEvidence,
} from './brownfield-verification.mjs';

function buildBrownfieldMeetingOptions(ctx) {
  const { resolveLlm, requirements, startFromNodeId, humanFeedback, state, graph, tracer, ac } = ctx;
  const prevMeeting = state.meeting || {};
  const draft = startFromNodeId === 'meeting' && !humanFeedback?.trim() ? state.meetingDraft : null;
  return {
    llm: resolveLlm('spec'),
    requirements,
    meetingDraft: draft,
    saveMeetingDraft: async value => {
      state.meetingDraft = value;
      await ctx.saveMeetingDraft?.();
    },
    revisionFeedback: draft?.revisionFeedback ?? (startFromNodeId === 'meeting' ? humanFeedback : null),
    previousPrd: prevMeeting.prd || null,
    parentBaselineId: prevMeeting.baseline?.baselineId || null,
    round: (prevMeeting.round || 0) + 1,
    enableCritiqueRound: graph.enableCrossCritique !== false,
    tracer,
    signal: ac.signal,
  };
}

async function execMeetingNode(ctx) {
  const { state, graph, tracer, receipts } = ctx;
  const meeting = await runRequirementsMeeting(buildBrownfieldMeetingOptions(ctx));
  delete state.meetingDraft;
  state.meeting = meeting;
  for (const receipt of meeting.receipts) if (!receipts.includes(receipt)) receipts.push(receipt);
  const source = { workflowGraph: graph, effectiveRequirements: ctx.requirements };
  registerMeetingArtifacts(tracer, meeting);
  const meetingAudit = buildMeetingAudit(source, meeting);
  const summary = '第 ' + meetingAudit.round + ' 轮需求会议形成 ' + meeting.prd.inScope.length + ' 条需求、' + meetingAudit.critiques.length + ' 条质疑。';
  tracer.finishNode('meeting', { summary, meetingAudit, handoffToNext: buildMeetingHandoff(source, meeting, summary) });
}

async function execSpecNode(ctx) {
  const { resolveLlm, requirements, state, run, tracer, ac, receipts } = ctx;
  const design = deriveBaseline(tracer, state.meeting);
  const res = await requestDesignSpec({
    llm: resolveLlm('spec'), requirements, meeting: state.meeting, design, tracer,
    signal: ac.signal, onReceipt: receipt => receipts.push(receipt),
  });
  let parsed = {};
  try { parsed = extractJsonObject(res.content); } catch (err) {
    tracer.log('spec', 'warn', 'spec_json_parse', `规格 JSON 解析降级：${err?.message || 'invalid json'}`);
  }
  const result = normalizeSpec(parsed, requirements);
  const coverage = evaluateRequirementCoverage(requirements, { spec: result.spec, prd: state.meeting?.prd ?? null });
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

async function execPlanningNode(ctx) {
  const { resolveLlm, requirements, project, state, run, tracer, ac, receipts } = ctx;
  const repo = await inspectLocalGitRepo({ repoPath: ctx.graph.targetRepoPath, expectedCommit: ctx.graph.sourceCommit || undefined });
  const taskPlan = await generatePmTaskPlan({
    repository: {
      techStack: repo.techStack,
      existingPaths: repo.existingPaths.filter(sanitizeRepositoryPath).slice(0, 200),
      entryPoints: repo.entryPoints.filter(sanitizeRepositoryPath).slice(0, 30),
      testCommands: repo.testCommands.map(cmd => cmd.command),
    },
    designReviewFindings: state.designReview?.blockingFindings,
    previousTaskPlan: state.designReview?.blockingFindings?.length && state.taskPlan?.source === 'model' ? state.taskPlan : null,
    llm: resolveLlm('planning'),
    requirements,
    spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
    workflowTemplate: 'standard',
    tracer,
    signal: ac.signal,
  });
  if (taskPlan.receipt) receipts.push(taskPlan.receipt);
  const schedule = taskPlan.schedule || computeCpmSchedule(taskPlan.tasks);
  await ensureBrownfieldOnboardingAndTopology(ctx, taskPlan.tasks);
  state.taskPlan = taskPlan;
  state.schedule = schedule;
  run.tasks = taskPlan.tasks;
  run.schedule = schedule;
  tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '增量架构设计', stageId: 'architecture', kind: 'markdown', content: renderArchitectureMarkdown(taskPlan.architecture, state.spec || { title: project.name }) });
  tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.md', title: '增量任务拆解', stageId: 'tasks', kind: 'markdown', content: renderTasksMarkdown(taskPlan.tasks, state.spec || { title: project.name }) });
  tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: 'PERT/CPM 进度计划', stageId: 'tasks', kind: 'markdown', content: renderSchedulePlanMarkdown(schedule) });
  tracer.finishNode('planning', { proof: { count: taskPlan.tasks.length }, summary: `拆解 ${taskPlan.tasks.length} 项增量任务，关键路径工期 ${schedule.totalExpectedHours}h。` });
}

async function execDesignReviewNode(ctx) {
  const { resolveLlm, requirements, project, state, tracer, ac, receipts } = ctx;
  const dr = await runDesignReviewGate({
    llm: resolveLlm('review'),
    requirements,
    spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
    taskPlan: state.taskPlan || { tasks: [] },
    schedule: state.schedule || null,
    executionMode: 'brownfield',
    priorBlockingFindings: state.designReview?.blockingFindings,
    tracer,
    signal: ac.signal,
  });
  state.designReview = dr;
  receipts.push(...(dr.receipts || []));
  tracer.registerArtifact({ nodeId: 'design_review', name: 'design-review-report.md', title: '前置设计评审报告', stageId: 'review', kind: 'markdown', content: dr.designReviewMarkdown });
  tracer.registerArtifact({ nodeId: 'design_review', name: 'test-plan.md', title: '测试计划与矩阵', stageId: 'review', kind: 'markdown', content: dr.testPlanMarkdown });
  tracer.registerArtifact({ nodeId: 'design_review', name: 'risk-register.md', title: 'RMMM 风险登记册', stageId: 'review', kind: 'markdown', content: dr.riskRegisterMarkdown });
  const passed = !dr.incomplete && dr.verdict === 'pass';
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
  const hasSharedContracts = await enforceBrownfieldContractFreeze(ctx, manifest);
  if (!state.topologyDecision || tasks.length > 0) {
    state.topologyDecision = computeBrownfieldTopology(graph, manifest, state, tasks, hasSharedContracts);
    run.topologyDecision = state.topologyDecision;
  }
}

function appendCodingMemoryContext(requirements, memoryStore, projectId) {
  if (!memoryStore || !projectId) return requirements;
  const entries = memoryStore.recall({ projectId, role: 'coding', limit: 10 });
  const block = formatMemoryPromptContext(entries);
  return block ? `${requirements}\n\n${block}` : requirements;
}

function serialWritePaths(taskPlan, llm) {
  if (!llm.nativeAgent) return null;
  const paths = taskPlan?.tasks?.flatMap(t => t.writePaths ?? []) || [];
  if (taskPlan && !paths.length) throw new Error('没有可用的编码写入范围，请从任务规划节点返工。');
  return paths.length ? [...new Set(paths)] : null;
}

async function runBrownfieldCodingStrategy(ctx, parallelLayers, parallelTasks) {
  const { resolveLlm, requirements, humanFeedback, state, graph, worktreesRoot, runId, tracer, ac } = ctx;
  const baseReqs = appendCodingMemoryContext(requirements, ctx.memoryStore, ctx.projectId);
  const mergedReqs = humanFeedback ? `${baseReqs}\n\n## 人工补充指令\n${humanFeedback}` : baseReqs;
  const common = {
    repoPath: graph.targetRepoPath,
    sourceCommit: graph.sourceCommit || null,
    requirements: mergedReqs,
    spec: state.spec || null,
    worktreesRoot,
    runId,
    tracer,
    signal: ac.signal,
  };
  const isModelPlan = state.taskPlan?.source === 'model';
  const hasAnyParallelLayer = isModelPlan && parallelLayers.some(layer => layer.parallelBatch.length >= 2);
  if (hasAnyParallelLayer && parallelLayers.length > 1) {
    return runLayeredBrownfieldCoding({ ...common, llmForRole: resolveLlm, tasks: state.taskPlan?.tasks || [] });
  }
  if (isModelPlan && parallelTasks.length >= 2) {
    return runParallelWorktreeCoding({
      ...common,
      llmForRole: resolveLlm,
      tasks: parallelTasks,
      fallbackFailedWorkersToSerial: true,
    });
  }
  const llm = resolveLlm('coding');
  const existingWorktree = state.brownfield?.worktreePath
    ? {
      worktreePath: state.brownfield.worktreePath,
      branchName: state.brownfield.branchName,
      baseCommitSha: state.brownfield.baseCommitSha,
    }
    : null;
  return runBrownfieldDeliveryStep({
    ...common,
    llm,
    existingWorktree,
    taskPlan: state.taskPlan || null,
    allowedWritePaths: serialWritePaths(state.taskPlan, llm),
  });
}

function recordCodingCheckpoint(ctx, bf) {
  if (!bf.checkpoint) return;
  const { store, runId, projectId, emitSse } = ctx;
  const label = bf.parallelSummary
    ? `多 Worktree 集成提交（${bf.parallelSummary.workerCount} 路 / ${bf.diff.changedFiles.length} 文件）`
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
    return `多 Worktree 真并行编码（${bf.parallelSummary.workerCount} 路 → ${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，集成测试${testStatus}。`;
  }
  return `隔离 Worktree（${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，测试${testStatus}。`;
}

const HARD_SUPERVISION_VIOLATIONS = new Set(['frozen_test_tampering', 'out_of_scope_write', 'placeholder_only']);

function collectEnforcedWritePaths(state, bf) {
  if (Array.isArray(bf?.enforcedWritePaths) && bf.enforcedWritePaths.length) return bf.enforcedWritePaths;
  if (!bf?.parallelSummary && state.taskPlan?.source !== 'model') return [];
  if (!bf?.parallelSummary && !bf?.nativeAgent) return [];
  const tasks = Array.isArray(state.taskPlan?.tasks) ? state.taskPlan.tasks : [];
  return [...new Set(tasks.flatMap(t => (Array.isArray(t?.writePaths) ? t.writePaths : [])))];
}

function recordCodingSupervision(ctx, bf) {
  const { state, run } = ctx;
  const diff = bf.diff || {};
  const testResult = bf.testResult || null;
  const allowedWritePaths = collectEnforcedWritePaths(state, bf);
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
    throw new Error(`监督器拦截编码提交（${supervision.recommendedAction}）：${summary}`);
  }
}

async function execCodingNode(ctx) {
  const { state, run, tracer, receipts } = ctx;
  const allTasks = state.taskPlan?.tasks || [];
  await ensureBrownfieldOnboardingAndTopology(ctx, allTasks);
  const parallelLayers = planBrownfieldParallelLayers(allTasks);
  const parallelTasks = selectParallelWorktreeBatch(allTasks);
  const bf = await runBrownfieldCodingStrategy(ctx, parallelLayers, parallelTasks);
  if (bf.testResult && run.lastRollback?.id) {
    bf.testResult = attachBrownfieldTestMetadata(bf.testResult, {
      worktreePath: bf.worktreePath,
      baseCommitSha: bf.baseCommitSha,
      rollbackId: run.lastRollback.id,
      runSource: 'coding',
    });
  }
  state.brownfield = bf;
  receipts.push(...(bf.receipts || []));
  run.worktreePath = bf.worktreePath;
  run.gitBranch = bf.branchName;
  run.baseCommitSha = bf.baseCommitSha;
  run.brownfieldDiff = bf.diff;
  run.brownfieldTechStack = bf.inspection?.techStack || null;
  run.parallelIntegration = bf.parallelSummary || null;
  recordCodingSupervision(ctx, bf);
  recordCodingCheckpoint(ctx, bf);
  assertMaterialChange(bf.diff);
  if (isNodeEnabledInGraph(ctx.graph, 'api_test') && (requiresIndependentTest(run.modelSelection) || state.behaviorPlan)) {
    bf.independentTestRequired = true;
  }
  tracer.finishNode('coding', { summary: formatCodingSummary(bf),
    proof: { candidateCommit: bf.headCommitSha, files: bf.diff.changedFiles.length, checked: true } });
}

function buildRepoTestSummary(testResult, testOk) {
  const tr = testResult || {};
  const command = tr.command || 'unknown';
  const exitCode = tr.exitCode ?? (testOk ? 0 : 1);
  const stderr = tr.stderr || (testResult ? '' : '尚未执行当前版本的目标仓库测试');
  const stdout = tr.stdout || '';
  const failureMsg = String(stderr || stdout || `exit ${exitCode}`).slice(0, 800);
  return {
    ok: testOk,
    command,
    exitCode,
    durationMs: tr.durationMs || 0,
    failures: testOk ? [] : [{ name: `repo-test (${command})`, message: failureMsg }],
    log: `${stdout}\n${stderr}`.trim(),
  };
}

function buildBrownfieldReviewExecution(testResult) {
  const testOk = Boolean(testResult?.ok);
  return {
    allPassed: testOk,
    mode: 'brownfield_repo_test',
    repoTest: buildRepoTestSummary(testResult, testOk),
    http: { ok: false, skipped: true, passed: 0, failed: 0, failures: [], log: '存量仓库以仓库自有测试命令为准，未运行独立 HTTP 契约测试。' },
    browserSuite: { ok: false, skipped: true, passed: 0, failed: 0, failures: [], log: '' },
    consoleErrors: [],
  };
}

function finishBrownfieldReviewTrace(tracer, reviewOut) {
  const { complete, verdict, routing, openBlockingIssues, seats, metrics, bugTracker } = reviewOut;
  const passed = complete && verdict === 'pass' && routing === 'accepted' && openBlockingIssues === 0;
  const summary = `变更审查 ${verdict}，阻塞 ${openBlockingIssues} 项，${passed ? '允许提交候选分支' : '停止交付，请检查审查报告'}。`;
  tracer.finishNode('review', {
    status: passed ? 'passed' : 'failed',
    summary,
    proof: { candidateCommit: reviewOut.candidateCommit },
    reviewSeats: { mode: reviewOut.reviewMode, complete, seats, metrics, bugTracker, routing, verdict, openBlockingIssues, reportArtifact: 'review-report-r1.md' },
  });
  if (!passed) throw new Error(summary);
}

async function execReviewNode(ctx) {
  const { resolveLlm, requirements, state, tracer, ac, receipts } = ctx;
  const bf = state.brownfield || {};
  const diff = bf.diff || { changedFiles: [], statSummary: '', patch: '' };
  const testResult = bf.testResult || null;
  const reviewOut = await reviewCandidateAndTests({
    llm: resolveLlm('review'),
    requirements,
    candidateFiles: [{ path: 'brownfield-diff.patch', content: diff.patch || '# No diff\n' }],
    httpTestCode: [testResult?.command || 'unknown', bf.independentTest
      ? JSON.stringify({ cases: state.behaviorPlan?.cases, independent: bf.independentTest }) : ''].filter(Boolean).join('\n'),
    browserTestCode: '',
    executionResult: buildBrownfieldReviewExecution(testResult),
    attempt: 1,
    round: 1,
    candidateCommit: bf.headCommitSha || '',
    parallelSeats: ctx.graph?.workflowPreset !== 'single_dev_mvp',
    tracer,
    signal: ac.signal,
  });
  reviewOut.candidateCommit = bf.headCommitSha || '';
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
    await cp(worktreePath, probeDir, {
      recursive: true,
      filter: src => {
        const resolved = path.resolve(src);
        return resolved !== gitRoot && resolved !== nmRoot;
      },
    });
    if (existsSync(nmRoot)) {
      await symlink(nmRoot, path.join(probeDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    }
    return await fn(probeDir);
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
  const { worktreePath, manifest } = await resolveWebWorktreeManifest(run, state);
  if (!worktreePath || !manifest) {
    const summary = '存量仓库没有配置独立浏览器执行器。请在仓库测试命令中运行端到端测试，或关闭独立 E2E 节点。';
    tracer.finishNode('e2e_test', { status: 'failed', summary });
    throw new Error(summary);
  }
  const probe = await executeRepoOrUniversalE2e(ctx, worktreePath, manifest);
  state.browserE2e = probe;
  const candidateCommit = state.brownfield?.headCommitSha || null;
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
  return `${metaLines.join('\n')}\n\n${tr.stdout || ''}\n${tr.stderr || ''}`.trim();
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
  const summaryMd = warnings.length
    ? `${baseSummaryMd}\n## 未验证项提示\n\n${warnings.map(item => `- ${item}`).join('\n')}\n`
    : baseSummaryMd;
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
    attempt: state.browserE2e ? { browser: state.browserE2e } : null,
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
  const { state, run, tracer, receipts } = ctx;
  const liveSnapshot = await inspectCtxWorktree(ctx, false);
  const runSnapshot = { ...run, nodeTraces: tracer.snapshot(), artifacts: tracer.listArtifacts(), brownfieldState: state };
  let prereq;
  try {
    prereq = assertReleasePrerequisites(runSnapshot, { liveSnapshot });
  } catch (error) {
    tracer.finishNode('release', { status: 'failed', summary: error?.message || String(error) });
    throw error;
  }
  const warnings = Array.isArray(prereq.warnings) ? prereq.warnings : [];
  const bf = state.brownfield || {};
  const testOk = Boolean(bf.testResult?.ok);
  const rtm = buildBrownfieldRtm(state, testOk);
  const psp = buildBrownfieldPsp(state, run, tracer, receipts, testOk);
  run.rtm = rtm;
  run.psp = psp;
  run.verificationWarnings = warnings;
  state.releaseVerification = buildReleaseVerificationRecord(bf, warnings);
  finalizeBrownfieldLevelAndMemory(ctx, state, run, bf);
  tracer.registerArtifact({ nodeId: 'release', name: 'rtm-matrix.md', title: '端到端 RTM 需求追踪矩阵', stageId: 'export', kind: 'markdown', content: rtm.markdown });
  tracer.registerArtifact({ nodeId: 'release', name: 'psp-postmortem.md', title: 'PSP 过程度量与复盘报告', stageId: 'export', kind: 'markdown', content: psp.markdown });
  const warningSuffix = warnings.length ? `（未验证提示：${warnings.join(' ')}）` : '';
  tracer.finishNode('release', {
    summary: `存量仓库增量改造完成，候选分支 ${run.gitBranch || ''} 已就绪${warningSuffix}。`,
    releasedCommitSha: bf.headCommitSha || null,
    proof: { checked: testOk },
    warnings,
  });
  writeReleaseDeliverySummary(ctx, { rtm, psp, warnings });
}

function execIntakeNode(ctx) {
  const { tracer, requirements, run } = ctx;
  tracer.registerArtifact({ nodeId: 'intake', name: 'requirements.md', title: '原始增量需求快照', stageId: 'intake', kind: 'markdown', content: requirements });
  tracer.finishNode('intake', { summary: `已锁定增量需求与基线提交 ${String(run.baseCommitSha || '').slice(0, 10)}。` });
}

async function runOrReuseBrownfieldApiTest({ run, bf, liveSnapshot, worktreePath, startFromNodeId, verifyFn }) {
  const existing = bf.testResult;
  const canReuse = startFromNodeId !== 'api_test'
    && isReusableCodingTestResult(existing, { run, bf, liveSnapshot });
  if (canReuse) return existing;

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

async function runOptionalBrownfieldMcpVerifiers(ctx, worktreePath) {
  const manifest = ctx.state.onboarding?.manifest || null;
  if (!manifest?.mcpVerifiers?.length || !ctx.mcpStore) return '';
  const adapter = createProjectAdapter({ workspace: worktreePath, manifest, mcpStore: ctx.mcpStore });
  const mcpRes = await adapter.verifyMcp({ signal: ctx.ac?.signal });
  ctx.state.mcpVerification = mcpRes;
  ctx.run.mcpVerification = mcpRes;
  if (!mcpRes.ok) {
    const detail = mcpRes.results.filter(r => !r.ok).map(r => `${r.id}: ${r.summary}`).join('；');
    ctx.tracer.finishNode('api_test', { status: 'failed', summary: `MCP 外部宿主验收失败：${detail}` });
    throw new Error(`MCP 外部宿主验收失败：${detail}`);
  }
  return ` MCP 外部宿主验收通过（${mcpRes.passedCount}/${mcpRes.executed}）。`;
}

async function execApiTestNode(ctx) {
  const { tracer, state, run, startFromNodeId, runRepoVerify } = ctx;
  const bf = state.brownfield;
  const worktreePath = run.worktreePath || bf?.worktreePath;
  ensureApiTestWorktreeReady(ctx, bf, worktreePath);

  const liveSnapshot = await inspectCtxWorktree(ctx, true);
  ensureLiveWorktreeSnapshot(ctx, bf, worktreePath, liveSnapshot);

  if (liveSnapshot.headCommitSha) bf.headCommitSha = liveSnapshot.headCommitSha;
  if (liveSnapshot.diff) {
    bf.diff = liveSnapshot.diff;
    run.brownfieldDiff = liveSnapshot.diff;
  }

  const independent = bf.independentTestRequired || requiresIndependentTest(run.modelSelection);
  if (independent) {
    bf.ok = false;
    bf.independentTest = null;
    assertMaterialChange(bf.diff);
    await assertBaselineTests(bf, ctx.ac.signal);
  }
  const verifyFn = runRepoVerify || runRepoVerifyCommand;
  const testResult = await runOrReuseBrownfieldApiTest({ run, bf, liveSnapshot, worktreePath,
    startFromNodeId: independent ? 'api_test' : startFromNodeId, verifyFn });
  const evidence = validateBrownfieldTestEvidence(testResult, { run, bf, liveSnapshot });
  bf.ok = evidence.ok;
  registerBrownfieldTestLog(tracer, testResult);

  if (!evidence.ok) {
    const reason = evidence.blockers[0] || `目标仓库测试命令失败（exit ${testResult.exitCode ?? 1}）`;
    tracer.finishNode('api_test', { status: 'failed', summary: reason });
    throw new Error(reason);
  }

  let extra = '';
  if (independent) {
    bf.ok = false;
    const result = await runIndependentTest(ctx);
    extra = `基线复现 ${result.reproduced} 项，候选通过 ${result.passed}/${result.total} 项独立测试。`;
    bf.ok = true;
  }
  extra += await runOptionalBrownfieldMcpVerifiers(ctx, worktreePath);
  tracer.finishNode('api_test', {
    summary: `目标仓库自带测试（${testResult.command}）全部通过（${testResult.durationMs || 0}ms · ${String(testResult.commitSha || '').slice(0, 10)}）。` + extra,
    testCommitSha: testResult.commitSha,
    testCommand: testResult.command,
    proof: { checked: testResult.ok, independent },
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
