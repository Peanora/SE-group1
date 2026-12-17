import { assessScopeProfile } from '../spec/scope-profile.mjs';

export const APPROACHES = ['direct', 'modular', 'deliberate'];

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
  return chooseStrategy({
    adaptive: options.adaptive, approach: options.approach, template,
    requirements: options.requirements, versionId: options.workflowVersionId,
    workflowGraph: options.workflowGraph, repository: Boolean(options.parentRunId || options.initialFiles?.length || options.iterationFeedback),
    customStack: !stack.isLegacyNodeWeb,
  });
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
