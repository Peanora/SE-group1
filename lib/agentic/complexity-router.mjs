import { computeProfileBudget } from '../runtime/project-profile.mjs';

export const COMPLEXITY_THRESHOLD = 45;
export const COMPLEXITY_TRACKS = Object.freeze({ simple: 'simple', complex: 'complex' });

const { simple, complex } = COMPLEXITY_TRACKS;
const TRACK_PLANS = {
  [simple]: {
    profileId: 'small-zero-dep', codingMode: 'single_dev_direct',
    enableParallelSubWorkflows: false, useLayeredCoding: false, label: '简单任务 · 单 Dev 精简流',
  },
  [complex]: {
    profileId: 'medium-modular', codingMode: 'multi_dev_parallel',
    enableParallelSubWorkflows: true, useLayeredCoding: true, label: '复杂任务 · 多 Dev 并行复杂流',
  },
};

const ENTITY_SIGNAL = {
  key: 'entity_and_schema', label: '实体与数据结构', maxScore: 20,
  patterns: [
    [12, /多(?:个)?(?:核心)?(?:关联)?实体|跨实体|关联表|外键|多表|[5-9]\s*\+\s*(?:\w+\s+)?entities\b|\d+\s*\+\s*(?:核心)?(?:关联)?实体|\b(?:multi[- ]entity|foreign keys?|relational schema|multiple tables)\b/iu],
    [4, /库存|耗材|订单|\b(?:inventory|orders?)\b/iu],
    [4, /预约|候补|设备|\b(?:reservations?|waitlists?|equipment)\b/iu],
    [4, /审批|工单|课程|成员|项目|\b(?:approvals?|tickets?|courses?|members?|projects?)\b/iu],
    [4, /审计|\baudit (?:logs?|tables?)\b/iu],
  ],
};
const AUTH_SIGNAL = {
  key: 'auth_and_rbac', label: '认证与角色权限', maxScore: 20,
  patterns: [
    [10, /\b(?:rbac|multi[- ]role|role[- ]based)\b|三角色|多角色|权限隔离/iu],
    [4, /管理员|审核员|\b(?:administrators?|reviewers?)\b/iu],
    [4, /登录|鉴权|认证|会话|\b(?:log[ -]?in|auth(?:entication|orization)|sessions?)\b/iu],
    [2, /\b(?:401|403)\b|审计日志|\baudit logs?\b/iu],
  ],
};
const STATE_SIGNAL = {
  key: 'state_machine_and_concurrency', label: '状态机与并发控制', maxScore: 18,
  patterns: [
    [6, /状态机|状态流转|状态跃迁|审批流|\b(?:state machines?|state transitions?|approval workflows?)\b/iu],
    [6, /冲突检测|时段冲突|时间区间重叠|并发|抢占|\b(?:conflict (?:checking|detection)|concurren(?:cy|t)|overlapping time slots)\b/iu],
    [6, /事务|候补|队列|乐观锁|\b(?:transactions?|waitlists?|queues?|(?:optimistic |pessimistic )?locking)\b/iu],
  ],
};
const MODULAR_PROFILE = /\bmedium-modular\b|\bsrc\/modules\//iu;
const MODULAR_ARCHITECTURE = /\bpublic\/components\/|多模块|子模块|组件拆分|模块拆分|\b(?:multi[- ]module|submodules?)\b/iu;
const ITERATION_HEADING = '## 用户增量修改与优化要求（基于上一版交付继续迭代）';
const COUNT_SCORES = [[12, 24], [8, 16], [5, 8], [0, 2]];

export function combineDeliveryRequirements(requirements, iterationFeedback) {
  const base = typeof requirements === 'string' ? requirements.trim() : '';
  const feedback = typeof iterationFeedback === 'string' ? iterationFeedback.trim() : '';
  const suffix = `${ITERATION_HEADING}\n${feedback}`;
  if (!feedback || base.endsWith(suffix)) return base;
  return base ? `${base}\n\n${suffix}` : feedback;
}

function requirementCount(text) {
  const ids = new Set(text.toUpperCase().match(/\bREQ-\d+\b/gu));
  const count = ids.size || (text.match(/^[\t ]*(?:[-*+]|\d+[.)、])[\t ]+\S.*$/gmu) ?? []).length;
  const [, score] = COUNT_SCORES.find(([minimum]) => count >= minimum);
  return {
    key: 'requirement_count', label: '需求条款数', score, maxScore: 24, matched: count > 0,
    evidence: [`${count} 条${ids.size ? '独立 REQ 编号' : '结构化列表条目'}`],
  };
}

function keywordSignal(text, { key, label, maxScore, patterns }) {
  const evidence = [];
  let score = 0;
  for (const [points, pattern] of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    evidence.push(`${match[0]} (+${points})`);
    score += points;
  }
  return { key, label, score: Math.min(score, maxScore), maxScore, matched: evidence.length > 0, evidence };
}

function architectureSignal(text, executionMode) {
  const signal = keywordSignal(text, {
    key: 'architecture_and_volume', label: '架构与文本规模', maxScore: 18,
    patterns: [[12, MODULAR_PROFILE], [6, MODULAR_ARCHITECTURE]],
  });
  const volume = text.length > 1400 ? 6 : text.length > 900 ? 3 : 0;
  const brownfield = executionMode === 'brownfield' ? 6 : 0;
  if (volume) signal.evidence.push(`${text.length} 字符 (+${volume})`);
  if (brownfield) signal.evidence.push('brownfield (+6)');
  signal.score = Math.min(signal.maxScore, signal.score + volume + brownfield);
  signal.matched = signal.evidence.length > 0;
  return signal;
}

function forceComplex(text, count, entity, auth, state) {
  const reasons = [];
  if (MODULAR_PROFILE.test(text)) reasons.push('需求明确指定 medium-modular 或 src/modules/。');
  if (auth.score >= 14 && (entity.score >= 12 || state.score >= 12)) {
    reasons.push('角色权限与关系数据或并发状态约束同时达到复杂阈值。');
  }
  if (count.score === count.maxScore) reasons.push('检测到至少 12 条需求。');
  return reasons;
}

/** @param {unknown} value @returns {'auto'|'simple'|'complex'|null} */
export function normalizeComplexityTrack(value) {
  return value === 'auto' || value === simple || value === complex ? value : null;
}

function selectTrack(assessedTier, requestedTrack, requestedProfile) {
  if (requestedTrack === simple || requestedTrack === complex) {
    return { selectedTier: requestedTrack, mode: requestedTrack === assessedTier ? 'auto_confirmed' : 'manual_override' };
  }
  const profileTier = requestedProfile === 'medium-modular' ? complex : requestedProfile === 'small-zero-dep' ? simple : null;
  return {
    selectedTier: profileTier ?? assessedTier,
    mode: profileTier && profileTier !== assessedTier ? 'manual_override' : 'auto',
  };
}

/** Pure preflight assessment based on requirement text and explicit execution options. */
export function assessTaskComplexity(requirements, {
  executionMode = 'greenfield', iterationFeedback = null, requestedProfile = null,
  requestedTrack = null, workflowTemplate = 'standard',
} = {}) {
  const text = combineDeliveryRequirements(requirements, iterationFeedback);
  const count = requirementCount(text);
  const entity = keywordSignal(text, ENTITY_SIGNAL);
  const auth = keywordSignal(text, AUTH_SIGNAL);
  const state = keywordSignal(text, STATE_SIGNAL);
  const signals = [count, entity, auth, state, architectureSignal(text, executionMode)];
  const score = signals.reduce((sum, signal) => sum + signal.score, 0);
  const forceComplexReasons = forceComplex(text, count, entity, auth, state);
  const assessedTier = score >= COMPLEXITY_THRESHOLD || forceComplexReasons.length ? complex : simple;
  const track = normalizeComplexityTrack(requestedTrack);
  const { selectedTier, mode } = selectTrack(assessedTier, track, requestedProfile);
  const plan = TRACK_PLANS[selectedTier];
  const reasons = [
    `复杂度 ${score}/100，复杂轨道阈值 ${COMPLEXITY_THRESHOLD}，评估为${assessedTier === complex ? '复杂' : '简单'}任务。`,
    ...forceComplexReasons,
    ...signals.filter(signal => signal.matched).map(signal => `${signal.label} ${signal.score}/${signal.maxScore}。`),
  ];
  if (mode === 'manual_override') reasons.push(`已按显式执行配置选择「${plan.label}」。`);
  return {
    score, threshold: COMPLEXITY_THRESHOLD, signals, forceComplexReasons, assessedTier, selectedTier,
    requestedTrack: track, requestedProfile, executionMode, mode, reasons,
    downgradedWarning: assessedTier === complex && selectedTier === simple,
    recommendedProfile: TRACK_PLANS[assessedTier].profileId,
    ...plan,
    budget: computeProfileBudget(plan.profileId),
    nodes: {
      meeting: true, spec: true, planning: true, design_review: workflowTemplate !== 'fast',
      coding: plan.codingMode, api_test: true, e2e_test: true, review: true, release: true,
    },
  };
}

export function deliveryRoutingSnapshot(source) {
  if (!source?.complexityAssessment) return {};
  const { complexityAssessment, executionTrack, codingMode, budgetLimits } = source;
  return { complexityAssessment, executionTrack, codingMode: source.actualCodingMode ?? codingMode, budgetLimits };
}
