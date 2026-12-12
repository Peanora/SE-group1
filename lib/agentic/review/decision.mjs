function failedTest(executionResult) {
  const captured = executionResult.browserSuite.applicationFailures?.[0];
  return { firstFail: captured || executionResult.http.failures[0] || executionResult.browserSuite.failures[0], isBrowserFailure: Boolean(captured || executionResult.http.ok) };
}

function buildPlatformGuardIssue(executionResult, attempt, nextIndex) {
  const category = executionResult.scriptSyntaxError ? 'verification_gap' : 'code_defect';
  const { firstFail, isBrowserFailure } = failedTest(executionResult);
  return {
    bugId: `BUG-R${attempt}-${String(nextIndex).padStart(2, '0')}`,
    seatId: 'platform_guard',
    category,
    severity: 'blocking',
    sev: 'Sev1',
    key: executionResult.scriptSyntaxError ? 'test_script_syntax' : 'acceptance_test_failure',
    title: firstFail?.name ?? 'Independent acceptance test failed',
    detail: firstFail?.message || 'Execution did not pass all independent checks.',
    target: isBrowserFailure ? 'browser.test.mjs' : 'http.test.mjs',
    symptom: firstFail?.message || '自动化验收测试未通过',
    fault: isBrowserFailure ? 'browser.test.mjs 关联前端交互失败' : 'http.test.mjs 关联服务端接口失败',
    rootCause: category === 'verification_gap' ? '测试脚本语法或断言错误' : '候选代码未满足验收条件',
  };
}

function resolveVerdictAndRouting({ blockingCodeDefects, blockingVerificationGaps, allPassed, complete }) {
  if (!complete) return { routing: 'reverify_same_candidate', verdict: 'incomplete' };
  if (blockingCodeDefects.length > 0) return { routing: 'rework_code', verdict: 'fail' };
  if (blockingVerificationGaps.length > 0) return { routing: 'reverify_same_candidate', verdict: 'fail' };
  if (!allPassed) return { routing: 'rework_code', verdict: 'fail' };
  return { routing: 'accepted', verdict: 'pass' };
}

export function decideReview({ normalizedIssues, executionResult, attempt, complete }) {
  // Deterministic platform guard: never allow "pass" if execution failed!
  if (complete && !executionResult.allPassed) {
    const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
    const appFailure = executionResult.browserSuite.applicationFailures?.length;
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
