import test from 'node:test';
import assert from 'node:assert/strict';
import { attachIssueEvidence, verifyIssueEvidence } from '../lib/agentic/review/evidence.mjs';
import { normalizeReviewChecklist } from '../lib/agentic/review/checklist.mjs';
import { updateBugTracker } from '../lib/agentic/acceptance/review.mjs';

const commit = 'b'.repeat(40), sourceHash = 'c'.repeat(64);
const files = [{ path: 'src/app.mjs', content: 'export function app() {\n  return 1;\n}\n' }];
const evidence = { path: 'src/app.mjs', startLine: 2, endLine: 2, quote: '  return 1;' };

test('B-3 exact frozen lines preserve commit and source identity without reading model paths', () => {
  const checked = verifyIssueEvidence(evidence, files, { candidateCommit: commit, sourceHash });
  assert.equal(checked.status, 'verified'); assert.equal(checked.candidateCommit, commit);
  assert.equal(checked.sourceHash, sourceHash); assert.equal(checked.quote, evidence.quote);
  for (const changed of [
    { path: '../secret' }, { path: 'C:/secret' }, { path: 'src\\app.mjs' }, { startLine: 0 },
    { startLine: 0.5 }, { endLine: 99 }, { endLine: 1 }, { quote: 'return 1;' }, { quote: '  return 2;' },
  ]) assert.equal(verifyIssueEvidence({ ...evidence, ...changed }, files).status, 'unverified');
  assert.equal(verifyIssueEvidence(evidence, [...files, ...files]).status, 'unverified');
  assert.equal(verifyIssueEvidence(evidence, []).status, 'unverified');
});

test('B-2 invalid status, empty note and all-NA checklists remain incomplete', () => {
  for (const raw of [undefined, [], [{ item: 'x', status: 'sure', note: 'x' }],
    [{ item: 'x', status: 'pass' }], [{ item: 'x', status: 'na', note: 'not applicable' }]]) {
    assert.equal(normalizeReviewChecklist(raw).complete, false);
  }
  assert.equal(normalizeReviewChecklist([{ item: 'x', status: 'fail', note: 'real defect' }]).complete, true);
});

const original = { key: 'empty', bugId: 'BUG-1', status: 'open', originCommit: 'a'.repeat(40),
  regressionTests: [{ suite: 'http', name: '[REQ-1] empty rejected' }], history: [] };
const executionResult = { allPassed: true, sourceHash, sourceUnchanged: true, terminationConfirmed: true,
  http: { ok: true, failed: 0, cases: [{ name: '[REQ-1] empty rejected', passed: true }] } };
const proof = { reviewComplete: true, candidateCommit: commit, sourceHash, executionResult };

test('B-8 linked regression on a new candidate and complete review close exactly once', () => {
  const closed = updateBugTracker([original], { attempt: 2, issues: [], closureEvidence: proof });
  assert.equal(closed[0].status, 'closed'); assert.equal(closed[0].closureEvidence.candidateCommit, commit);
  assert.deepEqual(updateBugTracker(closed, { attempt: 2, issues: [], closureEvidence: proof }), closed);
  assert.equal(original.status, 'open');
  assert.equal(updateBugTracker(closed, { attempt: 3, issues: [{ ...original, evidenceStatus: 'verified' }] })[0].status, 'reopened');
});

test('B-8 failure, skip, stale source, old commit, unknown or unrelated tests cannot close a bug', () => {
  const mutations = [
    value => { value.reviewComplete = false; }, value => { value.candidateCommit = original.originCommit; },
    value => { value.executionResult.sourceHash = 'd'.repeat(64); }, value => { value.executionResult.sourceUnchanged = false; },
    value => { value.executionResult.terminationConfirmed = false; }, value => { value.executionResult.http.ok = false; },
    value => { value.executionResult.http.skipped = true; }, value => { value.executionResult.http.cases[0].passed = false; },
    value => { value.executionResult.http.cases[0].skipped = true; }, value => { value.executionResult.http.cases[0].name = 'unrelated'; },
    value => { value.executionResult.http.cases.push({ ...value.executionResult.http.cases[0] }); },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(proof); mutate(changed);
    assert.equal(updateBugTracker([original], { attempt: 2, issues: [], closureEvidence: changed })[0].status, 'resolved_unverified');
  }
  assert.equal(updateBugTracker([{ ...original, regressionTests: [] }], { issues: [], closureEvidence: proof })[0].status, 'resolved_unverified');
  assert.equal(updateBugTracker([original], { issues: [{ key: original.key, evidenceStatus: 'unverified' }], closureEvidence: proof })[0].status, 'open');
});

test('attachIssueEvidence deterministically relocates unique shifted or trimmed quotes while rejecting fabricated ones', () => {
  const richFiles = [{
    path: 'src/app.mjs',
    content: [
      'export function createApp() {',
      '  const headers = { "content-type": "text/html" };',
      '  if (req.path === "/styles.css") {',
      '    return { status: 404, headers, body: "missing static asset" };',
      '  }',
      '  return { status: 200, headers, body: "<script>inline()</script>" };',
      '}',
    ].join('\n'),
  }];
  const shifted = attachIssueEvidence({
    key: 'csp', severity: 'blocking',
    evidence: { path: 'src/app.mjs', startLine: 4, endLine: 4, quote: '  return { status: 200, headers, body: "<script>inline()</script>" };' },
  }, richFiles, { candidateCommit: commit, sourceHash });
  assert.equal(shifted.evidenceStatus, 'verified');
  assert.equal(shifted.severity, 'blocking');
  assert.equal(shifted.evidence.startLine, 6);
  assert.equal(shifted.evidence.endLine, 6);

  const trimmed = attachIssueEvidence({
    key: 'static', severity: 'blocking',
    evidence: { path: 'src/app.mjs', startLine: 3, endLine: 3, quote: 'return { status: 404, headers, body: "missing static asset" };' },
  }, richFiles, { candidateCommit: commit, sourceHash });
  assert.equal(trimmed.evidenceStatus, 'verified');
  assert.equal(trimmed.evidence.startLine, 4);
  assert.equal(trimmed.evidence.quote, '    return { status: 404, headers, body: "missing static asset" };');

  const fabricated = attachIssueEvidence({
    key: 'fake', severity: 'blocking',
    evidence: { path: 'src/app.mjs', startLine: 4, endLine: 4, quote: '    return { status: 500, body: "invented line" };' },
  }, richFiles, { candidateCommit: commit, sourceHash });
  assert.equal(fabricated.evidenceStatus, 'unverified');
  assert.equal(fabricated.originalSeverity, 'blocking');
  assert.equal(fabricated.severity, 'advisory');
});
