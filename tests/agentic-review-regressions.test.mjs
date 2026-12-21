import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewCandidateAndTests, updateBugTracker } from '../lib/agentic/acceptance/review.mjs';

const executionResult = { allPassed: true, sourceUnchanged: true, terminationConfirmed: true,
  http: { ok: true, passed: 1, failed: 0, cases: [], failures: [] },
  browserSuite: { ok: true, passed: 1, failed: 0, cases: [], failures: [] } };
const candidateFiles = [{ path: 'src/app.mjs', content: 'export const value = 1;\n' }];
const llm = parsed => ({ chat: async () => ({ content: JSON.stringify(parsed) }) });

test('final review routes a functional defect without demanding a transcript of source lines', async () => {
  const issue = { category: 'code_defect', severity: 'blocking', key: 'value', title: 'Wrong value',
    detail: 'Expected 2, exported 1.', target: 'src/app.mjs' };
  const input = {
    requirements: 'Return 2', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult,
    candidateCommit: 'b'.repeat(40), sourceHash: 'c'.repeat(64),
  };
  const failure = await reviewCandidateAndTests({
    ...input, llm: llm({ verdict: 'fail', summary: 'Return value does not match.', issues: [issue] }),
  });
  assert.equal(failure.reviewMode, 'single_agent');
  assert.equal(failure.routing, 'rework_code');
  assert.equal(failure.blockingCodeDefects[0].key, issue.key);
  assert.notEqual(failure.blockingCodeDefects[0].evidenceStatus, 'verified');
  assert.equal(failure.metrics.errTotal, 0);
  const pass = await reviewCandidateAndTests({
    ...input, llm: llm({ verdict: 'pass', summary: 'Corrected return value.', issues: [] }),
    candidateFiles: [{ path: 'src/app.mjs', content: 'export const value = 2;\n' }],
    attempt: 2, bugTracker: failure.bugTracker, candidateCommit: 'd'.repeat(40), sourceHash: 'e'.repeat(64),
  });
  assert.equal(pass.routing, 'accepted');
  assert.equal(pass.openBlockingIssues, 0);
});

test('final review rejects a malformed decision and cannot override an actual failed test or fatal lint', async () => {
  const review = (reply, extra = {}) => reviewCandidateAndTests({
    llm: llm(reply), requirements: 'Return a number', candidateFiles, httpTestCode: '', browserTestCode: '',
    executionResult, ...extra,
  });
  const good = { verdict: 'pass', summary: 'Checked the candidate.', issues: [] };
  for (const reply of [{ ...good, verdict: 'maybe' }, { ...good, issues: {} }, { ...good, verdict: 'fail' }]) {
    assert.equal((await review(reply)).complete, false);
  }
  for (const issue of [null, {}, { category: 'code_defect', title: ' ' }, { category: 'unknown', title: 'Unknown' }]) {
    const invalid = await review({ ...good, issues: [issue] });
    assert.equal(invalid.complete, false);
    assert.equal(invalid.openBlockingIssues, 0);
    assert.notEqual(invalid.routing, 'rework_code');
  }
  const failed = await review(good, { executionResult: {
    ...executionResult, allPassed: false, http: { ok: false, failed: 1, failures: [{ name: 'value' }] },
  } });
  assert.equal(failed.routing, 'rework_code');
  assert.equal(failed.blockingCodeDefects[0].key, 'acceptance_test_failure');
  const invalid = await review(good, { candidateFiles: [{ path: 'src/app.mjs', content: 'export const = ;' }] });
  assert.equal(invalid.routing, 'rework_code');
  assert.ok(invalid.blockingCodeDefects.some(i => i.key.startsWith('eslint:')));
});

test('final review keeps a previously verified bug open when the reviewer reports it again', async () => {
  const issue = { key: 'missing_validation', category: 'code_defect', severity: 'blocking', title: 'Still accepts empty input' };
  const bug = { ...issue, originCommit: 'a'.repeat(40), status: 'resolved_unverified', history: [],
    regressionTests: [{ suite: 'http', name: 'validation' }] };
  const sourceHash = 'c'.repeat(64);
  const repeated = await reviewCandidateAndTests({
    llm: llm({ verdict: 'fail', summary: issue.title, issues: [issue] }),
    requirements: 'Validate input', candidateFiles, httpTestCode: '', browserTestCode: '',
    candidateCommit: 'b'.repeat(40), sourceHash, attempt: 2, bugTracker: [bug],
    executionResult: { ...executionResult, sourceHash,
      http: { ...executionResult.http, cases: [{ name: 'validation', passed: true }] } },
  });
  assert.equal(repeated.routing, 'rework_code');
  assert.equal(repeated.bugTracker[0].status, 'reopened');
  assert.equal(repeated.pendingBugVerification.length, 1);
});

test('B-2 a missing checklist is not_provided and cannot authorize delivery', async () => {
  const result = await reviewCandidateAndTests({ llm: llm({ verdict: 'pass', issues: [] }),
    requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult, parallelSeats: false });
  assert.equal(result.verdict, 'incomplete');
  assert.equal(result.seats[0].checklistStatus, 'not_provided');
  assert.equal(result.seats[0].checklist[0].status, 'not_provided');
  assert.equal(result.openBlockingIssues, 0);
  assert.notEqual(result.routing, 'accepted');
});

test('B-3 an ungrounded blocking finding is unverified and is not counted as a defect', async () => {
  const result = await reviewCandidateAndTests({ llm: llm({ verdict: 'fail',
    checklist: [{ item: '边界', status: 'pass', note: '检查源码' }],
    issues: [{ key: 'made-up', severity: 'blocking', target: 'src/app.mjs', title: '错误',
      evidence: { path: 'src/app.mjs', startLine: 900, endLine: 900, quote: 'not present' } }] }),
    requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult, parallelSeats: false });
  assert.equal(result.issues[0].evidenceStatus, 'unverified');
  assert.equal(result.openBlockingIssues, 0);
  assert.equal(result.metrics.errTotal, 0);
  assert.notEqual(result.routing, 'accepted');
});

test('partial incomplete panel routes to rework_code when verified blocking code_defect exists while keeping complete=false', async () => {
  let seatCall = 0;
  const panelLlm = {
    async chat() {
      seatCall += 1;
      if (seatCall === 1) {
        return {
          content: JSON.stringify({
            verdict: 'fail',
            summary: '发现已证实代码缺陷',
            checklist: [{ item: '核心逻辑', status: 'fail', note: '返回常量错误' }],
            issues: [{
              key: 'wrong-return', category: 'code_defect', severity: 'blocking',
              title: '核心逻辑错误', target: 'src/app.mjs:1', detail: '返回值不符合需求',
              evidence: { path: 'src/app.mjs', startLine: 1, endLine: 1, quote: 'export const value = 1;' },
            }],
          }),
          receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
        };
      }
      return {
        content: JSON.stringify({
          verdict: 'fail',
          summary: '引用不匹配导致本席 incomplete',
          checklist: [{ item: '架构', status: 'fail', note: '行号错位' }],
          issues: [{
            key: 'bad-quote', category: 'code_defect', severity: 'blocking',
            title: '行号偏差', target: 'src/app.mjs:1', detail: '引用不精确',
            evidence: { path: 'src/app.mjs', startLine: 1, endLine: 1, quote: 'export const ok = 2;' },
          }],
        }),
        receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
      };
    },
  };
  const result = await reviewCandidateAndTests({
    llm: panelLlm, requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '',
    executionResult, parallelSeats: true,
  });
  assert.equal(result.complete, false);
  assert.equal(result.routing, 'rework_code');
  assert.equal(result.verdict, 'fail');
  assert.ok(result.blockingCodeDefects.some(i => i.key === 'wrong-return' && i.evidenceStatus === 'verified'));
});

test('B-8 disappearance without same-candidate passing tests cannot close a bug', () => {
  const old = [{ key: 'empty', status: 'open', openedInAttempt: 1, history: [] }];
  const next = updateBugTracker(old, { attempt: 2, issues: [] });
  assert.equal(next[0].status, 'resolved_unverified');
  assert.equal(next[0].closedInAttempt, undefined);
  assert.equal(old[0].status, 'open');
});

test('unverified non-blocking documentation advice does not invalidate a complete review', async () => {
  const result = await reviewCandidateAndTests({ llm: llm({ verdict: 'fail',
    checklist: [{ item: '接口实现', status: 'pass', note: '固定夹具的 value 导出与需求一致；仅建议补文档。' }],
    issues: [{ category: 'documentation_evidence', severity: 'blocking', key: 'readme',
      title: '补充文档示例', target: 'README.md' }] }),
    requirements: '返回数字', candidateFiles, httpTestCode: '', browserTestCode: '', executionResult, parallelSeats: false });
  assert.equal(result.complete, true);
  assert.equal(result.routing, 'accepted');
  assert.equal(result.advisories[0].evidenceStatus, 'unverified');
  assert.equal(result.advisories[0].severity, 'advisory');
  assert.equal(result.metrics.errTotal, 0);
});

test('a disappeared blocking code defect cannot authorize delivery until its linked regression passes on a new commit', async () => {
  const sourceHash = 'c'.repeat(64), candidateCommit = 'b'.repeat(40);
  const bug = { key: 'missing_validation', category: 'code_defect', severity: 'blocking',
    status: 'open', originCommit: 'a'.repeat(40), history: [],
    regressionTests: [{suite:'http',name:'rejects empty input'}] };
  const input = {llm:llm({verdict:'pass',issues:[],checklist:[{item:'边界',status:'pass',note:'固定夹具代码已复核。'}]}),
    requirements:'返回数字',candidateFiles,httpTestCode:'',browserTestCode:'',executionResult:{...executionResult,sourceHash},
    parallelSeats:false,bugTracker:[bug],candidateCommit,sourceHash,attempt:2};
  const unresolved = await reviewCandidateAndTests(input);
  assert.equal(unresolved.bugTracker[0].status,'resolved_unverified');
  assert.equal(unresolved.complete,false);
  assert.notEqual(unresolved.routing,'accepted');
  assert.equal(unresolved.pendingBugVerification[0].key,bug.key);
  assert.match(unresolved.reportMarkdown,/missing_validation/u);
  assert.match(unresolved.reportMarkdown,/不得自动改写源码或测试/u);
  assert.equal(unresolved.blockingCodeDefects.length,0,'缺少关闭证据不应凭空派发编码返工');
  const resolved = await reviewCandidateAndTests({...input,executionResult:{...input.executionResult,
    http:{...executionResult.http,cases:[{name:'rejects empty input',passed:true}]}}});
  assert.equal(resolved.bugTracker[0].status,'closed');
  assert.equal(resolved.pendingBugVerification.length,0);
  assert.equal(resolved.routing,'accepted');
});

test('Review can dispute a healer opinion with a specific verification gap but cannot discard a runtime error', async () => {
  const { decideReview } = await import('../lib/agentic/review/decision.mjs');
  const route = (stage, target = 'browser.test.mjs') => {
    const result = { ...executionResult, allPassed: false, browserSuite: {
      ...executionResult.browserSuite, ok: false, applicationFailures: [{ stage, name: 'counter', message: 'incorrect value' }],
    } };
    return decideReview({ executionResult: result, complete: true, attempt: 1,
      normalizedIssues: [{ severity: 'blocking', category: 'verification_gap', key: 'unit', target }] }).routing;
  };
  assert.equal(route('debug'), 'reverify_same_candidate');
  assert.equal(route('debug', 'http.test.mjs'), 'rework_code');
  assert.equal(route('authoring'), 'rework_code');
  assert.equal(route(undefined), 'rework_code');
});

test('generic platform guard labels do not conflate different failed actions or checks', async () => {
  const { defectSignature } = await import('../lib/agentic/nodes/acceptance.mjs');
  const signature = (name, message) => defectSignature({
    review: { blockingCodeDefects: [{ key: 'acceptance_test_failure' }] },
    execution: { browserSuite: { failures: [{ name, message }] } },
  });
  assert.notEqual(signature('submit', '401'), signature('return', '401'));
  assert.notEqual(signature('submit', '401'), signature('submit', 'undefined'));
  assert.equal(signature('submit', '401'), signature('submit', '401'));
});
