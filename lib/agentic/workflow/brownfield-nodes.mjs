import { open, stat } from 'node:fs/promises';
import { SSE_EVENT_TYPES } from '../../core/contracts.mjs';
import { createCheckpoint, resolveInsideWorktree } from '../../runtime/git-worktree.mjs';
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
import { REVIEW_SEATS } from '../prompts/review.mjs';
import { reviewCandidateAndTests } from '../acceptance/review.mjs';
import { buildPspPostmortemReport, buildRtmMatrix } from '../reports.mjs';

function buildBrownfieldMeetingOptions(ctx) {
  const { resolveLlm, requirements, startFromNodeId, humanFeedback, state, graph, tracer, ac } = ctx;
  const prevMeeting = state.meeting || {};
  return {
    llm: resolveLlm('spec'),
    requirements,
    revisionFeedback: startFromNodeId === 'meeting' ? humanFeedback : null,
    previousPrd: prevMeeting.prd || null,
    parentBaselineId: prevMeeting.baseline?.baselineId || null,
    round: (prevMeeting.round || 0) + 1,
    enableCritiqueRound: graph.enableCrossCritique !== false,
    tracer,
    signal: ac.signal,
  };
}

function buildBrownfieldMeetingAudit(meeting, enableCrossCritique) {
  return {
    enableCrossCritique,
    critiques: meeting.critiques || [],
    evidenceAudit: meeting.evidenceAudit || null,
    baseline: meeting.baseline || null,
  };
}

async function execMeetingNode(ctx) {
  const { state, graph, tracer, receipts } = ctx;
  const meeting = await runRequirementsMeeting(buildBrownfieldMeetingOptions(ctx));
  state.meeting = meeting;
  receipts.push(...(meeting.receipts || []));
  tracer.registerArtifact({ nodeId: 'meeting', name: 'meeting-minutes.md', title: '多角色需求会议纪要（含交叉质疑）', stageId: 'spec', kind: 'markdown', content: meeting.minutesMarkdown });
  tracer.registerArtifact({ nodeId: 'meeting', name: 'prd.md', title: '收敛 PRD 基线', stageId: 'spec', kind: 'markdown', content: meeting.prdMarkdown });
  const enableCrossCritique = graph.enableCrossCritique !== false;
  const critiqueSummary = enableCrossCritique ? `与交叉质疑（${meeting.critiques?.length ?? 0} 条）` : '';
  tracer.finishNode('meeting', {
    summary: `完成三席提案${critiqueSummary}，基线 ${meeting.baseline?.baselineId}。`,
    meetingAudit: buildBrownfieldMeetingAudit(meeting, enableCrossCritique),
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
  tracer.registerArtifact({ nodeId: 'planning', name: 'tasks.md', title: '增量任务拆解', stageId: 'tasks', kind: 'markdown', content: renderTasksMarkdown(taskPlan.tasks, state.spec || { title: project.name }, taskPlan) });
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

async function runBrownfieldCodingStrategy(ctx, parallelTasks) {
  const { resolveLlm, requirements, humanFeedback, state, graph, worktreesRoot, runId, tracer, ac } = ctx;
  const mergedReqs = humanFeedback ? `${requirements}\n\n## 人工补充指令\n${humanFeedback}` : requirements;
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
  if (parallelTasks.length >= 2) {
    return runParallelWorktreeCoding({ ...common, llmForRole: resolveLlm, tasks: parallelTasks });
  }
  return runBrownfieldDeliveryStep({ ...common, llm: resolveLlm('coding'), taskPlan: state.taskPlan || null });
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

async function execCodingNode(ctx) {
  const { state, run, tracer, receipts } = ctx;
  const parallelTasks = selectParallelWorktreeBatch(state.taskPlan?.tasks || []);
  const bf = await runBrownfieldCodingStrategy(ctx, parallelTasks);
  state.brownfield = bf;
  receipts.push(...(bf.receipts || []));
  run.worktreePath = bf.worktreePath;
  run.gitBranch = bf.branchName;
  run.baseCommitSha = bf.baseCommitSha;
  run.brownfieldDiff = bf.diff;
  run.brownfieldTechStack = bf.inspection?.techStack || null;
  run.parallelIntegration = bf.parallelSummary || null;
  recordCodingCheckpoint(ctx, bf);
  tracer.finishNode('coding', { summary: formatCodingSummary(bf) });
}

function buildBrownfieldReviewExecution(testResult) {
  const testOk = Boolean(testResult?.ok);
  return {
    allPassed: testOk,
    http: {
      ok: testOk,
      passed: testResult?.parsedCounts?.passed ?? null,
      failed: testResult?.parsedCounts?.failed ?? null,
      skipped: testResult?.parsedCounts?.skipped ?? null,
      countSource: testResult?.parsedCounts ? 'parsed_summary' : 'exit_code_only',
      failures: [],
      log: testResult?.stdout || '',
    },
    browserSuite: { ok: false, skipped: true, passed: 0, failed: 0, failures: [], log: '' },
    consoleErrors: [],
  };
}

async function execReviewNode(ctx) {
  const { resolveLlm, requirements, state, tracer, ac, receipts } = ctx;
  const bf = state.brownfield || {};
  const diff = bf.diff || { changedFiles: [], statSummary: '', patch: '' };
  const testResult = bf.testResult || {};
  const review = await reviewCandidateAndTests({
    llm: resolveLlm('review'),
    requirements,
    candidateFiles: [{ path: 'brownfield-diff.patch', content: diff.patch || '# No diff\n' }],
    httpTestCode: testResult.command || 'npm test',
    browserTestCode: '',
    executionResult: buildBrownfieldReviewExecution(testResult),
    attempt: 1,
    round: 1,
    candidateCommit: bf.headCommitSha || '',
    parallelSeats: true,
    tracer,
    signal: ac.signal,
  });
  state.review = review;
  if (review.receipts) receipts.push(...review.receipts);
  const seatsCount = REVIEW_SEATS.length;
  tracer.registerArtifact({ nodeId: 'review', name: 'review-report-r1.md', title: `${seatsCount} 席并行 Diff 代码审查报告`, stageId: 'export', kind: 'markdown', content: review.reportMarkdown });
  const defects = review.blockingCodeDefects?.length ?? 0;
  state.reviewBlocked = defects > 0;
  tracer.finishNode('review', {
    status: review.routing === 'accepted' && !state.reviewBlocked ? 'passed' : 'failed',
    summary: `${seatsCount} 席并审完成：${review.verdict}（阻塞代码缺陷 ${defects} 条）。`,
  });
}

async function readChangedFileSnippet(worktreePath, filePath) {
  if (!worktreePath) return null;
  try {
    const target = resolveInsideWorktree(worktreePath, filePath);
    if (!(await stat(target)).isFile()) return null;
    const handle = await open(target, 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer);
      const content = buffer.toString('utf8', 0, bytesRead);
      return content.includes('\0') ? null : content;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function collectChangedFileSnippets({ diff, worktreePath } = {}) {
  const sections = (diff?.patch || '').split(/^diff --git /mu).slice(1);
  const candidateFiles = [];
  for (const filePath of diff?.changedFiles || []) {
    const section = sections.find(part => part.startsWith(`a/${filePath} b/${filePath}\n`)
      || part.includes(`\n+++ b/${filePath}\t\n`) || part.includes(`\n--- a/${filePath}\t\n`));
    const content = section?.slice(0, 4096) || await readChangedFileSnippet(worktreePath, filePath);
    candidateFiles.push(content ? { path: filePath, content } : filePath);
  }
  return candidateFiles;
}

async function buildBrownfieldRtm(state, testOk) {
  return buildRtmMatrix({
    prd: state.meeting?.prd || null,
    spec: state.spec || null,
    tasks: state.taskPlan?.tasks || [],
    candidateFiles: await collectChangedFileSnippets(state.brownfield),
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

function buildBrownfieldReleaseGate(state, testOk) {
  const warnings = ['存量仓库模式未配置浏览器 E2E 执行器，E2E 已跳过'];
  const reviewBlocked = state.reviewBlocked || state.review?.blockingCodeDefects?.length > 0;
  const counts = state.brownfield?.testResult?.parsedCounts;
  if (!testOk) warnings.push('目标仓库测试命令未通过');
  if (!counts?.passed) warnings.push('目标仓库测试没有可确认的通过用例数');
  if (reviewBlocked) warnings.push('独立代码审查发现阻塞代码缺陷');
  else if (state.review?.routing !== 'accepted') warnings.push('独立代码审查未取得放行裁决');
  return { status: reviewBlocked || !testOk ? 'blocked' : 'conditional_passed', warnings };
}

async function execReleaseNode(ctx) {
  const { state, run, tracer, receipts } = ctx;
  const testOk = Boolean(state.brownfield?.testResult?.ok);
  const rtm = await buildBrownfieldRtm(state, testOk);
  const psp = buildBrownfieldPsp(state, run, tracer, receipts, testOk);
  run.rtm = rtm;
  run.psp = psp;
  tracer.registerArtifact({ nodeId: 'release', name: 'rtm-matrix.md', title: '端到端 RTM 需求追踪矩阵', stageId: 'export', kind: 'markdown', content: rtm.markdown });
  tracer.registerArtifact({ nodeId: 'release', name: 'psp-postmortem.md', title: 'PSP 过程度量与复盘报告', stageId: 'export', kind: 'markdown', content: psp.markdown });
  run.releaseGate = buildBrownfieldReleaseGate(state, testOk);
  const { warnings, status } = run.releaseGate;
  const blocked = status === 'blocked';
  const summary = blocked
    ? `存量仓库交付已阻塞：${warnings.join('；')}。`
    : `候选分支 ${run.gitBranch || ''} 已就绪，可有条件交付：${warnings.join('；')}。`;
  tracer.log('release', 'warn', 'release_gate', summary);
  tracer.finishNode('release', { status: blocked ? 'failed' : 'passed', summary });
}

function execIntakeNode(ctx) {
  const { tracer, requirements, run } = ctx;
  tracer.registerArtifact({ nodeId: 'intake', name: 'requirements.md', title: '原始增量需求快照', stageId: 'intake', kind: 'markdown', content: requirements });
  tracer.finishNode('intake', { summary: `已锁定增量需求与基线提交 ${String(run.baseCommitSha || '').slice(0, 10)}。` });
}

function execApiTestNode(ctx) {
  const { tracer, state } = ctx;
  const testResult = state.brownfield?.testResult || { ok: false, exitCode: 1, command: 'npm test', stdout: '', stderr: '未执行编码阶段' };
  const logContent = `$ ${testResult.command}\nexitCode=${testResult.exitCode} (${testResult.durationMs || 0}ms)\n\n${testResult.stdout || ''}\n${testResult.stderr || ''}`.trim();
  tracer.registerArtifact({
    nodeId: 'api_test', name: 'brownfield-test.log', title: '目标仓库自有测试执行日志', stageId: 'export', kind: 'log',
    content: logContent,
  });
  if (!testResult.ok) {
    tracer.finishNode('api_test', { status: 'failed', summary: `目标仓库测试命令失败（exit ${testResult.exitCode}）` });
    throw new Error(`目标仓库测试失败（exit ${testResult.exitCode}）`);
  }
  const counts = testResult.parsedCounts;
  const summary = counts
    ? `${counts.passed} 通过 / ${counts.failed} 失败 / ${counts.skipped} 跳过`
    : '用例计数未知，仅确认退出码为 0';
  tracer.finishNode('api_test', { summary: `目标仓库测试命令（${testResult.command}）执行结束：${summary}。` });
}

function execE2eTestNode({ tracer }) {
  tracer.finishNode('e2e_test', {
    status: 'skipped',
    summary: '存量仓库模式未配置浏览器 E2E 执行器，已跳过端到端验收（未验证）。',
  });
}

async function execCustomNode(nodeId, cfg, ctx) {
  const { tracer, run, store, runId } = ctx;
  if (cfg.kind === 'checkpoint' && run.worktreePath) {
    const cpRes = await createCheckpoint({ worktreePath: run.worktreePath, runId, nodeId, message: `chore(${runId}): custom checkpoint ${nodeId}` });
    store.recordCheckpoint?.(runId, { nodeId, label: cfg.title, gitCommitSha: cpRes.commitSha, gitTag: cpRes.gitTag });
  }
  tracer.finishNode(nodeId, { summary: `自定义节点「${cfg.title}」执行完成。` });
}

const BROWNFIELD_NODE_HANDLERS = {
  intake: execIntakeNode,
  meeting: execMeetingNode,
  spec: execSpecNode,
  planning: execPlanningNode,
  design_review: execDesignReviewNode,
  coding: execCodingNode,
  api_test: execApiTestNode,
  e2e_test: execE2eTestNode,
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
