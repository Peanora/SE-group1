export function findRegressions(previous, commit, hash, failures) {
  if (!hash || !commit || !previous?.candidateCommit || previous.candidateCommit === commit || previous.http?.scriptHash !== hash) return [];
  const passed = new Set(previous.http.cases.filter(c => c.passed && !c.skipped).map(c => c.name));
  return failures.map(c => c.name).filter(name => name && passed.has(name));
}

function guardRegressions(issues, http, attempt) {
  if (!http.regressions?.length) return;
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
  const captured = executionResult.browserSuite.applicationFailures?.[0];
  return { firstFail: captured || executionResult.http.failures[0] || executionResult.browserSuite.failures[0], isBrowserFailure: Boolean(captured || executionResult.http.ok), isRepoTest: false };
}

function resolveGuardTarget(executionResult, isBrowserFailure, isRepoTest) {
  if (isRepoTest) {
    return {
      target: executionResult.repoTest?.command || 'npm test',
      fault: '目标仓库自有测试命令执行失败',
    };
  }
  if (isBrowserFailure) {
    return { target: 'browser.test.mjs', fault: 'browser.test.mjs 关联前端交互失败' };
  }
  return { target: 'http.test.mjs', fault: 'http.test.mjs 关联服务端接口失败' };
}

function buildPlatformGuardIssue(executionResult, attempt, nextIndex) {
  const isSyntax = Boolean(executionResult.scriptSyntaxError);
  const category = isSyntax ? 'verification_gap' : 'code_defect';
  const { firstFail, isBrowserFailure, isRepoTest } = failedTest(executionResult);
  const { target, fault } = resolveGuardTarget(executionResult, isBrowserFailure, isRepoTest);
  const detail = firstFail?.message || 'Execution did not pass all independent checks.';
  return {
    bugId: `BUG-R${attempt}-${String(nextIndex).padStart(2, '0')}`,
    seatId: 'platform_guard',
    category,
    severity: 'blocking',
    sev: 'Sev1',
    key: isSyntax ? 'test_script_syntax' : 'acceptance_test_failure',
    title: firstFail?.name ?? 'Independent acceptance test failed',
    detail,
    target,
    symptom: firstFail?.message || '自动化验收测试未通过',
    fault,
    rootCause: isSyntax ? '测试脚本语法或断言错误' : '候选代码未满足验收条件',
  };
}

function resolveVerdictAndRouting({ blockingCodeDefects, blockingVerificationGaps, allPassed, complete }) {
  if (!complete) return { routing: 'reverify_same_candidate', verdict: 'incomplete' };
  if (blockingCodeDefects.length > 0) return { routing: 'rework_code', verdict: 'fail' };
  if (blockingVerificationGaps.length > 0) return { routing: 'reverify_same_candidate', verdict: 'fail' };
  if (!allPassed) return { routing: 'rework_code', verdict: 'fail' };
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

export function decideReview({ normalizedIssues, executionResult, attempt, complete }) {
  // Deterministic platform guard: never allow "pass" if execution failed!
  if (complete && !executionResult.allPassed) {
    guardRegressions(normalizedIssues, executionResult.http, attempt);
    const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
    const appFailure = requiresDev(executionResult.browserSuite.applicationFailures, normalizedIssues);
    const hasCodeDefect = normalizedIssues.some(i => i.severity === 'blocking' && i.category === 'code_defect');
    if (!hasBlocking || (appFailure && !hasCodeDefect)) {
      normalizedIssues.push(buildPlatformGuardIssue(executionResult, attempt, normalizedIssues.length + 1));
    }
  }

  const blockingCodeDefects = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'code_defect');
  const blockingVerificationGaps = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'verification_gap');
  const advisories = normalizedIssues.filter(i => i.severity === 'advisory');
  const { routing, verdict } = resolveVerdictAndRouting({
    blockingCodeDefects,
    blockingVerificationGaps,
    allPassed: executionResult.allPassed,
    complete,
  });

  return { routing, verdict, blockingCodeDefects, blockingVerificationGaps, advisories };
}
