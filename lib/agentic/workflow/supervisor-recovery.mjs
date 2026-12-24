import { planDigest } from './company-supervisor.mjs';
import {
  classifyDomainFailure,
  isDomainImportantLogLine,
  isDomainTransientLock,
} from './domain-packs/registry.mjs';
import { SKIPPED_UNITY_TESTS_RE } from './domain-packs/unity.mjs';

export const skippedUnityTests = SKIPPED_UNITY_TESTS_RE;

// Compare the implementation contract, not estimates or timestamps. A new
// candidate, changed assignment or different blocker permits a new attempt.
export function designEvidenceKey(state, commit, target) {
  const review = state.designReview;
  if (!review?.blockingFindings?.length || !state.taskPlan?.tasks?.length) return null;
  const tasks = state.taskPlan.tasks.map(t => [t.id,t.writePaths,t.dependsOn,t.requirementIds,t.acceptance]);
  const findings = review.blockingFindings.map(f => {
    const clean = value => String(value || '').replaceAll('\\','/').replace(/^\.\//u,'').replace(/TM-\d+/giu,'TM');
    return JSON.stringify([f.code || (/^DR-[PUX]/u.test(f.id) ? f.id : 'design'), clean(f.target),
      clean(f.path || f.file || f.evidence?.path)]);
  });
  return planDigest([commit,target,tasks,[...new Set(findings)].sort()]);
}

export function continuous(ctx) {
  const { graph, run } = ctx;
  return graph?.continuousRework === true && !graph.failFast && graph.maxReworkRounds > 1
    && run.enableAutoRework !== false && !Number.isInteger(run.maxAutoReworkRounds);
}

function verificationText(result) {
  return [result?.diagnostics, result?.stderr, result?.stdout].filter(Boolean).join('\n');
}

const failurePattern = /^\s*✖\s+|(?:^|\s)(?:FAIL\s+|not ok \d+\s*-\s*|error CS\d+|[A-Za-z]*Error:)/iu;

export function testOutput(result = {}) {
  const { stdout, stderr, diagnostics } = result || {};
  return [diagnostics, stderr, stdout].filter(Boolean).map(value => {
    const text = String(value);
    if (text.length <= 3200) return text;
    const middle = text.slice(1200, -2000).split(/\r?\n/u)
      .filter(line => failurePattern.test(line) || isDomainImportantLogLine(line)).slice(0, 6).join('\n').slice(0, 900);
    return [text.slice(0, 1200), middle, text.slice(-2000)].filter(Boolean).join('\n…\n');
  }).join('\n');
}

function isBlockingIssueEntry(issue) {
  return Boolean(
    issue && (
      issue.severity === 'blocking'
      || issue.severity === 'critical'
      || issue.originalSeverity === 'blocking'
    ),
  );
}

export function collectUniqueReviewBlockers(review) {
  const seatIssues = (review.seats || []).flatMap(seat => seat?.issues || []);
  const all = [
    ...(review.blockingCodeDefects || []),
    ...(review.blockingContractConflicts || []),
    ...(review.blockingVerificationGaps || []),
    ...(review.blockingEnvironmentFaults || []),
    ...(review.blockingTriageIssues || []),
    ...(review.issues || []).filter(isBlockingIssueEntry),
    ...seatIssues.filter(isBlockingIssueEntry),
  ];
  const unique = [];
  const seen = new Set();
  for (const issue of all) {
    const key = `${issue.title || ''}|${issue.target || ''}|${issue.detail || issue.symptom || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(issue);
  }
  return unique;
}

function verificationSignals(state) {
  const ids = (state.brownfield.independentTest?.cases || []).filter(c => c.passed === false).map(c => c.id || c.name);
  if (ids.length) return ids;
  return (state.mcpVerification?.results || []).filter(r => !r.ok).map(r => [r.id, r.summary].join(' '));
}

export function failureKey(state, node, message) {
  let signals = [];
  if (node === 'api_test') {
    const result = state.brownfield?.testResult;
    signals = result?.ok ? verificationSignals(state) : verificationText(result).split(/\r?\n/u)
      .filter(line => failurePattern.test(line))
      .map(line => line.trim().replace(/^\s*-?\s*FAIL\s+([^:]+):.*/iu, '$1')
        .replace(/\(\d+,\d+\)|:\d+:\d+|\b\d+(?:\.\d+)?\b/gu, '#'));
  }
  if (node === 'review') {
    signals = collectUniqueReviewBlockers(state.review || {})
      .map(i => [i.evidence?.path || i.target, i.title].join(' '));
  }
  if (!signals.length) signals.push(String(message).slice(0, 300));
  return planDigest([node, ...new Set(signals.sort())]);
}

const genericTransient = /(?:缓存|cache).*(?:锁超时|lock timeout)|EBUSY|ETIMEDOUT/iu;
const unsafe = /权限|授权|license|denied|未绑定|host_unavailable|unauthorized|ENOSPC|token budget|预算/iu;
const genericNeedsDiagnosis = /Expected:\s*(?:True|False)\b|证据不足|实际执行用例数为 0/iu;

function invalidEvidence(state, result) {
  if (result.worktreeDirty || result.errorCode === 'worktree_head_changed_during_test' ||
      (result.commitSha && result.commitSha !== state.brownfield?.headCommitSha)) return true;
  return result.actualExecuted === false;
}

export function mcpCompileErrors(state) {
  const rows = state.mcpVerification?.results || [];
  return rows.filter(r => !r.ok && r.tool === 'script.recompile_status' && Array.isArray(r.payload?.errors))
    .flatMap(r => r.payload.errors.slice(0, 6)).map(item => String(item?.message || item).slice(0, 500))
    .filter(msg => /error CS\d+/iu.test(msg)).join('\n');
}

function isExecutedTestHang(result, text, state) {
  if (result.timedOut !== true || result.actualExecuted !== true) return false;
  if (!/(?:^\s*[✔✖▶]\s+|\b(?:node --test|pytest|dotnet\s+(?:test|run)|go test)\b)/imu.test(String(result.stdout || ''))) {
    return false;
  }
  return !/(?:缓存|cache).*(?:锁超时|lock timeout)|EBUSY/iu.test(text) && !isDomainTransientLock(text, { state });
}

function runnerAction(result, text, domainVerdict, state) {
  if (/AssertionError|^\s*-?\s*FAIL\s+/imu.test(text)) return null;
  if (isExecutedTestHang(result, text, state)) return null;
  if (genericTransient.test(text) || domainVerdict?.kind === 'recheck') return 'recheck';
  if (/^\s*(?:not ok \d+|✖\s+)/imu.test(text)) return null;
  return result.timedOut || domainVerdict?.kind === 'shutdown_noise' ? 'recheck' : null;
}

export function infrastructureAction(state, message) {
  const result = state.brownfield?.testResult || {};
  const text = [message, result.ok ? mcpCompileErrors(state) : verificationText(result)].join('\n');
  if (unsafe.test(text) || invalidEvidence(state, result)) return 'hold';
  const domainVerdict = classifyDomainFailure({ state, text, result });
  if (domainVerdict?.kind === 'source_error') return null;
  if (result.ok && state.mcpVerification?.ok === false) {
    if (domainVerdict?.kind === 'recheck' || genericTransient.test(text)) return 'recheck';
    return 'hold';
  }
  return runnerAction(result, text, domainVerdict, state);
}

function sameCandidateRetry(node, target, infra) {
  return infra === 'recheck' || (node === 'review' && target === 'review');
}

// Keep attempts for the same defect across intervening failures, including A/B/A cycles.
function recoveryKey(plan, node, head, sameVersion, state, error) {
  if (plan.probe) return planDigest([node, head, plan.verificationType || 'probe']);
  return sameVersion ? planDigest([node, head, 'recheck']) : failureKey(state, node, error.message);
}

function candidateDecision(entry, state, node, repeated) {
  const evidence = verificationText(state.brownfield?.testResult);
  if (node === 'api_test' && state.brownfield?.testResult?.timedOut) {
    return { ...entry, action: 'diagnose', reason: '检查 HTTP keep-alive 连接、定时器和死循环' };
  }
  const domainVerdict = classifyDomainFailure({ state, text: evidence, result: state.brownfield?.testResult || {} });
  if (repeated || genericNeedsDiagnosis.test(evidence) || domainVerdict?.needsDiagnosis) {
    return { ...entry, action: 'diagnose', reason: '读取受测版本的实现和失败用例，验证根因并补充反例' };
  }
  return { ...entry, action: 'repair', reason: '根据失败证据安排定点返工' };
}

export function recoveryDecision(ctx, node, error, plan) {
  const { state } = ctx;
  const head = state.brownfield?.headCommitSha;
  const infra = node === 'api_test' ? infrastructureAction(state, error.message) : null;
  // On an unchanged candidate an evidence-only retry is the same operation,
  // regardless of changes to reviewer wording, finding IDs or seat ordering.
  const sameVersion = sameCandidateRetry(node, plan.targetNodeId, infra);
  const key = recoveryKey(plan, node, head, sameVersion, state, error);
  const previous = (state.recoveryLog || []).filter(row => row.key === key && row.action !== 'hold');
  const target = infra === 'recheck' ? 'api_test' : plan.targetNodeId;
  const entry = { node, key, head, target, occurrence: previous.length + 1, at: new Date().toISOString() };
  const limit = plan.maxRounds;
  const repeated = previous.length > 0;
  if (infra === 'hold') return { ...entry, action: 'hold', reason: '宿主、权限或执行前提不满足，保留原候选，禁止派给开发绕过验收' };
  if (previous.length >= limit || (repeated && (sameVersion || plan.probe))) {
    return { ...entry, action: 'hold', reason: '同一故障反复出现，保留诊断和最后提交，停止无进展的重试' };
  }
  if (infra === 'recheck') return { ...entry, action: 'recheck', reason: '临时宿主故障，原提交重新执行验收，不改代码' };
  if (target === 'review') return { ...entry, action: 'review', reason: '审查证据不足，原提交复审' };
  return candidateDecision(entry, state, node, repeated);
}

export function recordRecovery(ctx, entry) {
  const history = ctx.state.recoveryLog ||= [];
  history.push(entry);
  ctx.tracer.log(entry.node, entry.action === 'hold' ? 'error' : 'warn', 'supervisor_recovery',
    entry.reason + ' · ' + entry.key.slice(0, 10) + ' · 第 ' + entry.occurrence + ' 次');
  publishRecovery(ctx, entry.node);
}

export function publishRecovery(ctx, nodeId) {
  const history = ctx.state.recoveryLog;
  ctx.tracer.registerArtifact?.({
    nodeId,
    stageId: 'diagnosis',
    name: 'supervisor-recovery.json',
    title: '主管诊断与续跑记录',
    kind: 'json',
    content: JSON.stringify(history, null, 2),
  });
}

export function recordWaveRecovery(ctx,entry,wave){
  entry.action='add_tasks';
  entry.assignments=wave.tasks;
  entry.waveId=wave.id;
  entry.reason=wave.reason;
  publishRecovery(ctx,entry.node);
}

/** @param {{errorMessage?:string,failureKey?:string,blockers?:any[],protectedPaths?:string[],sameFailureCount?:number}} input */
export function classifyFailureAttribution({errorMessage='',failureKey='',blockers=[],protectedPaths=[]}) {
  const text = [errorMessage,failureKey,JSON.stringify(blockers)].join(' ').replaceAll('\\','/');
  const hardHarness = /-nographics|no graphics device|null graphics device|TASKFLOW_(?:EXECUTION_ID|CANDIDATE_COMMIT)|circular.*build|build.before.delivery|missing launch\.json|缺少.*launch\.json/iu;
  if (hardHarness.test(text)) return 'platform_harness_gap';
  const candidateSignal = /\berror CS\d+\b|(?:^|\s)-\s*FAIL\s+|\[unity-tests\]\s+(?:EditMode|PlayMode)\b[^\r\n]*\bfailed=[1-9]/iu;
  if (candidateSignal.test(text)) return 'candidate_code_defect';
  const protectedHarness = protectedPaths.some(file => /verify|test|harness/iu.test(file) && text.includes(file));
  return /scripts\/run-unity-tests\.mjs/iu.test(text) || protectedHarness ? 'platform_harness_gap' : 'candidate_code_defect';
}
