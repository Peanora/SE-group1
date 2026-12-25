import { assessScopeProfile } from '../spec/scope-profile.mjs';

export const APPROACHES = ['direct', 'modular', 'deliberate'];
export const PREPARATION_MODES = Object.freeze(['efficient', 'deliberate', 'legacy']);

const EXPLICIT_DISPUTE_RE = /需求冲突|重大争议|需求矛盾|conflicting requirements|unresolved dispute/iu;
const AMBIGUITY_RE = /待确认|待定|尚未决定|说不清|[?？](?=\s|$)|\bTBD\b/iu;

export function normalizePreparationMode(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PREPARATION_MODES.includes(mode) ? mode : null;
}

/**
 * Resolve how heavy the pre-coding preparation ceremony should be.
 * Keeps locked workflows and direct legacy API tests untouched while
 * defaulting modern adaptive / UI launches to `efficient`.
 */
export function resolvePreparationMode(options = {}) {
  const explicit = normalizePreparationMode(options.preparationMode);
  if (explicit) return explicit;
  if (options.approach === 'deliberate' || options.workflowGraph?.meetingMode === 'discussion') return 'deliberate';
  if (options.workflowVersionId || options.workflowGraph) return 'legacy';
  if (options.adaptive === false) return 'legacy';
  if (options.adaptive === true) return 'efficient';
  return 'legacy';
}

/**
 * Decouple business complexity from requirement ambiguity when `efficient`
 * preparation is active: clear specs (even complex multi-role/accounting ones)
 * register directly from source (0 calls); genuinely ambiguous inputs use a
 * single `compact_kickoff` call; only explicit disputes/deliberate run full 10-call debate.
 */
export function resolveEfficientMeetingPlan(requirements = '', options = {}) {
  const text = String(requirements || '').trim();
  if (options.approach === 'deliberate' || EXPLICIT_DISPUTE_RE.test(text)) {
    return {
      mode: 'discussion',
      reason: '存在显式需求冲突或用户指定深度讨论，启动完整三席需求会议',
    };
  }
  const compactLen = text.replace(/\s+/gu, '').length;
  if (AMBIGUITY_RE.test(text) || compactLen < 12) {
    return {
      mode: 'compact_kickoff',
      reason: '需求存在待确认项或描述较简略，采用单次综合收敛会议（1 次调用）梳理基线与 Open Issues',
    };
  }
  return {
    mode: 'source',
    reason: '高效准备模式：业务规则已在原文中明确给出，按原文直接登记需求基线（0 次会议调用），把模型额度留给规格、规划、编码与验收',
  };
}

function reserved({ adaptive, template, workflowGraph, versionId, repository, customStack, approach }) {
  return adaptive !== true || template !== 'standard' || workflowGraph || versionId || repository || customStack || approach === 'deliberate';
}

function assessment(requirements, profile) {
  const { signals } = profile;
  if (/待确认|待定|尚未决定|说不清|[?？](?=\s|$)|\bTBD\b/iu.test(requirements)) return '存在待确认的要求';
  if (/多人(?:录入|编辑|协作)|多用户|多角色|读写分离|多端协作|并发编辑|multi[- ]user/iu.test(requirements)) return '需要确认多人协作与数据边界';
  if (/支付|退款|转账|多租户|隐私|个人信息|权限隔离|跨服务|多服务|微服务|密钥|加密|医疗|第三方认证|\b(?:rbac|sso|payments?|refunds?|multi.tenant|microservices?)\b/iu.test(requirements)) return '涉及敏感操作、隔离或外部服务';
  if (profile.tier === 'complex' || signals.hasMultiModule || signals.hasAuthOrRoles) return '涉及多模块或角色边界';
  if (signals.compactLen > 2600 || signals.compactLen < 3) return '需要先明确范围与依赖';
}

// An agent recommendation is advisory. The controller makes the decision on
// the confirmed source and never modifies a locked graph or an approval.
export function chooseStrategy({ requirements = '', template = 'standard', approach, spec, ...options }) {
  const profile = assessScopeProfile({ requirements, spec });
  const base = { tier: profile.tier, approach: APPROACHES.includes(approach) ? approach : 'auto' };
  if (reserved({ ...options, approach, template })) return {
    ...base, mode: 'configured', intake: 'configured', reason: '按所选流程执行',
  };
  const reason = assessment(requirements, profile);
  if (reason) {
    const focused = approach !== 'deliberate' && profile.tier !== 'complex';
    return {
      ...base, mode: 'deliberate',
      intake: focused ? 'focused_roundtable' : 'discussion',
      reason: focused ? `存在关键分歧或边界风险（${reason}），启动聚焦议题短圆桌讨论` : reason,
    };
  }
  const direct = profile.tier === 'light' && approach !== 'modular' && !spec?.persistenceRequired &&
    !/持久化|数据库|并发|冲突|事务|sqlite|重启|多页面|跨页/iu.test(requirements);
  return {
    ...base, mode: direct ? 'direct' : 'modular', intake: 'source',
    reason: direct ? '需求目标集中清晰，按原文基线直接开发并独立验收' : '需求边界清晰自洽，跳过固定三席会议，按原文基线分阶段开发并独立验收',
  };
}

export function deliveryStrategy(options, stack, template) {
  const preset = options.workflowPreset ?? options.workflowGraph?.workflowPreset ?? null;
  if (preset === 'single_dev_mvp' || options.universalRouter === true) {
    return chooseUniversalStrategy({
      workflowPreset: preset,
      workflowGraph: options.workflowGraph,
      versionId: options.workflowVersionId,
      requirements: options.requirements,
      approach: options.approach,
      isRepository: Boolean(options.parentRunId || options.initialFiles?.length || options.iterationFeedback),
      manifest: options.projectManifest ?? null,
    });
  }
  return chooseStrategy({
    adaptive: options.adaptive, approach: options.approach, template,
    requirements: options.requirements, versionId: options.workflowVersionId,
    workflowGraph: options.workflowGraph, repository: Boolean(options.parentRunId || options.initialFiles?.length || options.iterationFeedback),
    customStack: !stack.isLegacyNodeWeb,
  });
}

function universalDeliberateResult(profile, approach, reason, needsRecon) {
  const focused = approach !== 'deliberate' && profile.tier !== 'complex';
  return {
    tier: profile.tier,
    approach,
    mode: 'deliberate',
    intake: focused ? 'focused_roundtable' : 'discussion',
    reason: reason || '按要求进入完整多角色讨论',
    needsRecon,
  };
}

function universalExecutionReason(isRepository, smallChange) {
  if (isRepository) return '存量仓库按摸底清单进入自适应分阶段开发与防回归验证';
  return smallChange ? '需求集中清晰，单人直做并独立验收' : '按模块与契约边界分阶段并行开发';
}

function isSmallDirectScope(profile, input) {
  if (profile.tier !== 'light') return false;
  if (input.spec && input.spec.persistenceRequired) return false;
  return !(input.manifest && input.manifest.archetype === 'web-fullstack');
}

/**
 * Universal entry strategy router supporting greenfield, brownfield repositories,
 * and arbitrary multi-stack manifests without short-circuiting to rigid templates.
 * @param {any} [input]
 */
export function chooseUniversalStrategy(input = {}) {
  const requirements = input.requirements || '';
  const isRepository = Boolean(input.isRepository);
  const needsRecon = isRepository && !input.manifest;
  const profile = assessScopeProfile({ requirements, spec: input.spec || null });
  if (input.workflowPreset === 'single_dev_mvp' && !input.versionId) {
    return {
      tier: profile.tier,
      approach: 'direct',
      mode: 'direct',
      intake: isRepository ? 'repository_onboard' : 'source',
      needsRecon,
      reason: '单 Dev MVP 极简模式：直达实现与独立验收，跳过重仪式前置流程',
    };
  }
  if (input.workflowGraph || input.versionId) {
    return { mode: 'configured', intake: 'configured', tier: 'medium', reason: '沿用已锁定的自定义工作流版本' };
  }
  const approach = input.approach || 'auto';
  const reason = assessment(requirements, profile);
  if (approach === 'deliberate' || reason) {
    return universalDeliberateResult(profile, approach, reason, needsRecon);
  }
  const smallChange = isSmallDirectScope(profile, input);
  return {
    tier: profile.tier,
    approach,
    mode: smallChange ? 'direct' : 'modular',
    intake: isRepository ? 'repository_onboard' : 'source',
    needsRecon,
    reason: universalExecutionReason(isRepository, smallChange),
  };
}

// A saved choice describes an existing plan. It must never enable adaptive
// execution, weaken an explicit setting or follow a different source.
export function resumeStrategy(current, snapshot, intakeHash) {
  if (current.intake !== 'source' || !snapshot?.taskPlan || snapshot.intakeHash !== intakeHash) return current;
  const saved = snapshot.strategy;
  if (!saved && snapshot.designRevision) return { ...current, mode: 'deliberate', reason: '已根据设计评审修订任务计划' };
  if (saved?.intake !== current.intake || saved.approach !== current.approach || !APPROACHES.includes(saved.mode)) return current;
  if (current.mode === 'modular' && saved.mode === 'direct') return current;
  return { ...current, mode: saved.mode, tier: saved.tier, reason: saved.reason };
}
