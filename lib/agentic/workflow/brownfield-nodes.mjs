import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { createCheckpoint } from '../../runtime/git-worktree.mjs';
import { runBrownfieldDeliveryStep } from '../brownfield.mjs';
import { runParallelWorktreeCoding, selectParallelWorktreeBatch } from '../parallel-coder.mjs';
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
} from '../planning.mjs';
import { buildSpecMessages } from '../prompts/spec.mjs';
import { extractJsonObject, summarizeReceipts } from '../llm.mjs';
import { reviewCandidateAndTests } from '../acceptance/review.mjs';
import { buildPspPostmortemReport, buildRtmMatrix } from '../reports.mjs';

async function execMeetingNode(ctx) {
  const { resolveLlm, requirements, startFromNodeId, humanFeedback, state, graph, tracer, ac, receipts } = ctx;
  const meeting = await runRequirementsMeeting({
    llm: resolveLlm('spec'),
    requirements,
    revisionFeedback: startFromNodeId === 'meeting' ? humanFeedback : null,
    previousPrd: state.meeting?.prd || null,
    parentBaselineId: state.meeting?.baseline?.baselineId || null,
    round: (state.meeting?.round || 0) + 1,
    enableCritiqueRound: graph.enableCrossCritique !== false,
    tracer,
    signal: ac.signal,
  });
  state.meeting = meeting;
  receipts.push(...(meeting.receipts || []));
  tracer.registerArtifact({ nodeId: 'meeting', name: 'meeting-minutes.md', title: '多角色需求会议纪要（含交叉质疑）', stageId: 'spec', kind: 'markdown', content: meeting.minutesMarkdown });
  tracer.registerArtifact({ nodeId: 'meeting', name: 'prd.md', title: '收敛 PRD 基线', stageId: 'spec', kind: 'markdown', content: meeting.prdMarkdown });
  tracer.finishNode('meeting', {
    summary: `完成三席提案${graph.enableCrossCritique === false ? '' : `与交叉质疑（${meeting.critiques?.length ?? 0} 条）`}，基线 ${meeting.baseline?.baselineId}。`,
    meetingAudit: {
      enableCrossCritique: graph.enableCrossCritique !== false,
      critiques: meeting.critiques || [],
      evidenceAudit: meeting.evidenceAudit || null,
      baseline: meeting.baseline || null,
    },
  });
}

async function execSpecNode(ctx) {
  const { resolveLlm, requirements, state, run, tracer, ac, receipts } = ctx;
  const messages = buildSpecMessages({ requirements, meeting: state.meeting || null });
  const res = await resolveLlm('spec').chat({ signal: ac.signal, role: 'spec', purpose: 'design_spec', jsonMode: true, maxOutputTokens: 4096, messages });
  if (res.receipt) receipts.push(res.receipt);
  let parsed = {};
  try { parsed = extractJsonObject(res.content); } catch (err) {
    tracer.log('spec', 'warn', 'spec_json_parse', `规格 JSON 解析降级：${err?.message || 'invalid json'}`);
  }
  const { spec, specHash } = normalizeSpec(parsed, requirements);
  state.spec = spec;
  state.specHash = specHash;
  run.spec = spec;
  run.specRevision = specHash;
  tracer.registerArtifact({ nodeId: 'spec', name: 'spec.md', title: '增量设计规格', stageId: 'spec', kind: 'markdown', content: renderSpecMarkdown(spec, requirements) });
  tracer.finishNode('spec', { summary: `生成 ${spec.requirements?.length ?? 0} 条增量需求条款。` });
}

async function execPlanningNode(ctx) {
  const { resolveLlm, requirements, project, state, run, tracer, ac, receipts } = ctx;
  const taskPlan = await generatePmTaskPlan({
    llm: resolveLlm('planning'),
    requirements,
    spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
    workflowTemplate: 'standard',
    tracer,
    signal: ac.signal,
  });
  if (taskPlan.receipt) receipts.push(taskPlan.receipt);
  const schedule = taskPlan.schedule || computeCpmSchedule(taskPlan.tasks);
  state.taskPlan = taskPlan;
  state.schedule = schedule;
  run.tasks = taskPlan.tasks;
  run.schedule = schedule;
  tracer.registerArtifact({ nodeId: 'planning', name: 'architecture.md', title: '增量架构设计', stageId: 'architecture', kind: 'markdown', content: renderArchitectureMarkdown(taskPlan.architecture, state.spec || { title: project.name }) });
  tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.md', title: '增量任务拆解', stageId: 'tasks', kind: 'markdown', content: renderTasksMarkdown(taskPlan.tasks, state.spec || { title: project.name }) });
  tracer.registerArtifact({ nodeId: 'planning', name: 'schedule-plan.md', title: 'PERT/CPM 进度计划', stageId: 'tasks', kind: 'markdown', content: renderSchedulePlanMarkdown(schedule) });
  tracer.finishNode('planning', { summary: `拆解 ${taskPlan.tasks.length} 项增量任务，关键路径工期 ${schedule.totalExpectedHours}h。` });
}

async function execDesignReviewNode(ctx) {
  const { resolveLlm, requirements, project, state, tracer, ac, receipts } = ctx;
  const dr = await runDesignReviewGate({
    llm: resolveLlm('review'),
    requirements,
    spec: state.spec || { title: project.name, summary: requirements, requirements: [] },
    taskPlan: state.taskPlan || { tasks: [] },
    schedule: state.schedule || null,
    tracer,
    signal: ac.signal,
  });
  state.designReview = dr;
  receipts.push(...(dr.receipts || []));
  tracer.registerArtifact({ nodeId: 'design_review', name: 'design-review-report.md', title: '前置设计评审报告', stageId: 'review', kind: 'markdown', content: dr.designReviewMarkdown });
  tracer.registerArtifact({ nodeId: 'design_review', name: 'test-plan.md', title: '测试计划与矩阵', stageId: 'review', kind: 'markdown', content: dr.testPlanMarkdown });
  tracer.registerArtifact({ nodeId: 'design_review', name: 'risk-register.md', title: 'RMMM 风险登记册', stageId: 'review', kind: 'markdown', content: dr.riskRegisterMarkdown });
  tracer.finishNode('design_review', { summary: `前置设计评审完成（${dr.verdict}），识别 ${dr.risks.length} 项风险。` });
}

async function execCodingNode(ctx) {
  const { resolveLlm, requirements, humanFeedback, state, graph, worktreesRoot, runId, projectId, run, store, emitSse, tracer, ac, receipts } = ctx;
  const parallelTasks = selectParallelWorktreeBatch(state.taskPlan?.tasks || []);
  const mergedReqs = humanFeedback ? `${requirements}\n\n## 人工补充指令\n${humanFeedback}` : requirements;
  const bf = parallelTasks.length >= 2
    ? await runParallelWorktreeCoding({
      llmForRole: resolveLlm, repoPath: graph.targetRepoPath, sourceCommit: graph.sourceCommit || null,
      requirements: mergedReqs, spec: state.spec || null, tasks: parallelTasks, worktreesRoot, runId, tracer, signal: ac.signal,
    })
    : await runBrownfieldDeliveryStep({
      llm: resolveLlm('coding'), repoPath: graph.targetRepoPath, sourceCommit: graph.sourceCommit || null,
      requirements: mergedReqs, spec: state.spec || null, taskPlan: state.taskPlan || null, worktreesRoot, runId, tracer, signal: ac.signal,
    });
  state.brownfield = bf;
  receipts.push(...(bf.receipts || []));
  run.worktreePath = bf.worktreePath;
  run.gitBranch = bf.branchName;
  run.baseCommitSha = bf.baseCommitSha;
  run.brownfieldDiff = bf.diff;
  run.brownfieldTechStack = bf.inspection?.techStack || null;
  run.parallelIntegration = bf.parallelSummary || null;
  if (bf.checkpoint) {
    const cp = store.recordCheckpoint?.(runId, {
      nodeId: 'coding',
      label: bf.parallelSummary
        ? `多 Worktree 集成提交（${bf.parallelSummary.workerCount} 路 / ${bf.diff.changedFiles.length} 文件）`
        : `Worktree 编码提交 (${bf.diff.changedFiles.length} 文件)`,
      gitCommitSha: bf.checkpoint.commitSha,
      gitTag: bf.checkpoint.gitTag,
    });
    emitSse({ projectId, runId, nodeId: 'coding', eventType: SSE_EVENT_TYPES.CHECKPOINT_CREATED, data: { checkpointId: cp?.id, gitTag: bf.checkpoint.gitTag, gitCommitSha: bf.checkpoint.commitSha } });
  }
  tracer.finishNode('coding', {
    summary: bf.parallelSummary
      ? `多 Worktree 真并行编码（${bf.parallelSummary.workerCount} 路 → ${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，集成测试${bf.ok ? '通过' : '失败'}。`
      : `隔离 Worktree（${bf.branchName}）修改 ${bf.diff.changedFiles.length} 文件，测试${bf.ok ? '通过' : '失败'}。`,
  });
}

async function execReviewNode(ctx) {
  const { resolveLlm, requirements, state, tracer, ac, receipts } = ctx;
  const diff = state.brownfield?.diff || { changedFiles: [], statSummary: '', patch: '' };
  const testOk = Boolean(state.brownfield?.testResult?.ok);
  const reviewOut = await reviewCandidateAndTests({
    llm: resolveLlm('review'),
    requirements,
    candidateFiles: [{ path: 'brownfield-diff.patch', content: diff.patch || '# No diff\n' }],
    httpTestCode: state.brownfield?.testResult?.command || 'npm test',
    browserTestCode: '',
    executionResult: {
      allPassed: testOk,
      http: { ok: testOk, passed: testOk ? 1 : 0, failed: testOk ? 0 : 1, failures: [], log: state.brownfield?.testResult?.stdout || '' },
      browserSuite: { ok: false, skipped: true, passed: 0, failed: 0, failures: [], log: '' },
      consoleErrors: [],
    },
    attempt: 1,
    round: 1,
    candidateCommit: state.brownfield?.headCommitSha || '',
    parallelSeats: true,
    tracer,
    signal: ac.signal,
  });
  state.review = reviewOut.review;
  if (reviewOut.receipts) receipts.push(...reviewOut.receipts);
  tracer.registerArtifact({ nodeId: 'review', name: 'review-report-r1.md', title: '三席并行 Diff 代码审查报告', stageId: 'export', kind: 'markdown', content: reviewOut.reportMarkdown });
  tracer.finishNode('review', { summary: `三席并审完成：${reviewOut.review?.verdict || 'pass'}（阻塞 ${reviewOut.review?.blockingCodeDefects?.length ?? 0} 条）。` });
}

function execReleaseNode(ctx) {
  const { state, run, tracer, receipts } = ctx;
  const rtm = buildRtmMatrix({
    prd: state.meeting?.prd || null,
    spec: state.spec || null,
    tasks: state.taskPlan?.tasks || [],
    candidateFiles: (state.brownfield?.diff?.changedFiles || []).map(p => ({ path: p, content: '' })),
    testPlan: state.designReview?.testPlan || null,
    attempts: [{ attempt: 1, execution: { ok: Boolean(state.brownfield?.testResult?.ok) } }],
    review: state.review || null,
  });
  const psp = buildPspPostmortemReport({
    nodeTraces: tracer.snapshot(),
    schedule: state.schedule || null,
    staticAudit: null,
    bugTracker: [],
    attempts: [{ attempt: 1, ok: Boolean(state.brownfield?.testResult?.ok) }],
    usage: summarizeReceipts(receipts),
    controlMetrics: run.controlMetrics,
    workflowVersionTag: run.workflowVersionTag || 'v1.0',
  });
  run.rtm = rtm;
  run.psp = psp;
  tracer.registerArtifact({ nodeId: 'release', name: 'rtm-matrix.md', title: '端到端 RTM 需求追踪矩阵', stageId: 'export', kind: 'markdown', content: rtm.markdown });
  tracer.registerArtifact({ nodeId: 'release', name: 'psp-postmortem.md', title: 'PSP 过程度量与复盘报告', stageId: 'export', kind: 'markdown', content: psp.markdown });
  tracer.finishNode('release', { summary: `存量仓库增量改造完成，候选分支 ${run.gitBranch || ''} 已就绪。` });
}

/**
 * Dispatch execution of a single brownfield workflow node.
 * @param {string} nodeId
 * @param {Object} cfg
 * @param {Object} ctx
 */
export async function executeBrownfieldNode(nodeId, cfg, ctx) {
  const { tracer, requirements, run, state, store, runId } = ctx;
  if (nodeId === 'intake') {
    tracer.registerArtifact({ nodeId: 'intake', name: 'requirements.md', title: '原始增量需求快照', stageId: 'intake', kind: 'markdown', content: requirements });
    tracer.finishNode('intake', { summary: `已锁定增量需求与基线提交 ${String(run.baseCommitSha || '').slice(0, 10)}。` });
    return;
  }
  if (nodeId === 'meeting') return execMeetingNode(ctx);
  if (nodeId === 'spec') return execSpecNode(ctx);
  if (nodeId === 'planning') return execPlanningNode(ctx);
  if (nodeId === 'design_review') return execDesignReviewNode(ctx);
  if (nodeId === 'coding') return execCodingNode(ctx);
  if (nodeId === 'api_test') {
    const testResult = state.brownfield?.testResult || { ok: false, exitCode: 1, command: 'npm test', stdout: '', stderr: '未执行编码阶段' };
    tracer.registerArtifact({
      nodeId: 'api_test', name: 'brownfield-test.log', title: '目标仓库自有测试执行日志', stageId: 'export', kind: 'log',
      content: `$ ${testResult.command}\nexitCode=${testResult.exitCode} (${testResult.durationMs || 0}ms)\n\n${testResult.stdout || ''}\n${testResult.stderr || ''}`.trim(),
    });
    if (!testResult.ok) {
      tracer.finishNode('api_test', { status: 'failed', summary: `目标仓库测试命令失败（exit ${testResult.exitCode}）` });
      throw new Error(`目标仓库测试失败（exit ${testResult.exitCode}）`);
    }
    tracer.finishNode('api_test', { summary: `目标仓库自带测试（${testResult.command}）全部通过（${testResult.durationMs || 0}ms）。` });
    return;
  }
  if (nodeId === 'review') return execReviewNode(ctx);
  if (nodeId === 'release') {
    execReleaseNode(ctx);
    return;
  }
  if (cfg.kind === 'checkpoint' && run.worktreePath) {
    const cpRes = await createCheckpoint({ worktreePath: run.worktreePath, runId, nodeId, message: `chore(${runId}): custom checkpoint ${nodeId}` });
    store.recordCheckpoint?.(runId, { nodeId, label: cfg.title, gitCommitSha: cpRes.commitSha, gitTag: cpRes.gitTag });
  }
  tracer.finishNode(nodeId, { summary: `自定义节点「${cfg.title}」执行完成。` });
}
