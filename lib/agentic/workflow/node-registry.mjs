import { HttpError } from '../../core/documents.mjs';

/**
 * Single Source of Truth for built-in Taskflow pipeline node metadata,
 * ordering constraints, mode requirements, and release prerequisite checks.
 */
export const PIPELINE_NODE_SPECS = Object.freeze([
  Object.freeze({
    id: 'intake',
    title: '需求录入',
    agentRole: '用户输入基线',
    mode: 'platform_gate',
    phase: 'pre_coding',
    requiredModes: Object.freeze(['greenfield', 'brownfield']),
    mustFollow: Object.freeze([]),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['requirements', 'reqHash']),
  }),
  Object.freeze({
    id: 'meeting',
    title: '多角色需求会议',
    agentRole: '产品 / 架构 / 测试三席 + 主持人',
    mode: 'multi_agent_parallel',
    phase: 'pre_coding',
    requiredModes: Object.freeze([]),
    mustFollow: Object.freeze(['intake']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['meetingResult', 'prd']),
  }),
  Object.freeze({
    id: 'spec',
    title: '设计规格生成',
    agentRole: '需求规格 Agent',
    mode: 'single_agent',
    phase: 'pre_coding',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['intake']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['specResult', 'spec']),
  }),
  Object.freeze({
    id: 'planning',
    title: 'PM 任务编排',
    agentRole: 'PM / 架构师 Agent',
    mode: 'single_agent',
    phase: 'pre_coding',
    requiredModes: Object.freeze([]),
    mustFollow: Object.freeze(['intake']),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['spec']) }),
    outputs: Object.freeze(['taskPlan', 'planSchedule']),
  }),
  Object.freeze({
    id: 'design_review',
    title: '前置设计评审',
    agentRole: '设计评审 / 测试计划 / 风险管理 Agent',
    mode: 'single_agent',
    phase: 'pre_coding',
    requiredModes: Object.freeze([]),
    mustFollow: Object.freeze(['intake']),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['spec']) }),
    outputs: Object.freeze(['designReview', 'testPlan', 'riskRegister']),
  }),
  Object.freeze({
    id: 'coding',
    title: '编码与单元自测',
    agentRole: '受控工具循环 Coding Agent',
    mode: 'single_agent',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield', 'brownfield']),
    mustFollow: Object.freeze(['intake']),
    mustFollowByMode: Object.freeze({ greenfield: Object.freeze(['spec']) }),
    outputs: Object.freeze(['candidateCommit', 'files']),
  }),
  Object.freeze({
    id: 'api_test',
    title: '自动化接口测试',
    agentRole: '独立测试 Agent + 平台沙盒',
    mode: 'single_agent',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['httpExecution']),
  }),
  Object.freeze({
    id: 'e2e_test',
    title: '端到端集成验收',
    agentRole: '真实 Edge 桌面 E2E 引擎',
    mode: 'platform_gate',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['browserExecution']),
  }),
  Object.freeze({
    id: 'review',
    title: '独立代码审查',
    agentRole: '代码与验收审查 Agent',
    mode: 'single_agent',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['reviewResult']),
  }),
  Object.freeze({
    id: 'release',
    title: 'ZIP 封存与冷启复验',
    agentRole: '平台受控交付门禁',
    mode: 'platform_gate',
    phase: 'execution',
    requiredModes: Object.freeze(['greenfield', 'brownfield']),
    mustFollow: Object.freeze(['coding']),
    mustFollowByMode: Object.freeze({}),
    outputs: Object.freeze(['delivery', 'rtm', 'integrationReport', 'psp', 'deliverySummary']),
  }),
]);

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
    e2eEnabled: isNodeEnabledInGraph(graph, 'e2e_test', false),
    reviewEnabled: isNodeEnabledInGraph(graph, 'review', true),
    designReviewEnabled: isNodeEnabledInGraph(graph, 'design_review', false),
  };
}

function checkBrownfieldDesignAndCoding(run, traces, checks, blockers) {
  if (checks.designReviewEnabled && traces.design_review?.status !== 'passed') {
    blockers.push('前置设计评审（design_review）未通过，不能放行发布。');
  }
  const bf = run?.brownfieldState?.brownfield ?? null;
  if (traces.coding?.status !== 'passed' || !bf) {
    blockers.push('编码节点（coding）尚未成功产出候选变更，不能放行发布。');
  } else if (bf.ok === false && checks.apiTestEnabled) {
    blockers.push(`候选变更未通过仓库测试（exit ${bf.testResult?.exitCode ?? 1}），不能放行发布。`);
  }
}

function isBrownfieldReviewPassed(run, traces) {
  if (traces.review?.status !== 'passed') return false;
  const review = run?.brownfieldState?.review ?? null;
  if (!review) return true;
  return review.complete !== false && review.verdict === 'pass' && (review.openBlockingIssues ?? 0) === 0;
}

function checkBrownfieldApiTest(run, traces, enabled, blockers) {
  if (!enabled) return;
  const testResult = run?.brownfieldState?.brownfield?.testResult ?? null;
  const status = traces.api_test?.status ?? 'missing';
  if (status !== 'passed' || testResult?.ok !== true) {
    blockers.push(`仓库测试节点（api_test）未通过（status=${status}，exitCode=${testResult?.exitCode ?? 'unknown'}）。`);
  }
}

function checkBrownfieldVerification(run, traces, checks, blockers) {
  checkBrownfieldApiTest(run, traces, checks.apiTestEnabled, blockers);
  if (checks.e2eEnabled && traces.e2e_test?.status !== 'passed') {
    blockers.push(`端到端验收节点（e2e_test）未通过（status=${traces.e2e_test?.status ?? 'missing'}）。`);
  }
  if (checks.reviewEnabled && !isBrownfieldReviewPassed(run, traces)) {
    blockers.push(`独立代码审查节点（review）尚未通过（status=${traces.review?.status ?? 'missing'}）。`);
  }
}

function checkBrownfieldRollbackAndRelease(run, traces, requireCompletedRelease, blockers) {
  const rollbackAt = run?.lastRollback?.at ? Date.parse(run.lastRollback.at) : null;
  const testFinishedAt = traces.api_test?.finishedAt ? Date.parse(traces.api_test.finishedAt) : null;
  if (rollbackAt && (!testFinishedAt || testFinishedAt < rollbackAt)) {
    blockers.push('工作区已回滚到历史检查点，旧验收记录已失效，请重新执行测试与审查。');
  }
  if (requireCompletedRelease && traces.release?.status !== 'passed') {
    blockers.push('发布节点（release）尚未通过，不允许合并候选分支。');
  }
}

function evaluateBrownfieldPrerequisites(run, { requireCompletedRelease = false } = {}) {
  const blockers = [];
  const traces = run?.nodeTraces ?? {};
  const checks = collectEnabledBrownfieldChecks(run);
  checkBrownfieldDesignAndCoding(run, traces, checks, blockers);
  checkBrownfieldVerification(run, traces, checks, blockers);
  checkBrownfieldRollbackAndRelease(run, traces, requireCompletedRelease, blockers);
  return { ok: blockers.length === 0, blockers };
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
    if (status && status !== 'passed') blockers.push(message);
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
  if (mode === 'brownfield') return evaluateBrownfieldPrerequisites(run, options);
  return evaluateGreenfieldPrerequisites(run);
}

export function assertReleasePrerequisites(run, options = {}) {
  const result = evaluateReleasePrerequisites(run, options);
  if (!result.ok) {
    throw new HttpError(409, `前置验收条件未满足，拒绝放行：${result.blockers.join(' ')}`);
  }
  return result;
}
