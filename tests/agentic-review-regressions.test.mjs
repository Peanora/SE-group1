import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewCandidateAndTests, updateBugTracker } from '../lib/agentic/acceptance/review.mjs';

const executionResult = { allPassed: true, sourceUnchanged: true, terminationConfirmed: true,
  http: { ok: true, passed: 1, failed: 0, cases: [], failures: [] },
  browserSuite: { ok: true, passed: 1, failed: 0, cases: [], failures: [] } };
const candidateFiles = [{ path: 'src/app.mjs', content: 'export const value = 1;\n' }];
const llm = parsed => ({ chat: async () => ({ content: JSON.stringify(parsed) }) });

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
