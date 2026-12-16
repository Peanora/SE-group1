import { createHash } from 'node:crypto';
import { currentConcern } from '../review/concerns.mjs';
import { identifiesHttpCase } from '../review/decision.mjs';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// A prior observation is sufficient to ask Verification to investigate.
// It is never sufficient to waive a failure, change a script or approve work.
function challengedCase(issue, failure, http) {
  const cases = http.cases ?? [];
  const matches = cases.filter(c => c.name === failure.name);
  return matches.length === 1 && !matches[0].skipped && !matches[0].passed &&
    (identifiesHttpCase(issue, failure.name, cases) ||
      (issue.caseName === failure.name && issue.category === 'verification_gap' && issue.confirmations?.length));
}

export function partitionHttp(acceptance) {
  const { scripts, review } = acceptance;
  const http = acceptance.execution?.http ?? {};
  const history = (scripts?.reviewGaps ?? []).filter(g => currentConcern(scripts, g));
  const current = review?.complete === true ? review.blockingVerificationGaps ?? [] : [];
  const app = [], disputed = [];
  for (const f of http.failures ?? []) {
    const pending = [...history, ...current].some(g => challengedCase(g, f, http));
    if (pending) disputed.push(f.name);
    else app.push(f);
  }
  return { app, disputed };
}

export function actionableDefects(acceptance, disputed) {
  return (acceptance.review?.blockingCodeDefects ?? []).flatMap(issue => {
    if (issue.seatId !== 'platform_guard' || issue.key !== 'prior_contract_regression' || !disputed.length) return [issue];
    const kept = (issue.regressionTests ?? []).filter(ref => !disputed.includes(ref.name));
    if (!kept.length) return [];
    const detail = 'Preserve these verified contracts and reproduce the actual failures: ' + kept.map(ref => ref.name).join(', ');
    return [{ ...issue, regressionTests: kept, detail, symptom: detail }];
  });
}

export function disputeNotice(disputed) {
  return disputed.length ? { disputedHttp: disputed, disposition:
    'Independent Verification must settle disputedHttp against the approved requirements on the frozen candidate. Do not introduce an error or change the API to reproduce a disputed assertion.' } : {};
}

function assessment(acceptance, stalled, canRetry) {
  if (acceptance.reviewIncomplete || acceptance.review?.complete === false)
    return ['hold_review', '独立评审证据不全，保留候选和验收脚本'];
  if (acceptance.stalled || acceptance.routing === 'stalled')
    return ['hold_tests', '验收修订没有收敛，保留候选和失败用例'];
  if (stalled) return ['stop_repeated', '同一阻塞再次出现且无进展，停止重复修改'];
  const { disputed } = partitionHttp(acceptance);
  const gaps = acceptance.review?.blockingVerificationGaps ?? [];
  if (disputed.length && !actionableDefects(acceptance, disputed).length)
    return ['hold_dispute', '旧断言与需求有争议，复核未能归因，冻结代码与用例'];
  if (!canRetry) return ['hold_budget', '开发轮次已用完，保留未解决的问题和复现证据'];
  if (disputed.length || gaps.length)
    return ['split', '开发只修业务缺陷，争议用例交给独立验收在新提交上重放'];
  return ['repair_code', '根据实测失败和评审定位修复源码，重放原验收套件'];
}

export function recoveryDecision(ctx, acceptance, signature, totalPassed) {
  const again = ctx.lastDefectSig === signature && !(totalPassed > ctx.lastAcceptancePassed);
  const canRetry = ctx.attemptNumber < ctx.limits.maxCodeAttempts;
  const [action, reason] = assessment(acceptance, again, canRetry);
  return { action, reason, signature: digest(signature), totalPassed,
    disputed: partitionHttp(acceptance).disputed.length };
}

export function recordDecision(ctx, nodeId, decision, version) {
  const row = { ...decision, round: ctx.attemptNumber || 1, nodeId,
    candidate: version?.candidateCommit ?? null, source: version?.sourceHash ?? null };
  ctx.recoveries ??= [];
  ctx.recoveries.push(row);
  ctx.tracer.log(nodeId, 'warn', 'recovery_decision', row.reason, JSON.stringify(row));
  return row;
}

// A fresh agent is useful only if there is an actionable draft. A repeated
// identical failure on unchanged files is not progress.
export function planDraftRecovery(ctx, coding, eligible) {
  const source = ctx.codingDraft?.sourceHash;
  const signature = digest([source, coding.error, coding.staticBlockers]);
  const repeated = ctx.recoveries?.some(r => r.nodeId === 'coding' && r.signature === signature);
  if (!eligible || repeated) return {
    signature, action: 'hold_draft', reason: repeated ? '相同草稿再次失败，停止重复调用' : '保存失败证据，不自动重试未完成的开发步骤',
  };
  return { signature, action: 'repair_draft', reason: coding.staticBlockers?.length
    ? '按静态检查的文件和行号修复草稿，重新执行所有检查'
    : '保留最新文件和失败步骤，清理旧对话后继续自检' };
}
