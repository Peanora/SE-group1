import { diagnoseHttpSuiteFailures } from '../acceptance/request-diagnostics.mjs';

export function findRegressions(previous, commit, hash, failures) {
  if (!hash || !commit || !previous?.candidateCommit || previous.candidateCommit === commit || previous.http?.scriptHash !== hash) return [];
  const passed = new Set(previous.http.cases.filter(c => c.passed && !c.skipped).map(c => c.name));
  return failures.map(c => c.name).filter(name => name && passed.has(name));
}

function guardRegressions(issues, http, attempt) {
  if (!http?.regressions?.length) return;
  // If both independent reviews flag the same assertion, keep the failure
  // blocking, but let Verification repair it against this frozen candidate.
  const regressions = http.regressions.filter(name => !http.disputed?.includes(name)
    || !issues.some(issue => identifiesHttpCase(issue, name, http.cases)));
  if (!regressions.length) return;
  const detail = 'The same independent HTTP suite passed these tests before this change. Preserve the earlier response schema, fields and semantics. Fix the application without updating tests to fit a new API: '
    + regressions.slice(0, 10).join(' / ');
  issues.push({
    bugId: 'BUG-R' + attempt + '-' + String(issues.length + 1).padStart(2, '0'), seatId: 'platform_guard',
    key: 'prior_contract_regression', category: 'code_defect', severity: 'blocking', sev: 'Sev2',
    title: '原有接口用例在返工后出现回归', detail, symptom: detail, target: 'application',
    fault: '此前通过的用例在新提交失败', rootCause: '需对照上一版实现定位变更，禁止改写用例掩盖回归。',
    regressionTests: regressions.map(name => ({ suite: 'http', name })),
  });
}

function failedTest(executionResult) {
  if (executionResult.repoTest && !executionResult.repoTest.ok) {
    return { firstFail: executionResult.repoTest.failures?.[0] ?? null, isBrowserFailure: false, isRepoTest: true };
  }
  if (repositoryOnly(executionResult)) return {isBrowserFailure:false,isRepoTest:true};
  const captured = executionResult.browserSuite?.applicationFailures?.[0];
  return { firstFail: captured || executionResult.http.failures?.[0] || executionResult.browserSuite?.failures?.[0], isBrowserFailure: Boolean(captured || executionResult.http.ok), isRepoTest: false };
}

function resolveGuardTarget(executionResult, isBrowserFailure, isRepoTest) {
  if (isRepoTest) {
    return {
      target: executionResult.repoTest?.command || 'repository verification',
      fault: '目标仓库自有测试命令执行失败',
    };
  }
  if (isBrowserFailure) {
    return { target: 'browser.test.mjs', fault: 'browser.test.mjs 关联前端交互失败' };
  }
  return { target: 'http.test.mjs', fault: 'http.test.mjs 关联服务端接口失败' };
}

function resolveGuardCategory(executionResult, diagnostics) {
  if (executionResult.scriptSyntaxError) return { category: 'verification_gap', ownership: 'verification' };
  const primary = diagnostics?.caseDiagnostics?.[0] ?? null;
  if (primary?.ownership === 'environment') return { category: 'environment_fault', ownership: 'environment' };
  if (primary?.ownership === 'verification') return { category: 'verification_gap', ownership: 'verification' };
  if (primary?.ownership === 'needs_triage' && primary.businessActionReached === false) {
    return { category: 'needs_triage', ownership: 'needs_triage' };
  }
  return { category: 'code_defect', ownership: 'application' };
}

const GUARD_ROOT_CAUSES = Object.freeze({
  verification: '测试脚本前置身份或回读请求缺少鉴权信息',
  environment: '运行环境或测试桥接异常',
  needs_triage: '缺少定位证据，需先最小复现再派工',
  application: '候选代码未满足验收条件',
});

function buildGuardStepFields(primary) {
  if (!primary) return {};
  return {
    stepIndex: primary.failingStepIndex,
    failingStep: primary.failingStep,
    businessActionReached: primary.businessActionReached,
  };
}

function resolveGuardKey(isSyntax, ownership, primary) {
  if (isSyntax) return 'test_script_syntax';
  return primary?.reasonCode && ownership !== 'application' ? primary.reasonCode : 'acceptance_test_failure';
}

function buildPlatformGuardIssue(executionResult, attempt, nextIndex, diagnostics = null) {
  const isSyntax = Boolean(executionResult.scriptSyntaxError);
  const { category, ownership } = resolveGuardCategory(executionResult, diagnostics);
  const { firstFail, isBrowserFailure, isRepoTest } = failedTest(executionResult);
  const { target, fault } = resolveGuardTarget(executionResult, isBrowserFailure, isRepoTest);
  const primary = diagnostics?.caseDiagnostics?.[0] ?? null;
  const failMessage = firstFail?.message || '';
  return {
    bugId: `BUG-R${attempt}-${String(nextIndex).padStart(2, '0')}`,
    seatId: 'platform_guard',
    category,
    ownership,
    severity: 'blocking',
    sev: 'Sev1',
    key: resolveGuardKey(isSyntax, ownership, primary),
    title: firstFail?.name ?? 'Independent acceptance test failed',
    detail: primary?.summary || failMessage || 'Execution did not pass all independent checks.',
    target: ownership === 'environment' ? 'runtime' : target,
    symptom: failMessage || '自动化验收测试未通过',
    fault,
    ...buildGuardStepFields(primary),
    rootCause: isSyntax ? '测试脚本语法或断言错误' : GUARD_ROOT_CAUSES[ownership],
  };
}

const DIAGNOSTIC_TARGETS = Object.freeze({
  application: ['code_defect', 'application', '业务结果不符合验收约定'],
  verification: ['verification_gap', 'http.test.mjs', '验收准备或关键取证步骤不完整'],
  environment: ['environment_fault', 'runtime', '受控运行环境不可用'],
  needs_triage: ['needs_triage', 'review', '故障归属需要更多证据'],
});

function alreadyCovered(diag, existingIssues) {
  return existingIssues.some(issue => {
    if (issue.severity !== 'blocking') return false;
    const named = issue.caseName === diag.caseName
      || issue.regressionTests?.some(t => t.suite === 'http' && t.name === diag.caseName);
    if (diag.ownership === 'environment') return issue.category === 'environment_fault';
    if (diag.ownership === 'needs_triage') return named;
    if (!named) return false;
    if (diag.reasonCode === 'capacity_invariant_failed') return issue.category === 'code_defect';
    return issue.category === DIAGNOSTIC_TARGETS[diag.ownership]?.[0]
      || (diag.ownership === 'application' && issue.category === 'verification_gap');
  });
}

function issueForCase(diag, attempt, idx) {
  const [category, target, fault] = DIAGNOSTIC_TARGETS[diag.ownership];
  return {
    bugId: 'BUG-R' + attempt + '-' + String(idx).padStart(2, '0'),
    seatId: 'platform_guard', severity: 'blocking', sev: 'Sev1',
    key: diag.reasonCode, caseName: diag.caseName, ownership: diag.ownership, category, target,
    ...buildGuardStepFields(diag), title: diag.caseName + '（' + fault + '）',
    detail: diag.summary, symptom: diag.summary, fault, rootCause: diag.summary,
    regressionTests: [{ suite: 'http', name: diag.caseName }],
  };
}

function buildDiagnosticIssues(diagnostics, attempt, startIndex, existingIssues) {
  const added = [];
  let nextIdx = startIndex;
  for (const item of diagnostics?.authContradictions ?? []) {
    if (existingIssues.some(i => i.key === `auth_setup_contradiction_${item.principal}`)) continue;
    added.push({
      bugId: `BUG-R${attempt}-${String(nextIdx++).padStart(2, '0')}`,
      seatId: 'platform_guard',
      category: 'verification_gap',
      ownership: 'verification',
      severity: 'blocking',
      sev: 'Sev1',
      key: `auth_setup_contradiction_${item.principal}`,
      title: `测试脚本对预置身份 ${item.principal} 使用矛盾登录凭据`,
      detail: item.message,
      target: 'http.test.mjs',
      symptom: item.message,
      fault: '验收脚本身份准备自相矛盾',
      rootCause: '同一预置身份在正向用例中使用了多套密码，应改用受控测试身份别名。',
    });
  }
  for (const diag of diagnostics?.caseDiagnostics ?? []) {
    if (diag.reasonCode === 'unclassified_business_failure') continue;
    if (!DIAGNOSTIC_TARGETS[diag.ownership] || alreadyCovered(diag, existingIssues)) continue;
    added.push(issueForCase(diag, attempt, nextIdx++));
  }
  return added;
}

function resolveVerdictAndRouting({
  blockingCodeDefects,
  blockingVerificationGaps,
  blockingEnvironmentFaults = [],
  blockingContractConflicts = [],
  blockingTriageIssues = [],
  allPassed,
  complete,
}) {
  if (!complete) {
    if (blockingCodeDefects.some(i => i.evidenceStatus === 'verified')) {
      return { routing: 'rework_code', verdict: 'fail' };
    }
    return { routing: 'reverify_same_candidate', verdict: 'incomplete' };
  }
  if (blockingEnvironmentFaults.length > 0) return { routing: 'hold_environment', verdict: 'fail' };
  if (blockingContractConflicts.length > 0) return { routing: 'hold_contract', verdict: 'fail' };
  if (blockingVerificationGaps.some(i => i.remediation === 'revise_test_plan')) return { routing: 'revise_test_plan', verdict: 'fail' };
  if (blockingCodeDefects.length > 0) return { routing: 'rework_code', verdict: 'fail' };
  if (blockingVerificationGaps.length > 0) return { routing: 'reverify_same_candidate', verdict: 'fail' };
  if (blockingTriageIssues.length > 0) return { routing: 'needs_triage', verdict: 'fail' };
  if (!allPassed) return { routing: 'needs_triage', verdict: 'fail' };
  return { routing: 'accepted', verdict: 'pass' };
}

// Accept the public filename and the review payload field. A second script
// or an ambiguous target cannot authorize replacing only one suite.
export function issueSuite(issue) {
  const label = String(issue.target ?? '').trim().replaceAll('：', ':').replaceAll('\\', '/').replace(/^(?:\.\/)?(?:tests|delivery\/acceptance)\//u, '');
  const match = /^(http|browser)(?:\.test\.mjs|TestCode|\s+(?:test|suite|case|用例))(?=$|:\s*(?:\d+(?:[:-]\d+)?(?:$|[\s(（、,，])|\[?(?:TM|REQ|NFR)-\d+(?![\w-]))|[\s/[]|(?:用例|case\b|test\b))/iu.exec(label);
  if (!match) return null;
  const rest = label.slice(match[0].length);
  const other = match[1].toLowerCase() === 'http' ? 'browser' : 'http';
  if (new RegExp(`\\b${other}(?:\\.test\\.mjs|TestCode|\\s+test)\\b`, 'iu').test(rest)) return null;
  if (/\.[cm]?js\b|\b(?:http|browser)TestCode\b/iu.test(rest)) return null;
  return match[1].toLowerCase();
}

export function identifiesHttpCase(issue, name, cases = []) {
  if (!name || issue?.category !== 'verification_gap' || issue.severity !== 'blocking'
    || issue.evidenceStatus === 'unverified' || issueSuite(issue) !== 'http') return false;
  const matches = cases.filter(c => c.name === name);
  if (matches.length !== 1 || matches[0].skipped) return false;
  if (issue.regressionTests?.some(ref => ref.suite === 'http' && ref.name === name)) return true;
  const line = Number(/\.test\.mjs:(\d+)/u.exec(issue.target)?.[1]);
  return line > 0 && matches[0].line === line && cases.filter(c => c.line === line).length === 1;
}

// A browser diagnostic is an observation. A healer's business interpretation
// is a hypothesis which an independent reviewer may challenge. Require a
// blocking browser-specific finding and a fresh run before it can pass.
function requiresDev(failures, issues) {
  if (!failures?.length) return false;
  if (failures.some(item => item.stage !== 'debug')) return true;
  return !issues.some(issue => issue.category === 'verification_gap' && issue.severity === 'blocking'
    && (issueSuite(issue) === 'browser' || issue.target === 'e2e_test'));
}

function hasExplicitRequestLogs(executionResult) {
  const cases = executionResult?.http?.cases ?? [];
  return cases.some(c => Array.isArray(c?.requestLog));
}

function partitionBlockingIssues(normalizedIssues) {
  const blocking = normalizedIssues.filter(i => i.severity === 'blocking');
  const blockingEnvironmentFaults = blocking.filter(i => i.category === 'environment_fault' || i.ownership === 'environment');
  const blockingContractConflicts = blocking.filter(i => i.category === 'contract_conflict' || i.ownership === 'contract_conflict');
  const blockingTriageIssues = blocking.filter(i => i.category === 'needs_triage' || i.ownership === 'needs_triage');
  const blockingVerificationGaps = blocking.filter(i => i.category === 'verification_gap');
  const excluded = new Set([...blockingEnvironmentFaults, ...blockingContractConflicts, ...blockingTriageIssues]);
  const blockingCodeDefects = blocking.filter(i => i.category === 'code_defect' && !excluded.has(i));
  const advisories = normalizedIssues.filter(i => i.severity === 'advisory');
  return {
    blockingCodeDefects,
    blockingVerificationGaps,
    blockingEnvironmentFaults,
    blockingContractConflicts,
    blockingTriageIssues,
    advisories,
  };
}

function guardRuntimeIntegrity(issues, result, attempt) {
  if (!result.runtimeIntegrityChecked || result.http?.runtimeFailure) return;
  if (result.terminationConfirmed && result.sourceUnchanged) return;
  const shutdownFailed = !result.terminationConfirmed;
  const detail = shutdownFailed
    ? '服务停止失败或未确认进程退出。清理受控运行环境后复验相同候选。'
    : '受控验收目录在运行后无法匹配候选源码。保留候选并核对写入来源。';
  issues.push({
    bugId: 'BUG-R' + attempt + '-' + String(issues.length + 1).padStart(2, '0'),
    seatId: 'platform_guard', severity: 'blocking', sev: 'Sev1',
    key: shutdownFailed ? 'runtime_stop_failed' : 'candidate_source_drift',
    category: shutdownFailed ? 'environment_fault' : 'needs_triage',
    ownership: shutdownFailed ? 'environment' : 'needs_triage',
    title: shutdownFailed ? '运行环境退出未确认' : '候选源码哈希不一致',
    target: 'runtime', detail, symptom: detail, fault: detail, rootCause: detail,
  });
}

function applyPlatformGuards(normalizedIssues, { executionResult, attempt, diagnostics, hasStepEvidence }) {
  guardRuntimeIntegrity(normalizedIssues, executionResult, attempt);
  guardRegressions(normalizedIssues, executionResult.http, attempt);
  if (executionResult.http?.businessVerificationMissing) {
    const detail = executionResult.http.failures.find(f => f.name === 'business-evidence-missing')?.message;
    normalizedIssues.push({
      bugId: 'BUG-R' + attempt + '-' + String(normalizedIssues.length + 1).padStart(2, '0'),
      seatId: 'platform_guard', key: 'business_evidence_missing', severity: 'blocking', sev: 'Sev1',
      category: 'verification_gap', ownership: 'verification', remediation: 'revise_test_plan',
      title: '测试计划缺少可执行的业务检查', target: 'testPlan.businessCases', detail, symptom: detail,
      fault: '业务用例未覆盖需求或回读证据不足', rootCause: '需回到设计评审补齐冻结用例。',
    });
    return;
  }
  if (hasStepEvidence) {
    normalizedIssues.push(...buildDiagnosticIssues(diagnostics, attempt, normalizedIssues.length + 1, normalizedIssues));
  }
  const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
  const appFailure = requiresDev(executionResult.browserSuite?.applicationFailures, normalizedIssues);
  const hasCodeDefect = normalizedIssues.some(i => i.severity === 'blocking' && i.category === 'code_defect');
  if (!hasBlocking || (appFailure && !hasCodeDefect)) {
    const context = hasStepEvidence && !appFailure && !executionResult.scriptSyntaxError ? diagnostics : null;
    normalizedIssues.push(buildPlatformGuardIssue(executionResult, attempt, normalizedIssues.length + 1, context));
  }
}

function repositoryOnly(result) {
  return result.stack === 'unity' || !result.http || (result.http.skipped && result.repoTest && !result.browserSuite?.realBrowserExecuted);
}

export function decideReview({ repositoryProfile, normalizedIssues, executionResult, attempt, complete, httpTestCode = '', protectedRoutes, publicRoutes, requirements }) {
  if (repositoryProfile?.engine === 'unity') executionResult = {...executionResult,stack:'unity'};
  if (repositoryOnly(executionResult)) executionResult = {...executionResult,http:null};
  const diagnostics = complete && executionResult?.http
    ? diagnoseHttpSuiteFailures(executionResult.http, { scriptCode: httpTestCode, protectedRoutes, publicRoutes, requirements })
    : { authContradictions: [], caseDiagnostics: [] };
  const hasStepEvidence = hasExplicitRequestLogs(executionResult)
    || diagnostics.authContradictions.length > 0
    || diagnostics.caseDiagnostics.some(d => d.ownership === 'environment');

  if (complete && !executionResult.allPassed) {
    applyPlatformGuards(normalizedIssues, { executionResult, attempt, diagnostics, hasStepEvidence });
  }

  const buckets = partitionBlockingIssues(normalizedIssues);
  const { routing, verdict } = resolveVerdictAndRouting({ ...buckets, allPassed: executionResult.allPassed, complete });
  return {
    routing,
    verdict,
    ...buckets,
    triageSummary: {
      authContradictions: diagnostics.authContradictions,
      caseDiagnostics: diagnostics.caseDiagnostics,
      needsDiagnosis: routing === 'needs_triage',
    },
  };
}
