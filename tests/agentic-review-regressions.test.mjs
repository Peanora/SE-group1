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
