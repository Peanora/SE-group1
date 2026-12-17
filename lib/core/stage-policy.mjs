// Only the admission layer can originate these constraints. A generated plan
// may tighten a gate, but may never override an explicitly selected milestone.
export const STAGE_POLICY_VERSION = 1;
export const START_RULES = Object.freeze(['contract', 'quick', 'verified']);
export const STAGE_LIMITS = Object.freeze({ stages: 16, tasks: 80, developers: 3, paths: 12 });

function invalid(message) {
  throw Object.assign(new Error(message), { status: 422, code: 'INVALID_STAGE_POLICY' });
}

export function stageText(value, label, max = 600, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(value))
    invalid(label + '须为 1 至 ' + max + ' 个有效字符。');
  return value.trim();
}

export function stageOwner(value, optional = false) {
  const person = stageText(value, '执行人', 48, optional);
  if (/^(?:qa|review|reviewer|验收|测试|评审|主管|supervisor)(?:$|[\s_0-9-])/iu.test(person))
    invalid('开发执行人不能使用独立验收、评审或主管席位。');
  return person;
}

export function stagePriority(value) {
  if (![1, 2, 3].includes(value)) invalid('任务优先级只能为 1、2 或 3。');
  return value;
}

export function stageRule(value, allowCustom = false) {
  if (allowCustom && value === 'custom') return value;
  if (value === 'released') invalid('正式交付后的任务应接在主会话的工程节点之后，避免交付依赖自身。');
  if (!START_RULES.includes(value)) invalid('未知的阶段启动条件。');
  return value;
}

function stageOrigin(raw) {
  let origin;
  if (raw.origin != null) {
    const { runId, changeId, commit, digest } = raw.origin;
    if (![runId, changeId, commit, digest].every(s => typeof s === 'string')
      || !/^[a-zA-Z0-9_-]{1,128}$/u.test(runId) || !/^[a-f0-9]{40}$/u.test(commit)
      || !/^[a-f0-9]{64}$/u.test(digest)) invalid('阶段基线引用无效。');
    origin = { runId, changeId: stageText(changeId, '范围变更编号', 80), commit, digest };
  }
  return origin;
}

function normalizeMilestones(raw) {
  const stages = raw.stages ?? [];
  if (!Array.isArray(stages) || stages.length > STAGE_LIMITS.stages) invalid('阶段数量超出可编辑范围。');
  let count = 0;
  const normalized = stages.map((stage, index) => {
    const cards = stage?.tasks ?? [];
    if (!Array.isArray(cards) || (count += cards.length) > STAGE_LIMITS.tasks) invalid('任务卡数量超出范围。');
    const gate = stageRule(stage?.startWhen ?? raw.startWhen ?? 'quick', true);
    return {
      goal: stageText(stage?.goal, '阶段目标'),
      startWhen: index === 0 || (index === 1 && !raw.allowMvpOverlap) ? 'verified' : gate,
      owner: stageOwner(stage.owner, true),
      tasks: cards.map(card => ({
        title: stageText(card?.title, '任务目标', 180),
        owner: stageOwner(card.owner, true),
        priority: stagePriority(card.priority ?? 2),
        startWhen: stageRule(card.startWhen ?? 'quick'),
        after: stageText(card.after, '前置任务标题', 180, true),
      })),
    };
  });
  const titles = normalized.flatMap(s => s.tasks.map(t => t.title));
  if (titles.length !== new Set(titles).size) invalid('手工任务标题须唯一，方便引用依赖。');
  const seen = new Set();
  for (const s of normalized) for (const task of s.tasks) {
    if (task.after && !seen.has(task.after)) invalid('请将前置任务排在「' + task.title + '」之前。');
    seen.add(task.title);
  }
  return normalized;
}

function developerLimit(raw) {
  const maximum = raw.maxDevelopers ?? 2;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > STAGE_LIMITS.developers) invalid('并行开发人数应为 1 至 3。');
  return maximum;
}

function checkFlags(raw) {
  if (raw.failFast != null && typeof raw.failFast !== 'boolean') invalid('首错停止须为布尔值。');
  if (raw.allowMvpOverlap != null && typeof raw.allowMvpOverlap !== 'boolean') invalid('MVP 快检后提前开发须为布尔值。');
  if (raw.adaptiveIntake != null && typeof raw.adaptiveIntake !== 'boolean') invalid('自适应需求分流须为布尔值。');
  if (raw.activeSupervision != null && typeof raw.activeSupervision !== 'boolean') invalid('阶段复盘开关须为布尔值。');
  if (raw.stageDiffReview != null && typeof raw.stageDiffReview !== 'boolean') invalid('阶段增量审查开关须为布尔值。');
}

export function normalizeStagePolicy(raw) {
  if (raw == null || raw === false || raw?.enabled === false) return null;
  if (raw?.enabled !== true || (raw.version != null && raw.version !== STAGE_POLICY_VERSION))
    invalid('请明确启用受支持的分阶段工作流版本。');
  const maximum = developerLimit(raw);
  checkFlags(raw);
  const origin = stageOrigin(raw);
  const normalized = normalizeMilestones(raw);
  return {
    version: STAGE_POLICY_VERSION, enabled: true, maxDevelopers: maximum,
    ...(raw.allowMvpOverlap ? { allowMvpOverlap: true } : {}),
    ...(raw.adaptiveIntake !== undefined ? { adaptiveIntake: raw.adaptiveIntake } : {}),
    ...(raw.activeSupervision ? { activeSupervision: true } : {}),
    ...(raw.stageDiffReview !== undefined ? { stageDiffReview: raw.stageDiffReview } : {}),
    ...(origin ? { origin } : {}),
    failFast: raw.failFast === true, stages: normalized,
    startWhen: stageRule(raw.startWhen ?? 'quick', true),
  };
}
