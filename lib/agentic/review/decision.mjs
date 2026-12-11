import { inspectAcceptanceFragments } from '../acceptance/fragments.mjs';
import { isImplementationFile } from './evidence.mjs';

function buildPlatformGuardIssue(executionResult, attempt, nextIndex) {
  const category = executionResult.scriptSyntaxError ? 'verification_gap' : 'code_defect';
  const firstFail = executionResult.http.failures[0] || executionResult.browserSuite.failures[0];
  const isBrowserFailure = executionResult.browserSuite.ok === false && executionResult.http.ok !== false;
  return {
    bugId: `BUG-R${attempt}-${String(nextIndex).padStart(2, '0')}`,
    seatId: 'platform_guard',
    category,
    severity: 'blocking',
    sev: 'Sev1',
    key: executionResult.scriptSyntaxError ? 'test_script_syntax' : 'acceptance_test_failure',
    title: firstFail?.name || 'Independent acceptance test failed',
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

export function reviewIssueKey(issue) {
  return `${issue.category}:${issue.key}`;
}

function bindVerificationGap(issue, scripts) {
  if (issue.regressionTests?.length || issue.missingTestCaseIds?.length || !scripts) return issue;
  const kind = { 'http.test.mjs': 'http', 'browser.test.mjs': 'browser' }[issue.evidence?.path];
  if (!kind) return issue;
  const code = kind === 'http' ? scripts.httpTestCode : scripts.browserTestCode;
  const matches = inspectAcceptanceFragments(code, kind).fragments.filter(fragment =>
    fragment.startLine <= issue.evidence.startLine && issue.evidence.endLine <= fragment.endLine);
  return matches.length === 1 ? {
    ...issue,
    regressionTests: [{ suite: kind === 'http' ? 'http' : 'browserSuite', name: matches[0].name }],
  } : issue;
}

function failedSuiteCases(result) {
  const failures = [...(result.failures ?? [])];
  for (const item of result.cases ?? []) {
    if (item.passed === false && !item.skipped && !item.todo && !failures.some(failure => failure.name === item.name)) failures.push(item);
  }
  return failures.length ? failures : [{ name: 'suite execution' }];
}

export function buildReviewWorklist(review, execution, scripts) {
  if (!review.complete || review.skipped) return null;
  const codeItems = review.blockingCodeDefects.filter(issue => issue.evidenceStatus === 'verified'
    && typeof issue.evidence?.path === 'string' && isImplementationFile(issue.evidence));
  const verificationGaps = review.blockingVerificationGaps.map(issue => bindVerificationGap(issue, scripts));
  if (codeItems.length < 2 && !(codeItems.length && verificationGaps.length)) return null;
  for (const suite of ['http', 'browserSuite']) {
    const result = execution[suite];
    if (result?.ok !== false) continue;
    for (const [index, failure] of failedSuiteCases(result).entries()) {
      const explained = [...codeItems, ...verificationGaps].some(issue =>
        issue.regressionTests?.some(ref => ref?.suite === suite && ref.name === failure.name));
      if (!explained) verificationGaps.push({
        category: 'verification_gap', key: `unexplained:${suite}:${index}:${failure.name}`,
        regressionTests: [{ suite, name: failure.name }], unexplained: true,
      });
    }
  }
  const keyed = issues => Array.from(new Map(issues.map(issue => [
    reviewIssueKey(issue), { ...issue, issueKey: reviewIssueKey(issue), status: 'open' },
  ])).values());
  return { codeItems: keyed(codeItems), verificationGaps: keyed(verificationGaps) };
}

export function decideReview({ normalizedIssues, executionResult, attempt, complete }) {
  // Deterministic platform guard: never allow "pass" if execution failed!
  if (complete && !executionResult.allPassed) {
    const hasBlocking = normalizedIssues.some(i => i.severity === 'blocking');
    if (!hasBlocking) {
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
