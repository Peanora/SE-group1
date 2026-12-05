import { verificationBehaviorScenarios } from './verification-behavior-witnesses.mjs';
import { inspectVerificationBehaviorCoverage } from './verification-behavior-coverage.mjs';

/** Diagnose references even when an unrelated shape error prevented compilation. Read-only. */
export function behaviorRepairDiagnostics(proposal, requirements, { stage } = {}) {
  if (!requirements) return '';
  try {
    const definition = stage === 'browser' ? { steps: [], browser: proposal } : proposal;
    const coverage = inspectVerificationBehaviorCoverage({ requirements,
      scenarios: verificationBehaviorScenarios(definition), mappings: proposal.behaviorMappings });
    return `必验行为引用诊断（不代表清单结构或业务已通过）：${JSON.stringify(coverage)}\n`
      + behaviorRepairReferenceGuide(proposal, coverage, { stage });
  } catch { return ''; }
}

/** Reference-only feedback. Never changes proposed checks, expectations, tags or mappings. */
export function behaviorRepairReferenceGuide(proposal, failure, { stage } = {}) {
  let scenarios;
  try { scenarios = verificationBehaviorScenarios(stage === 'browser' ? { steps: [], browser: proposal } : proposal); } catch { return ''; }
  const inventory = [];
  for (const scenario of scenarios) {
    const entry = { scenarioId: scenario.id, kind: scenario.kind, steps: [] };
    inventory.push(entry);
    for (const [position, step] of scenario.steps.entries()) {
      entry.steps.push({ id: step.id, position, role: step.role, session: step.sessionId, requirementIds: step.requirementIds });
      if (Buffer.byteLength(JSON.stringify(inventory)) > 8000) {
        entry.steps.pop();
        return explanation(failure) + '\n步骤索引（受长度限制，仅列前缀）：' + JSON.stringify(inventory);
      }
    }
  }
  return explanation(failure) + '\n服务端按实际步骤派生的只读索引：' + JSON.stringify(inventory);
}

function explanation(failure) {
  const codes = new Set((failure.issues ?? []).map(issue => issue.code));
  return [
    '按以下索引核对真实引用，不能将索引字段复制到输出。只修正错误所需内容，保留其他有效测试和期望。',
    codes.has('wrong_requirement') && 'wrong_requirement：每条映射引用的所有操作与结果必须实际承接该需求，且步骤requirementIds包含其归属需求。不要只给结果加标签；不要给无关操作加标签。',
    codes.has('shared_assertion') && 'shared_assertion：同一个结果步骤id不能分给两个行为。为每个行为安排独立执行且id不同的结果断言，保留实际控件与准确期望；更新映射，不能仅换映射id或删除行为。',
    (codes.has('same_operation_and_assertion') || codes.has('wrong_step_role')) && '操作与断言角色不可混用：页面初始状态的操作引用之前的 goto；转换、保存等结果引用之前真实的 fill/click。text、visible、value 等结果检查不能放进 operationStepIds。',
    codes.has('assertion_before_operation') && 'assertion_before_operation：单条映射内所有操作必须早于所有断言。需要核对先后多个状态时拆成同一behaviorId的多条映射，各自绑定其前置操作和紧随结果，不要把早期断言与后期操作装在同一条映射。',
  ].filter(Boolean).join('\n');
}
