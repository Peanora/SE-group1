export function decideReview({normalizedIssues,executionResult,attempt,complete}) {
  // Deterministic platform guard: never allow "pass" if execution failed!
  if (complete && !executionResult.allPassed) {
    const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
    if (!hasBlocking) {
      const category = executionResult.scriptSyntaxError ? 'verification_gap' : 'code_defect';
      const firstFail = executionResult.http.failures[0] || executionResult.browserSuite.failures[0];
      normalizedIssues.push({
        bugId: `BUG-R${attempt}-${String(normalizedIssues.length + 1).padStart(2, '0')}`,
        seatId: 'platform_guard',
        category,
        severity: 'blocking',
        sev: 'Sev1',
        key: executionResult.scriptSyntaxError ? 'test_script_syntax' : 'acceptance_test_failure',
        title: firstFail?.name || 'Independent acceptance test failed',
        detail: firstFail?.message || 'Execution did not pass all independent checks.',
        target: executionResult.http.ok ? 'browser.test.mjs' : 'http.test.mjs',
        symptom: firstFail?.message || '自动化验收测试未通过',
        fault: executionResult.http.ok ? 'browser.test.mjs 关联前端交互失败' : 'http.test.mjs 关联服务端接口失败',
        rootCause: category === 'verification_gap' ? '测试脚本语法或断言错误' : '候选代码未满足验收条件',
      });
    }
  }

  const blockingCodeDefects = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'code_defect');
  const blockingVerificationGaps = normalizedIssues.filter(i => i.severity === 'blocking' && i.category === 'verification_gap');
  const advisories = normalizedIssues.filter(i => i.severity === 'advisory');

  let routing = 'accepted';
  let verdict = 'pass';
  if (blockingCodeDefects.length > 0) {
    routing = 'rework_code';
    verdict = 'fail';
  } else if (blockingVerificationGaps.length > 0) {
    routing = 'reverify_same_candidate';
    verdict = 'fail';
  } else if (!executionResult.allPassed) {
    routing = 'rework_code';
    verdict = 'fail';
  }

  if (!complete) { routing = 'reverify_same_candidate'; verdict = 'incomplete'; }
  return {routing,verdict,blockingCodeDefects,blockingVerificationGaps,advisories};
}
