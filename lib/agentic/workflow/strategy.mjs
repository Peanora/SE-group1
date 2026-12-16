import { assessScopeProfile } from '../spec/scope-profile.mjs';

export const APPROACHES = ['direct', 'modular', 'deliberate'];

function reserved({ adaptive, template, workflowGraph, versionId, repository, customStack, approach }) {
  return adaptive !== true || template !== 'standard' || workflowGraph || versionId || repository || customStack || approach === 'deliberate';
}

function assessment(requirements, profile) {
  const { signals } = profile;
  if (/待确认|待定|尚未决定|说不清|[?？]|\bTBD\b/iu.test(requirements)) return '存在待确认的要求';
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
  if (reason) return { ...base, mode: 'deliberate', intake: 'discussion', reason };
  const direct = profile.tier === 'light' && approach !== 'modular' && !spec?.persistenceRequired &&
    !/持久化|数据库|并发|冲突|事务|sqlite|重启|多页面|跨页/iu.test(requirements);
  return {
    ...base, mode: direct ? 'direct' : 'modular', intake: 'source',
    reason: direct ? '目标集中，单项开发并独立验收' : '接口、界面、集成分步开发，保留独立验收',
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
