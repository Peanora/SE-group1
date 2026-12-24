import { TOPOLOGY_MODES } from '../../core/contracts.mjs';

function hasDisjointWriteBoundaries(tasks) {
  if (!Array.isArray(tasks) || tasks.length < 2) return false;
  const seen = new Set();
  for (const task of tasks) {
    for (const filePath of task.writePaths || []) {
      if (seen.has(filePath)) return false;
      seen.add(filePath);
    }
  }
  return seen.size > 0;
}

function decision(mode, action, maxConcurrency, reason, extra = {}) {
  if (!TOPOLOGY_MODES.includes(mode)) throw new Error(`未知执行拓扑模式：${mode}`);
  return { mode, action, maxConcurrency, reason, ...extra };
}

/**
 * Select the initial execution topology based on project familiarity, coupling,
 * shared contracts, ambiguity, and task write-boundary isolation.
 * @param {any} [input]
 */
export function selectInitialTopology(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const maxDevelopers = Number(input.maxDevelopers || 3);

  if (input.irreversibleDecision || input.highAmbiguity) {
    return decision('roundtable_review', 'run_roundtable', 1, '存在高歧义或不可逆架构/安全决策，先多角色评审收敛');
  }
  if (input.isUnfamiliarRepo) {
    return decision('parallel_recon', 'run_readonly_recon', Math.min(3, maxDevelopers), '陌生或大型仓库先由多角度只读摸底，再确定开发分工');
  }
  if (input.coupledBugFix || tasks.length <= 1) {
    return decision('single_agent', 'assign_single_worker', 1, '改动范围集中或强耦合故障修复，单人串行更省成本且避免冲突');
  }
  if (input.hasSharedContracts && !input.contractsFrozen) {
    return decision('contract_first', 'freeze_public_contracts', 1, '存在跨端/跨模块公共契约，先冻结并编译校验契约再放开并行');
  }
  if (hasDisjointWriteBoundaries(tasks)) {
    const width = Math.max(2, Math.min(maxDevelopers, tasks.length));
    return decision('parallel_worktree', 'dispatch_parallel_worktrees', width, '模块边界清晰且写入路径互不重叠，按隔离工作树并行开发');
  }
  return decision('single_agent', 'assign_single_worker', 1, '任务存在共享写路径，优先单人串行避免合并冲突');
}

function isBudgetExhausted(budget) {
  if (!budget || typeof budget !== 'object') return false;
  if (Number.isFinite(budget.remainingCalls) && budget.remainingCalls <= 0) return true;
  if (Number.isFinite(budget.remainingRatio) && budget.remainingRatio <= 0.05) return true;
  return false;
}

function classifyFailureRootCause(event, metrics) {
  if (event && event.kind === 'stage_scoped_assertion_conflict') return 'stale_assertion';
  if (event && event.kind === 'environment_error') return 'environment';
  if (event && event.kind === 'merge_conflict') return 'coupling_conflict';
  if (metrics && Number(metrics.sameFailureCount || 0) >= 2) return 'repeated_defect';
  if (metrics && Number(metrics.verificationFailures || 0) >= 3) return 'systemic_failure';
  return 'code_defect';
}

function handleEventTransition(currentMode, event, maxDevelopers) {
  const kind = event ? event.kind : '';
  if (kind === 'merge_conflict') {
    return decision('serial_conflict_recovery', 'serialize_conflicting_tasks', 1, '多人并行出现合并冲突，将冲突范围转为串行并合并高耦合任务');
  }
  if (kind === 'stage_scoped_assertion_conflict') {
    return decision(currentMode, 'adjudicate_stale_assertion', 1, '检测到阶段性旧测试与新需求冲突，路由独立测试裁决而非召回开发者');
  }
  if (kind === 'contract_changed') {
    return decision('contract_first', 'hold_downstream_consumers', 1, '上游公共契约变更，暂停下游消费者并重新冻结契约');
  }
  if (kind === 'contract_frozen') {
    return decision('parallel_worktree', 'unlock_parallel_workers', Math.max(2, maxDevelopers), '公共契约已编译校验并冻结，解锁下游并行工作树');
  }
  if (kind === 'task_stalled') {
    return decision('diagnostic_assist', 'split_or_reassign_task', 1, '单任务停滞或超时，拆分任务或改派负责人');
  }
  return null;
}

/**
 * Dynamically recompute topology mid-run with cost/stop-loss economics
 * and root-cause-driven supervisor actions.
 * @param {any} [input]
 */
export function recomputeRuntimeTopology(input = {}) {
  const {
    currentMode = 'single_agent',
    event = null,
    metrics = {},
    budget = null,
    maxDevelopers = 2,
  } = input;

  if (isBudgetExhausted(budget)) {
    return decision(currentMode, 'circuit_break_pause', 0, '触发单阶段/单任务预算止损熔断，保留现场交由人工决策', {
      rootCause: 'budget_exhausted',
      circuitBroken: true,
    });
  }

  const rootCause = classifyFailureRootCause(event, metrics);
  const directEvent = handleEventTransition(currentMode, event, maxDevelopers);
  if (directEvent) return { ...directEvent, rootCause, circuitBroken: false };

  if (Number(metrics.verificationFailures || 0) >= 3) {
    return {
      ...decision('roundtable_review', 'escalate_roundtable', 1, '多次独立验收失败，升级多角色联合诊断而非继续盲目重试'),
      rootCause,
      circuitBroken: false,
    };
  }
  if (Number(metrics.sameFailureCount || 0) >= 2) {
    return {
      ...decision('diagnostic_assist', 'add_readonly_diagnostician', 1, '同一错误连续两次未解决，增派只读诊断人员定位根因'),
      rootCause,
      circuitBroken: false,
    };
  }
  return {
    ...decision(currentMode, 'continue', maxDevelopers, '当前执行状态正常，维持既有拓扑'),
    rootCause,
    circuitBroken: false,
  };
}

/** @param {{sameFailureCount:number,attribution:string,maxSameFailureRounds?:number,recovery?:any,directorDecided?:boolean,candidateCommitUnchanged?:boolean}} input */
export function evaluateReworkCircuitBreaker({sameFailureCount, attribution, maxSameFailureRounds=2, candidateCommitUnchanged=false}) {
  if (attribution === 'platform_harness_gap' && sameFailureCount >= 2)
    return {shouldBreak:true,action:'escalate_harness_gap',attribution,reason:'平台验收环境故障重复出现，停止派工并检查验证入口'};
  if (sameFailureCount >= 3 || (candidateCommitUnchanged && sameFailureCount >= maxSameFailureRounds))
    return {shouldBreak:true,action:'circuit_break_repeated_failure',attribution,reason:'相同故障重复出现，停止自动返工'};
  return {shouldBreak:false,action:'continue',attribution};
}
