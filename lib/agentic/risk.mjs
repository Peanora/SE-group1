/**
 * D5 风险持续管理：分类、状态流转、概率随返工上调、RE 重算与多时间点快照。
 *
 * 依据：
 * - 7 类：PPT09 第 7 页（产品规模 / 商业影响 / 客户特性 / 过程定义 / 开发环境 / 开发技术 / 人员才干及经验）。
 * - 重新评估时机：分工文档第 250 行（planning、每一轮返工、review 之后）。
 * - RE = P × Impact：PPT09 第 14–15 页。
 *
 * 说明：模块内不生成任何“默认风险”；缺失信息一律留空并给出警告，由调用方决定如何展示。
 */

const round2 = value => Number(Number(value).toFixed(2));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export const RISK_CATEGORIES = Object.freeze([
  { key: 'product_size', label: '产品规模', english: 'Product size' },
  { key: 'business_impact', label: '商业影响', english: 'Business impact' },
  { key: 'customer_characteristics', label: '客户特性', english: 'Customer characteristics' },
  { key: 'process_definition', label: '过程定义', english: 'Process definition' },
  { key: 'development_environment', label: '开发环境', english: 'Development environment' },
  { key: 'technology_to_be_built', label: '开发技术', english: 'Technology to be built' },
  { key: 'staff_size_and_experience', label: '人员才干及经验', english: 'Staff size and experience' },
]);

export const RISK_STATES = Object.freeze(['identified', 'monitoring', 'occurred', 'closed']);
export const RISK_PHASES = Object.freeze(['planning', 'rework', 'review']);

export const UNCLASSIFIED_CATEGORY = 'unclassified';
/** 返工超过该轮次后开始上调“需求理解偏差”的概率（分工文档第 251 行的“超过 2 轮”）。 */
export const REWORK_ESCALATION_THRESHOLD = 2;
/** 每多一轮返工上调的概率值。分工文档与课件均未给出数值，此处为 AI 选定值。 */
export const REWORK_ESCALATION_STEP = 0.15;
export const MAX_PROBABILITY = 0.95;

const STATE_RANK = new Map(RISK_STATES.map((state, index) => [state, index]));

function categoryLookup() {
  const lookup = new Map();
  for (const item of RISK_CATEGORIES) {
    lookup.set(item.key, item.key);
    lookup.set(item.label, item.key);
    lookup.set(item.english.toLowerCase(), item.key);
  }
  return lookup;
}

const CATEGORY_LOOKUP = categoryLookup();

/** 把任意写法（key / 中文名 / 英文名）归一成 7 类之一；识别不了返回 unclassified，不猜。 */
export function normalizeRiskCategory(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return UNCLASSIFIED_CATEGORY;
  return CATEGORY_LOOKUP.get(raw) ?? CATEGORY_LOOKUP.get(raw.toLowerCase()) ?? UNCLASSIFIED_CATEGORY;
}

export function computeRiskExposure(probability, impact) {
  if (!Number.isFinite(probability) || !Number.isFinite(impact)) return null;
  return round2(clamp(probability, 0, 1) * clamp(impact, 1, 5));
}

function normalizeState(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return RISK_STATES.includes(raw) ? raw : 'identified';
}

function toNullableNumber(value, min, max) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? clamp(num, min, max) : null;
}

function normalizeRisk(raw, index) {
  const risk = raw && typeof raw === 'object' ? raw : {};
  const description = String(risk.description ?? '').trim();
  if (!description) return null;
  const probability = toNullableNumber(risk.probability, 0, 1);
  const impact = toNullableNumber(risk.impact, 1, 5);
  const id = String(risk.id ?? '').trim() || `RSK-${String(index + 1).padStart(3, '0')}`;
  return {
    id,
    category: normalizeRiskCategory(risk.category),
    description,
    probability,
    impact,
    exposure: computeRiskExposure(probability, impact),
    state: normalizeState(risk.state),
    mitigation: String(risk.mitigation ?? '').trim(),
    monitoring: String(risk.monitoring ?? '').trim(),
    contingency: String(risk.contingency ?? '').trim(),
    history: Array.isArray(risk.history) ? [...risk.history] : [],
  };
}

/** 只保留能用的风险；不补默认项，空就是空。 */
export function normalizeRisks(risks = []) {
  const list = Array.isArray(risks) ? risks : [];
  return list.map((risk, index) => normalizeRisk(risk, index)).filter(Boolean);
}

/** 状态只能按 识别 → 监控 → 发生 → 关闭 前进，或停在同一状态。 */
export function transitionRiskState(risk, nextState) {
  const target = String(nextState ?? '').trim().toLowerCase();
  if (!STATE_RANK.has(target)) return { risk, ok: false, reason: 'unknown_state' };
  const currentRank = STATE_RANK.get(normalizeState(risk?.state)) ?? 0;
  const nextRank = STATE_RANK.get(target);
  if (nextRank < currentRank) return { risk, ok: false, reason: 'backward_transition' };
  if (nextRank === currentRank) return { risk, ok: true, reason: 'unchanged' };
  return {
    risk: {
      ...risk,
      state: target,
      history: [...(risk.history ?? []), { from: normalizeState(risk.state), to: target, at: null }],
    },
    ok: true,
    reason: 'advanced',
  };
}

function applyRiskEvents(risks, riskEvents) {
  const warnings = [];
  if (!Array.isArray(riskEvents) || !riskEvents.length) return { risks, warnings };
  const byId = new Map(risks.map(risk => [risk.id, risk]));
  for (const event of riskEvents) {
    const riskId = String(event?.riskId ?? '').trim();
    const risk = byId.get(riskId);
    if (!risk) {
      warnings.push(`unknown_risk:${riskId}`);
      continue;
    }
    const result = transitionRiskState(risk, event?.state);
    if (!result.ok) {
      warnings.push(`invalid_transition:${risk.id}:${result.reason}`);
      continue;
    }
    const history = result.risk.history ?? [];
    const last = history.at(-1);
    byId.set(risk.id, {
      ...result.risk,
      history: last ? [...history.slice(0, -1), { ...last, at: event?.at ?? null }] : history,
    });
  }
  return { risks: risks.map(risk => byId.get(risk.id) ?? risk), warnings };
}

function findEscalationTarget(risks, targetRiskId) {
  if (targetRiskId) return risks.find(risk => risk.id === targetRiskId) ?? null;
  return risks.find(risk => (
    (risk.category === 'customer_characteristics' || risk.category === 'process_definition')
    && /需求|理解|规格|范围/u.test(risk.description)
  )) ?? null;
}

/**
 * 返工超过 2 轮后上调“需求理解偏差”的概率；找不到对应风险就只给警告，不新造风险。
 * @returns {{risks: Array, adjustments: Array, warnings: Array}}
 */
export function applyReworkEscalation(risks = [], reworkRounds = 0, { targetRiskId = null } = {}) {
  const rounds = Number.isFinite(Number(reworkRounds)) ? Math.max(0, Math.floor(Number(reworkRounds))) : 0;
  if (rounds <= REWORK_ESCALATION_THRESHOLD) return { risks, adjustments: [], warnings: [] };
  const target = findEscalationTarget(risks, targetRiskId);
  if (!target) return { risks, adjustments: [], warnings: ['no_matching_risk:需求理解偏差'] };
  if (target.probability === null) return { risks, adjustments: [], warnings: [`probability_missing:${target.id}`] };

  const appliedRounds = (Array.isArray(target.history) ? target.history : [])
    .reduce((max, entry) => {
      const matched = typeof entry?.reason === 'string' ? /^rework_rounds:(\d+)$/u.exec(entry.reason) : null;
      return matched ? Math.max(max, Number(matched[1])) : max;
    }, REWORK_ESCALATION_THRESHOLD);
  // 同一轮次重复评估（例如 coding 与 acceptance 都传了相同的返工轮次）不重复上调。
  if (rounds <= appliedRounds) return { risks, adjustments: [], warnings: [] };
  const pendingSteps = rounds - appliedRounds;
  const nextProbability = round2(Math.min(MAX_PROBABILITY, target.probability + pendingSteps * REWORK_ESCALATION_STEP));
  if (nextProbability <= target.probability) return { risks, adjustments: [], warnings: [`probability_capped:${target.id}`] };

  const updated = {
    ...target,
    probability: nextProbability,
    exposure: computeRiskExposure(nextProbability, target.impact),
    history: [...(target.history ?? []), {
      from: target.probability,
      to: nextProbability,
      at: null,
      reason: `rework_rounds:${rounds}`,
    }],
  };
  return {
    risks: risks.map(risk => (risk.id === target.id ? updated : risk)),
    adjustments: [{ riskId: target.id, from: target.probability, to: nextProbability, rounds }],
    warnings: [],
  };
}

function sortByExposure(risks) {
  return [...risks].sort((left, right) => {
    if (left.exposure === null && right.exposure === null) return left.id.localeCompare(right.id);
    if (left.exposure === null) return 1;
    if (right.exposure === null) return -1;
    return right.exposure - left.exposure || left.id.localeCompare(right.id);
  });
}

export function summarizeRiskRegister(risks = []) {
  const byCategory = {};
  const byState = {};
  for (const risk of risks) {
    byCategory[risk.category] = (byCategory[risk.category] ?? 0) + 1;
    byState[risk.state] = (byState[risk.state] ?? 0) + 1;
  }
  return {
    total: risks.length,
    byCategory,
    byState,
    unclassified: byCategory[UNCLASSIFIED_CATEGORY] ?? 0,
    missingProbability: risks.filter(risk => risk.probability === null).length,
    topRiskId: risks[0]?.id ?? null,
  };
}

function buildSnapshot(risks, { phase, at, reworkRounds }) {
  return {
    phase,
    at: at ?? null,
    reworkRounds,
    risks: risks.map(risk => ({
      id: risk.id,
      probability: risk.probability,
      impact: risk.impact,
      exposure: risk.exposure,
      state: risk.state,
    })),
  };
}

/**
 * 在指定时间点（planning / rework / review）重算一次登记册并追加快照。
 * @returns {{phase: string, at: (string|null), reworkRounds: number, risks: Array, adjustments: Array, warnings: Array, summary: Object, snapshots: Array}}
 */
export function evaluateRiskRegister({
  risks = [],
  phase = 'planning',
  at = null,
  reworkRounds = 0,
  riskEvents = [],
  previous = null,
  targetRiskId = null,
} = {}) {
  if (!RISK_PHASES.includes(phase)) throw new Error(`未知的风险评估时间点：${phase}`);
  const normalized = normalizeRisks(risks);
  const events = applyRiskEvents(normalized, riskEvents);
  const escalation = applyReworkEscalation(events.risks, reworkRounds, { targetRiskId });
  const ranked = sortByExposure(escalation.risks);
  const snapshot = buildSnapshot(ranked, { phase, at, reworkRounds: Math.max(0, Math.floor(Number(reworkRounds) || 0)) });
  return {
    phase,
    at: at ?? null,
    reworkRounds: snapshot.reworkRounds,
    risks: ranked,
    adjustments: escalation.adjustments,
    warnings: [...new Set([...events.warnings, ...escalation.warnings])],
    summary: summarizeRiskRegister(ranked),
    snapshots: [...(Array.isArray(previous?.snapshots) ? previous.snapshots : []), snapshot],
  };
}

/**
 * D-6/D-7 接入辅助：按时间点推进登记册，调用方只需要传上一次的结果。
 * 显式传 risks 表示“首次建册”（用设计评审产出的风险）；不传则沿用上一次登记册里的风险，
 * 避免返工轮次把上调过的概率重置回初值。
 */
export function advanceRiskRegister({ previous = null, risks = null, phase, reworkRounds = 0, at = null } = {}) {
  const source = Array.isArray(risks) ? risks : (previous?.risks ?? []);
  return evaluateRiskRegister({ risks: source, phase, reworkRounds, previous, at });
}
