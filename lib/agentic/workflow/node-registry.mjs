import {isNativeEngine} from '../../core/contracts.mjs';
import { HttpError } from '../../core/documents.mjs';
import { validateBrownfieldTestEvidence } from './brownfield-verification.mjs';
import { independentTestMatches, requiresIndependentTest, supportsNodeExportProbe } from './independent-test.mjs';
import { NODE_CONTRACTS } from './node-evidence.mjs';
import { browserProofMatches } from './browser-supplement.mjs';
import { authorizedOmission, evaluateNodeEvidence } from './evidence-policy.mjs';

/**
 * Single Source of Truth for built-in Taskflow pipeline node metadata,
 * ordering constraints, mode requirements, and release prerequisite checks.
 */
export const PIPELINE_NODE_SPECS = Object.freeze([
  Object.freeze({
    id: 'intake',
    title: '需求录入',
    agentRole: '用户输入基线',
    defaultRole: 'product',
    mode: 'platform_gate',
    phase: 'pre_coding',
    requiredModes: Object.freeze(['greenfield', 'brownfield']),
    mustFollow: Object.freeze([]),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['requirements', 'reqHash']),
  }),
  Object.freeze({
    id: 'meeting',
    title: '多角色需求会议',
    agentRole: '产品 / 架构 / 测试三席 + 主持人',
    defaultRole: 'product',
    mode: 'multi_agent_parallel',
    phase: 'pre_coding',
    requiredModes: Object.freeze([]),
    mustFollow: Object.freeze(['intake']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['meetingResult', 'prd']),
  }),
  Object.freeze({
    id: 'spec',
    title: '设计规格生成',
    agentRole: '需求规格 Agent',
    defaultRole: 'spec',
    mode: 'single_agent',
    phase: 'pre_coding',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['intake']),
    mustFollowIfEnabled: Object.freeze(['meeting']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['specResult', 'spec']),
  }),
  Object.freeze({
    id: 'planning',
    title: 'PM 任务编排',
    agentRole: 'PM / 架构师 Agent',
    defaultRole: 'planning',
    mode: 'single_agent',
    phase: 'pre_coding',
    requiredModes: Object.freeze([]),
    mustFollow: Object.freeze(['intake']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['spec']) }),
    outputs: Object.freeze(['taskPlan', 'planSchedule']),
  }),
  Object.freeze({
    id: 'design_review',
    title: '前置设计评审',
    agentRole: '设计评审 / 测试计划 / 风险管理 Agent',
    defaultRole: 'review',
    mode: 'single_agent',
    phase: 'pre_coding',
    requiredModes: Object.freeze([]),
    mustFollow: Object.freeze(['intake']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['spec']) }),
    outputs: Object.freeze(['designReview', 'testPlan', 'riskRegister']),
  }),
  Object.freeze({
    id: 'coding',
    title: '编码与单元自测',
    agentRole: '受控工具循环 Coding Agent',
    defaultRole: 'coding',
    mode: 'single_agent',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield', 'brownfield']),
    mustFollow: Object.freeze(['intake']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['spec']) }),
    outputs: Object.freeze(['candidateCommit', 'files']),
  }),
  Object.freeze({
    id: 'api_test',
    title: '自动化接口测试',
    agentRole: '独立测试 Agent + 平台沙盒',
    defaultRole: 'testing',
    mode: 'single_agent',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['httpExecution']),
  }),
  Object.freeze({
    id: 'e2e_test',
    title: '端到端集成验收',
    agentRole: '真实 Edge 桌面 E2E 引擎',
    defaultRole: 'testing',
    mode: 'platform_gate',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['api_test']) }),
    outputs: Object.freeze(['browserExecution']),
  }),
  Object.freeze({
    id: 'review',
    title: '独立代码审查',
    agentRole: '代码与验收审查 Agent',
    defaultRole: 'review',
    mode: 'single_agent',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['e2e_test']) }),
    outputs: Object.freeze(['reviewResult']),
  }),
  Object.freeze({
    id: 'release',
    title: 'ZIP 封存与冷启复验',
    agentRole: '平台受控交付门禁',
    defaultRole: 'review',
    mode: 'platform_gate',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield', 'brownfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowIfEnabled: Object.freeze([]),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['review']) }),
    outputs: Object.freeze(['delivery', 'rtm', 'integrationReport', 'psp', 'deliverySummary']),
  }),
].map(spec => Object.freeze({ ...spec, contract: NODE_CONTRACTS[spec.id] })));

export const NODE_SPEC_BY_ID = new Map(PIPELINE_NODE_SPECS.map(spec => [spec.id, spec]));
export const PIPELINE_ORDER = Object.freeze(PIPELINE_NODE_SPECS.map(spec => spec.id));
export const PRE_CODING_NODE_IDS = Object.freeze(PIPELINE_NODE_SPECS.filter(s => s.phase === 'pre_coding').map(s => s.id));
export const EXECUTION_NODE_IDS = Object.freeze(PIPELINE_NODE_SPECS.filter(s => s.phase === 'execution').map(s => s.id));
export const VERIFICATION_NODE_IDS = Object.freeze(['api_test', 'e2e_test', 'review']);

export function getNodeSpec(nodeId) {
  return NODE_SPEC_BY_ID.get(nodeId) ?? null;
}

export function isNodeRequiredInMode(nodeId, executionMode = 'greenfield') {
  const spec = getNodeSpec(nodeId);
  if (!spec) return false;
  return spec.requiredModes.includes(executionMode === 'brownfield' ? 'brownfield' : 'greenfield');
}

export function isNodeEnabledInGraph(graph, nodeId, fallback = true) {
  const nodes = graph?.nodes;
  if (!Array.isArray(nodes) || !nodes.length) return fallback;
  const node = nodes.find(item => item?.id === nodeId);
  if (!node) return false;
  return node.enabled !== false;
}

export function requiredPredecessorsFor(nodeId, executionMode = 'greenfield') {
  const spec = getNodeSpec(nodeId);
  if (!spec) return [];
  const mode = executionMode === 'brownfield' ? 'brownfield' : 'greenfield';
  return [...new Set([...spec.mustFollow, ...(spec.mustFollowByMode[mode] ?? [])])];
}

function collectEnabledBrownfieldChecks(run) {
  const graph = run?.workflowGraph ?? null;
  return {
    apiTestEnabled: isNodeEnabledInGraph(graph, 'api_test', true),
    e2eEnabled: !isNativeEngine(run?.brownfieldState?.repositoryProfile) && isNodeEnabledInGraph(graph, 'e2e_test', false),
    reviewEnabled: isNodeEnabledInGraph(graph, 'review', true),
    designReviewEnabled: isNodeEnabledInGraph(graph, 'design_review', false),
  };
}

function collectBrownfieldUnverifiedWarnings(checks) {
  const warnings = [];
  if (!checks.apiTestEnabled) {
    warnings.push('独立测试节点（api_test）已关闭：本次放行仅基于 coding 阶段同版本实测结果，未经独立 api_test 节点复验。');
  }
  if (!checks.reviewEnabled) {
    warnings.push('独立代码审查节点（review）已关闭：本次变更未经独立代码审查验证。');
  }
  return warnings;
}

function checkBrownfieldDesignAndCoding(run, traces, checks, blockers) {
  if (checks.designReviewEnabled && traces.design_review?.status !== 'passed' && !authorizedOmission(run,'design_review')) {
    blockers.push('前置设计评审（design_review）未通过，不能放行发布。');
  }
  const bf = run?.brownfieldState?.brownfield ?? null;
  if (traces.coding?.status !== 'passed' || !bf) {
    blockers.push('编码节点（coding）尚未成功产出候选变更，不能放行发布。');
    return null;
  }
  const issue=candidateIntegrationIssue(bf);
  if (issue) blockers.push(issue.code+' '+issue.message);
  if (bf.ok === false) {
    blockers.push(`候选变更未通过仓库测试（exit ${bf.testResult?.exitCode ?? 1}），不能放行发布。`);
  }
  return bf;
}

function isReviewVerdictPassing(review) {
  return review.complete !== false
    && review.verdict === 'pass'
    && (review.openBlockingIssues ?? 0) === 0;
}

function checkReviewCommitMatch(review, bf, blockers) {
  const reviewedCommit = review.candidateCommit || '';
  const headCommit = bf?.headCommitSha || '';
  if (reviewedCommit && headCommit && reviewedCommit !== headCommit) {
    blockers.push(`独立代码审查绑定提交（${reviewedCommit.slice(0, 10)}）与当前候选版本（${headCommit.slice(0, 10)}）不一致，请重新执行审查。`);
  }
}

function checkBrownfieldReview(run, traces, bf, blockers) {
  const status = traces.review?.status ?? 'missing';
  const review = run?.brownfieldState?.review ?? null;
  if (status !== 'passed' || !review) {
    blockers.push(`独立代码审查节点（review）尚未通过（status=${status}）。`);
    return;
  }
  if (!isReviewVerdictPassing(review)) {
    blockers.push(`独立代码审查节点（review）尚未通过（verdict=${review.verdict ?? 'unknown'}，阻塞 ${review.openBlockingIssues ?? 0} 项）。`);
    return;
  }
  checkReviewCommitMatch(review, bf, blockers);
}

function appendUniqueBlockers(blockers, items) {
  for (const msg of items) {
    if (!blockers.includes(msg)) blockers.push(msg);
  }
}

function checkApiTestNodeTrace(traces, bf, testResult, blockers) {
  const apiTrace = traces.api_test ?? {};
  const status = apiTrace.status ?? 'missing';
  if (status !== 'passed') {
    blockers.push(`仓库测试节点（api_test）未通过（status=${status}，exitCode=${testResult?.exitCode ?? 'unknown'}）。`);
    return;
  }
  const testedCommit = apiTrace.testCommitSha || '';
  const headCommit = bf?.headCommitSha || '';
  if (testedCommit && headCommit && testedCommit !== headCommit) {
    blockers.push(`仓库测试节点（api_test）绑定版本（${testedCommit.slice(0, 10)}）与当前版本（${headCommit.slice(0, 10)}）不一致，请重新执行测试。`);
  }
}

function requiresMatchedIndependentTest(run, bf, enabled) {
  const state = run?.brownfieldState;
  return Boolean(state?.behaviorPlan)
    || (enabled && requiresIndependentTest(run?.modelSelection, state))
    || Boolean(bf?.independentTestRequired && supportsNodeExportProbe(state));
}

function checkBrownfieldApiTest(run, traces, bf, enabled, options, blockers) {
  if (requiresMatchedIndependentTest(run, bf, enabled) && !independentTestMatches(run.brownfieldState)) {
    blockers.push('当前提交缺少匹配的独立测试对照结果，请重新执行仓库测试。');
  }
  const testResult = bf?.testResult ?? null;
  const evidence = validateBrownfieldTestEvidence(testResult, {
    run,
    bf,
    liveSnapshot: options.liveSnapshot ?? null,
    expectedCommand: options.expectedCommand ?? null,
    currentEnvironment: options.currentEnvironment ?? null,
    candidateStage: options.allowDeferredWindowsDelivery === true,
  });
  appendUniqueBlockers(blockers, evidence.blockers);
  if (enabled) checkApiTestNodeTrace(traces, bf, testResult, blockers);
}

function checkBrownfieldVerification(run, traces, bf, checks, options, blockers) {
  checkBrownfieldApiTest(run, traces, bf, checks.apiTestEnabled, options, blockers);
  if (run.brownfieldState?.browserRequest && !browserProofMatches(run.brownfieldState)) {
    blockers.push('当前提交缺少与冻结用例一致的交互验收结果。');
  }
  if (checks.e2eEnabled && traces.e2e_test?.status !== 'passed') {
    blockers.push(`端到端验收节点（e2e_test）未通过（status=${traces.e2e_test?.status ?? 'missing'}）。`);
  }
  if (checks.reviewEnabled) {
    checkBrownfieldReview(run, traces, bf, blockers);
  }
}

function checkCompletedReleaseGate(traces, bf, blockers) {
  const releaseTrace = traces.release ?? {};
  if (releaseTrace.status !== 'passed') {
    blockers.push('发布节点（release）尚未通过，不允许合并候选分支。');
    return;
  }
  const releasedCommit = releaseTrace.releasedCommitSha || '';
  const headCommit = bf?.headCommitSha || '';
  if (releasedCommit && headCommit && releasedCommit !== headCommit) {
    blockers.push('发布节点（release）绑定提交与当前候选版本不一致，不允许合并候选分支。');
  }
}

function checkBrownfieldRollbackAndRelease(run, traces, bf, checks, requireCompletedRelease, blockers) {
  const rollbackAt = run?.lastRollback?.at ? Date.parse(run.lastRollback.at) : null;
  if (rollbackAt && checks.apiTestEnabled) {
    const testFinishedAt = traces.api_test?.finishedAt ? Date.parse(traces.api_test.finishedAt) : null;
    if (!testFinishedAt || testFinishedAt < rollbackAt) {
      blockers.push('工作区已回滚到历史检查点，旧验收记录已失效，请重新执行测试与审查。');
    }
  }
  if (requireCompletedRelease) {
    checkCompletedReleaseGate(traces, bf, blockers);
  }
}

function evaluateBrownfieldPrerequisites(run, options = {}) {
  const { requireCompletedRelease = false } = options;
  const blockers = [];
  const traces = run?.nodeTraces ?? {};
  const checks = collectEnabledBrownfieldChecks(run);
  const warnings = collectBrownfieldUnverifiedWarnings(checks);
  const bf = checkBrownfieldDesignAndCoding(run, traces, checks, blockers);
  if (bf) {
    checkBrownfieldVerification(run, traces, bf, checks, options, blockers);
    checkBrownfieldRollbackAndRelease(run, traces, bf, checks, requireCompletedRelease, blockers);
  } else if (requireCompletedRelease && traces.release?.status !== 'passed') {
    blockers.push('发布节点（release）尚未通过，不允许合并候选分支。');
  }
  return { ok: blockers.length === 0, blockers, warnings };
}

const GREENFIELD_GATE_LABELS = Object.freeze([
  ['coding', '编码与自检节点（coding）未通过。'],
  ['api_test', '自动化接口测试（api_test）未通过。'],
  ['e2e_test', '端到端验收（e2e_test）未通过。'],
  ['review', '独立代码审查（review）未通过。'],
]);

function evaluateGreenfieldPrerequisites(run) {
  const blockers = [];
  const traces = run?.nodeTraces ?? {};
  for (const [id, message] of GREENFIELD_GATE_LABELS) {
    const status = traces[id]?.status;
    if (status !== 'passed' && !(run?.nodeEvidenceVersion && status === 'skipped')) blockers.push(message);
  }
  const lastAttempt = run?.automaticDelivery?.attempts?.at(-1) ?? null;
  if (lastAttempt && lastAttempt.routing !== 'accepted') {
    blockers.push(`最近一轮验收路由为 ${lastAttempt.routing}，尚未获得审查放行。`);
  }
  return { ok: blockers.length === 0, blockers };
}

/**
 * Pure prerequisite evaluator shared by release retry, release execution, and branch merge.
 */
export function evaluateReleasePrerequisites(run, options = {}) {
  const mode = run?.executionMode ?? run?.workflowGraph?.executionMode ?? 'greenfield';
  const result = mode === 'brownfield' ? evaluateBrownfieldPrerequisites(run, options) : evaluateGreenfieldPrerequisites(run);
  // Historical runs predate receipts. Never infer new proof from an old status.
  if (run?.nodeEvidenceVersion == null && !run?.nodeTraces?.intake?.evidence) return result;
  const evidence = evaluateNodeEvidence(run, PIPELINE_NODE_SPECS, mode, options.requireCompletedRelease);
  appendUniqueBlockers(result.blockers, evidence.blockers);
  return { ...result, ok: !result.blockers.length, warnings: [...(result.warnings ?? []), ...evidence.warnings] };
}

export function assertReleasePrerequisites(run, options = {}) {
  const result = evaluateReleasePrerequisites(run, options);
  if (!result.ok) {
    throw new HttpError(409, `前置验收条件未满足，拒绝放行：${result.blockers.join(' ')}`);
  }
  return result;
}

export function candidateIntegrationIssue(bf) {
  if (bf?.parallelSummary?.conflicts?.length) return {code:'parallel_merge_conflict',message:'并行集成冲突'};
  const row=bf?.milestoneSummaries?.find(item=>item.ok===false || item.milestoneGateStatus==='blocked');
  if (row || bf?.blockedMilestone || bf?.milestoneGateStatus==='blocked')
    return {code:'milestone_blocked',message:'里程碑尚未验收',milestoneId:bf.blockedMilestone || row?.milestoneId || 'milestone'};
  return null;
}
