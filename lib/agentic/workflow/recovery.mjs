import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { safeTrace } from '../diagnostics.mjs';
import { createBlockerLedgerEntry } from '../../core/contracts.mjs';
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

function assertionAnchor(failure, suite, cases) {
  let message = safeTrace(failure.message).replace(/\s+/gu, ' ').trim().slice(0, 160);
  if (suite !== 'http') return message;
  // A different wrong response to the same assertion is not proof of progress.
  // Preserve the expected value and the operation where the failure occurred.
  message = message
    .replace(/^(Expected values to be strictly equal:\s*)[1-5]\d\d\s*!==\s*([1-5]\d\d)$/u, '$1<status> !== $2')
    .replace(/返回 HTTP [1-5]\d\d，预期/gu, '返回 HTTP <status>，预期');
  const step = cases?.find(c => c.name === failure.name)?.requestLog?.at(-1);
  if (!step) return message;
  return [step.phase, step.stepIndex, step.method, step.path?.split('?')[0], message];
}

export function normalizedFailureLabels(acceptance) {
  const execution = acceptance?.execution;
  const labels = [];
  for (const suite of ['http', 'browserSuite', 'contractSuite']) {
    for (const failure of execution?.[suite]?.failures ?? []) {
      const name = safeTrace(failure.name || failure.title || 'unknown').trim();
      const assertion = assertionAnchor(failure, suite, execution[suite].cases);
      // Do not copy response bodies or authorization values into checkpoint keys.
      labels.push([suite, name, digest(assertion).slice(0, 16)].join(':'));
    }
  }
  return labels.sort();
}

const OWNERSHIP_BY_CATEGORY = Object.freeze({
  verification_gap: 'verification',
  environment_fault: 'environment',
  contract_conflict: 'contract_conflict',
  needs_triage: 'needs_triage',
});

function resolveVersionMeta(version, acceptance) {
  return {
    candidateCommit: version?.candidateCommit ?? acceptance?.candidateCommit ?? null,
    sourceHash: version?.sourceHash ?? acceptance?.sourceHash ?? null,
  };
}

function buildIssueBusinessKey(issue, failureLabel) {
  const label = issue.caseName || failureLabel || issue.title || '';
  return [issue.key || 'issue', issue.target || '', label, issue.stepIndex ?? ''].filter(v => v !== '').join('|');
}

function issueToBlockerEntry(issue, idx, meta) {
  const ownership = issue.ownership || OWNERSHIP_BY_CATEGORY[issue.category] || 'application';
  return createBlockerLedgerEntry({
    blockerId: issue.bugId || `BLK-R${meta.attempt}-${idx + 1}`,
    businessKey: buildIssueBusinessKey(issue, meta.failureLabel),
    ownership,
    status: ownership === 'needs_triage' ? 'needs_triage' : 'open',
    ...meta.versionMeta,
    scriptHash: meta.scriptHash,
    firstAssertion: issue.symptom || issue.detail || issue.title || '',
    stepIndex: Number.isInteger(issue.stepIndex) ? issue.stepIndex : null,
    target: issue.target || '',
    nextCheck: issue.rootCause || '',
    attempt: meta.attempt,
  });
}

function collectBlockingReviewIssues(review) {
  return [
    ...(review?.blockingEnvironmentFaults ?? []),
    ...(review?.blockingContractConflicts ?? []),
    ...(review?.blockingCodeDefects ?? []),
    ...(review?.blockingVerificationGaps ?? []),
    ...(review?.blockingTriageIssues ?? []),
  ];
}

function issueSuite(issue) {
  const refs = Array.isArray(issue?.regressionTests) ? issue.regressionTests : [];
  const target = issue?.target || '';
  if (refs.some(r => /^browser(?:Suite)?$/u.test(r?.suite)) || /browser\.test|e2e_test/u.test(target)) return 'browser';
  if (refs.some(r => r?.suite === 'http') || /http\.test|api_test/u.test(target)) return 'http';
  return null;
}

function onlyBrowserFailed(execution) {
  return Boolean(execution?.browserSuite?.failures?.length && !execution?.http?.failures?.length);
}

function evidenceForIssue(acceptance, issue) {
  const scripts = acceptance?.scripts ?? {};
  const suite = issueSuite(issue);
  if (suite === 'browser' || (!suite && onlyBrowserFailed(acceptance?.execution))) return scripts.browserHash ?? null;
  return scripts.contractHash ?? scripts.httpHash ?? null;
}

export function buildBlockerEntries(acceptance, version = null, attempt = 1) {
  const scriptHash = evidenceForIssue(acceptance);
  const versionMeta = resolveVersionMeta(version, acceptance);
  const allIssues = collectBlockingReviewIssues(acceptance?.review);
  const rawFails = normalizedFailureLabels(acceptance);
  if (allIssues.length) {
    return allIssues.map((issue, idx) => issueToBlockerEntry(issue, idx, {
      versionMeta, scriptHash: evidenceForIssue(acceptance, issue), attempt,
      failureLabel: rawFails.length === 1 ? rawFails[0] : null,
    }));
  }
  if (!rawFails.length) return [];
  return [createBlockerLedgerEntry({
    blockerId: `BLK-R${attempt}-0`,
    businessKey: rawFails.join('|'),
    ownership: 'needs_triage',
    status: 'needs_triage',
    ...versionMeta,
    scriptHash,
    firstAssertion: rawFails[0],
    attempt,
  })];
}

function semanticScriptHash(code) {
  if (!code || typeof code !== 'string') return null;
  try {
    const program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
    const canonical = JSON.stringify(program, (key, value) => {
      if (['start', 'end', 'raw'].includes(key)) return undefined;
      return typeof value === 'bigint' ? value.toString() : value;
    });
    return digest(canonical);
  } catch {
    return digest(code);
  }
}

function evidenceContracts(ctx, scripts) {
  const crossModuleHash = ctx.designReview?.frozenContract?.contractHash ?? ctx.specResult?.frozenContract?.contractHash ?? null;
  return { contractHash: scripts.contractHash ?? crossModuleHash, crossModuleHash };
}

function evidenceBasis(ctx, acceptance, options) {
  const scripts = acceptance?.scripts ?? {};
  return {
    scriptHash: scripts.httpHash ?? null,
    browserHash: scripts.browserHash ?? null,
    httpSemanticHash: semanticScriptHash(scripts.httpTestCode),
    browserSemanticHash: semanticScriptHash(scripts.browserTestCode),
    ...evidenceContracts(ctx, scripts),
    reqHash: options.reqHash ?? ctx.reqHash ?? null,
    ...(options.newEvidence ? { evidenceChanged: true } : {}),
  };
}

function different(left, right) {
  return Boolean(left && right && left !== right);
}

function hasBasisChanged(older, newer) {
  if (newer.evidenceChanged) return true;
  if (!older) return false;
  if (different(older.reqHash, newer.reqHash) || different(older.contractHash, newer.contractHash)) return true;
  if (different(older.crossModuleHash, newer.crossModuleHash)) return true;
  const scriptChanged = (key, raw) => older[key] && newer[key]
    ? older[key] !== newer[key] : different(older[raw], newer[raw]);
  return scriptChanged('httpSemanticHash', 'scriptHash') || scriptChanged('browserSemanticHash', 'browserHash');
}

function collectHistoricalSignatures(ctx, basis) {
  const history = [];
  let newer = basis;
  for (const row of [...(ctx.recoveries ?? [])].reverse()) {
    if (row?.nodeId && row.nodeId !== 'review') continue;
    if (hasBasisChanged(row, newer)) break;
    const value = row?.rawSignature || row?.signature;
    if (value) history.push(value);
    newer = row;
  }
  return history.reverse();
}

function hasPerBlockerLedger(ctx, latestRow, strictFlag) {
  return Boolean(strictFlag || latestRow != null || (Array.isArray(ctx.blockerLedger) && ctx.blockerLedger.length > 0));
}

function latestReviewRecovery(ctx) {
  return [...(ctx.recoveries ?? [])].reverse().find(r => !r.nodeId || r.nodeId === 'review') ?? null;
}

function isOscillatingHistory(history, matchesSig) {
  return history.length >= 2 && !matchesSig(history.at(-1)) && history.slice(0, -1).some(matchesSig);
}

function resolveBlockerCycleAndStall(ctx, basis, signature, totalPassed, options) {
  const sigHash = digest(signature);
  const latestRow = latestReviewRecovery(ctx);
  if (hasBasisChanged(latestRow, basis)) {
    return { stalled: false, oscillating: false, cyclePath: null };
  }
  const history = collectHistoricalSignatures(ctx, basis);
  const matchesSig = value => value === signature || value === sigHash;
  if (isOscillatingHistory(history, matchesSig)) {
    return { stalled: true, oscillating: true, cyclePath: [...history.slice(-2), signature] };
  }
  const repeated = (ctx.lastDefectSig != null && ctx.lastDefectSig === signature)
    || (latestRow != null && matchesSig(latestRow.rawSignature ?? latestRow.signature));
  if (!repeated) return { stalled: false, oscillating: false, cyclePath: null };
  if (hasPerBlockerLedger(ctx, latestRow, options.strictPerBlockerProgress)) {
    return { stalled: true, oscillating: false, cyclePath: null };
  }
  return { stalled: !(totalPassed > ctx.lastAcceptancePassed), oscillating: false, cyclePath: null };
}

const ROUTING_HOLDS = Object.freeze({
  hold_environment: ['hold_environment', '运行环境异常，保留候选并等待恢复运行环境'],
  hold_contract: ['hold_contract', '跨模块契约冲突未决，冻结代码与用例待确认契约'],
  revise_test_plan: ['hold_plan', '当前测试计划无法验证需求，保留候选并返回设计评审补齐验收路径'],
  needs_triage: ['hold_triage', '缺少可归属的定位证据，停止盲派开发，先执行最小复现诊断'],
  stalled: ['hold_tests', '验收修订没有收敛，保留候选和失败用例'],
});

function precheckHold(acceptance, { stalled, oscillating, cancelled }) {
  if (cancelled) return ['hold_cancelled', '执行已取消，保留原记录且不再继续写入或派工'];
  if (acceptance.reviewIncomplete || acceptance.review?.complete === false) return ['hold_review', '独立评审证据不全，保留候选和验收脚本'];
  if (ROUTING_HOLDS[acceptance.routing]) return ROUTING_HOLDS[acceptance.routing];
  if (acceptance.stalled) return ROUTING_HOLDS.stalled;
  if (oscillating) return ['stop_oscillation', '检测到阻塞在历史问题间往返复发（A→B→A），停止重复修改并需切换策略'];
  if (stalled) return ['stop_repeated', '同一阻塞再次出现且无实质进展，停止重复修改'];
  return null;
}

function assessment(acceptance, flags) {
  const held = precheckHold(acceptance, flags);
  if (held) return held;
  const { disputed } = partitionHttp(acceptance);
  const gaps = acceptance.review?.blockingVerificationGaps ?? [];
  if (disputed.length && !actionableDefects(acceptance, disputed).length) {
    return ['hold_dispute', '旧断言与需求有争议，复核未能归因，冻结代码与用例'];
  }
  if (!flags.canRetry) return ['hold_budget', '开发轮次已用完，保留未解决的问题和复现证据'];
  if (disputed.length || gaps.length) return ['split', '开发只修业务缺陷，争议用例交给独立验收在新提交上重放'];
  return ['repair_code', '根据实测失败和评审定位修复源码，重放原验收套件'];
}

export function recoveryDecision(ctx, acceptance, signature, totalPassed, options = {}) {
  const cancelled = Boolean(ctx.cancelled || ctx.signal?.aborted || options.cancelled);
  const basis = evidenceBasis(ctx, acceptance, options);
  const { stalled, oscillating, cyclePath } = resolveBlockerCycleAndStall(ctx, basis, signature, totalPassed, options);
  const canRetry = ctx.attemptNumber < ctx.limits.maxCodeAttempts;
  const [action, reason] = assessment(acceptance, { stalled, oscillating, canRetry, cancelled });
  return {
    action,
    reason,
    signature: digest(signature),
    rawSignature: signature,
    oscillating,
    ...(cyclePath ? { cyclePath } : {}),
    totalPassed,
    ...basis,
    disputed: partitionHttp(acceptance).disputed.length,
  };
}

export function recordDecision(ctx, nodeId, decision, version, acceptance = null) {
  const row = {
    ...decision,
    round: ctx.attemptNumber || 1,
    nodeId,
    candidate: version?.candidateCommit ?? null,
    source: version?.sourceHash ?? null,
  };
  ctx.recoveries ??= [];
  ctx.recoveries.push(row);
  if (acceptance) {
    ctx.blockerLedger ??= [];
    const entries = buildBlockerEntries(acceptance, version, ctx.attemptNumber || 1);
    for (const entry of entries) {
      if (decision.oscillating) entry.status = 'oscillating';
      ctx.blockerLedger.push(entry);
    }
  }
  ctx.tracer?.log(nodeId, 'warn', 'recovery_decision', row.reason, JSON.stringify(row));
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
