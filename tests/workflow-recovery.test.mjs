import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { buildReviewScope } from '../lib/agentic/review/scope.mjs';
import { buildReworkFeedback } from '../lib/agentic/nodes/acceptance.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const name = 'all rows fit after pagination';
const candidateCommit = 'baseline', sourceHash = 'baseline-sha';
const httpTestCode = ['test("rows", async () => {', '  const result = await list();',
  '  assert.equal(result.status, 500);', '});', ...Array(15).fill('// padding'), '// unrelated detail'].join('\n');
const browserTestCode = 'test("render", async () => {});';
const httpHash = hash(httpTestCode), browserHash = hash(browserTestCode);
const issue = { category: 'verification_gap', key: 'wrong-list-status', severity: 'blocking',
  title: 'A success should not return a server error', evidenceStatus: 'verified', target: 'http.test.mjs:1-4',
  caseName: name, scriptHash: httpHash, confirmations: [{ commit: candidateCommit, source: sourceHash }] };
const scripts = { httpTestCode, browserTestCode, httpHash, browserHash, reviewGaps: [issue] };
const previous = { candidateCommit, sourceHash, http: { scriptHash: httpHash }, browser: { scriptHash: browserHash },
  review: { complete: true, candidateCommit, sourceHash } };
const execution = { allPassed: false, sourceUnchanged: true, terminationConfirmed: true,
  http: { cases: [{ name, passed: false, line: 1 }], failures: [{ name, message: '200 != 500' }] } };
const guard = { key: 'prior_contract_regression', seatId: 'platform_guard', category: 'code_defect',
  regressionTests: [{ suite: 'http', name }], detail: 'restore 500' };
const acceptance = { scripts, execution, review: { complete: true, blockingCodeDefects: [guard, { key: 'real', title: 'missing last item' }] } };

test('mixed failures preserve the disputed assertion for replay without instructing Dev to reproduce an error', () => {
  const feedback = buildReworkFeedback(2, acceptance);
  assert.deepEqual(feedback.blockingIssues.map(i => i.key), ['real']);
  assert.deepEqual(feedback.httpFailures, []);
  assert.deepEqual(feedback.disputedHttp, [name]);
  assert.doesNotMatch(JSON.stringify(feedback), /restore 500/u);
  const changed = buildReworkFeedback(2, { ...acceptance, scripts: { ...scripts, httpTestCode: 'other' } });
  assert.equal(changed.httpFailures.length, 1);
  const sameName = { ...execution, http: { ...execution.http, cases: [...execution.http.cases, ...execution.http.cases] } };
  assert.equal(buildReworkFeedback(2, { ...acceptance, execution: sameName }).httpFailures.length, 1);
});

test('incremental triage includes the unchanged assertion and dependent consumer, without unrelated test text', () => {
  const previousFiles = [{ path: 'http.test.mjs', content: httpTestCode }, { path: 'browser.test.mjs', content: browserTestCode },
    { path: 'src/index.js', content: "import {list} from './list.js';\nexport const start = list;" },
    { path: 'src/list.js', content: 'export function list() { return 500; }' }];
  const candidateFiles = structuredClone(previousFiles);
  candidateFiles.at(-1).content = 'export function list() { return 200; }';
  const plan = { previousFiles, candidateFiles, baseCommit: candidateCommit, candidateCommit: 'b',
    focus: { base: candidateCommit, ranges: [{ path: 'http.test.mjs', start: 1, end: 4 }] } };
  const scope = buildReviewScope(plan);
  assert.equal(scope.focused, true);
  assert.equal(scope.mode, 'incremental');
  assert.deepEqual(scope.changes.map(c => c.path), ['src/list.js']);
  const text = scope.files.map(f => f.content).join('\n');
  assert.match(text, /result.status, 500/u);
  assert.match(text, /start = list/u);
  assert.doesNotMatch(text, /unrelated detail/u);
  assert.equal(buildReviewScope({ ...plan, baseCommit: 'different' }).mode, 'full');
  candidateFiles[0].content += '\n// new assertion';
  assert.equal(buildReviewScope(plan).mode, 'full');
});

test('focused replay requires bound, unchanged scripts and a failed execution with clean termination', async () => {
  const { triageFocus } = await import('../lib/agentic/review/focus.mjs');
  const focus = triageFocus(previous, scripts, execution);
  assert.deepEqual(focus.ranges, [{ path: 'http.test.mjs', start: 1, end: 4 }]);
  assert.equal(triageFocus(previous, { ...scripts, replayEvidence: {} }, execution), undefined);
  assert.equal(triageFocus({ ...previous, sourceHash: 'wrong' }, scripts, execution), undefined);
  for (const delta of [{ terminationConfirmed: false }, { allPassed: true }, { sourceUnchanged: false }])
    assert.equal(triageFocus(previous, scripts, { ...execution, ...delta }), undefined);
});

test('recovery distinguishes a real repair, unresolved test, stalled defect, incomplete proof, and exhausted attempts', async () => {
  const { recoveryDecision } = await import('../lib/agentic/workflow/recovery.mjs');
  const ctx = { attemptNumber: 2, limits: { maxCodeAttempts: 3 } };
  const choose = (update = {}, change = {}) => recoveryDecision({ ...ctx, ...change }, { ...acceptance, ...update }, 'one', 3).action;
  assert.equal(choose(), 'split');
  assert.equal(choose({ review: { complete: true, blockingCodeDefects: [guard] } }), 'hold_dispute');
  assert.equal(choose({ reviewIncomplete: true }), 'hold_review');
  assert.equal(choose({ stalled: true }), 'hold_tests');
  assert.equal(choose({}, { lastDefectSig: 'one', lastAcceptancePassed: 3 }), 'stop_repeated');
  assert.equal(choose({}, { lastDefectSig: 'one', lastAcceptancePassed: 2 }), 'split');
  assert.equal(choose({}, { attemptNumber: 3 }), 'hold_budget');
});

test('draft recovery stops on identical unchanged failure and never overrides an ineligible retry', async () => {
  const { planDraftRecovery } = await import('../lib/agentic/workflow/recovery.mjs');
  const ctx = { codingDraft: { sourceHash: 'x' } };
  const coding = { error: 'self-check failed', staticBlockers: [{ file: 'app.mjs' }] };
  const decision = planDraftRecovery(ctx, coding, true);
  assert.equal(decision.action, 'repair_draft');
  ctx.recoveries = [{ ...decision, nodeId: 'coding' }];
  assert.equal(planDraftRecovery(ctx, coding, true).action, 'hold_draft');
  ctx.codingDraft.sourceHash = 'y';
  assert.equal(planDraftRecovery(ctx, coding, true).action, 'repair_draft');
  assert.equal(planDraftRecovery(ctx, coding, false).action, 'hold_draft');
});

test('resume from a frozen candidate preserves and partitions mixed failures consistently through draft recovery', async () => {
  const { rewindCheckpoint, freezeExecution } = await import('../lib/agentic/delivery/checkpoint.mjs');
  const { computeSourceHash } = await import('../lib/agentic/coder/workspace.mjs');
  const { draftFeedback } = await import('../lib/agentic/nodes/coding.mjs');
  const files = [{ path: 'src/app.mjs', content: 'export const createApp = () => ({});' }];
  const candidate = { status: 'completed', candidateCommit: 'c'.repeat(40), sourceHash: computeSourceHash(files), files };
  const code = 'import test from "node:test"; import assert from "node:assert/strict"; import { requestJson } from "./harness.mjs"; test("[REQ-001] ok", async () => { const r = await requestJson("/"); assert.equal(r.status, 200); });';
  const stage = { nodeId: 'api_test', candidateCommit: candidate.candidateCommit,
    scripts: { httpTestCode: code, httpHash: hash(code) }, execution: { ...execution, sourceHash: candidate.sourceHash } };
  const last = { ...candidate, routing: 'rework_code', http: { ...execution.http, scriptHash: hash(code) },
    review: { ...acceptance.review, blockingVerificationGaps: [issue],
      candidateCommit: candidate.candidateCommit, sourceHash: candidate.sourceHash } };
  const restore = () => {
    const saved = freezeExecution({ lastCoding: candidate, acceptanceStage: stage, attemptNumber: 1 });
    return rewindCheckpoint({ greenfieldSnapshot: { execution: saved, attempts: [last] } }, 'coding').greenfieldSnapshot.codingDraft;
  };
  const draft = restore();
  assert.equal(draft.scripts.httpTestCode, code);
  assert.deepEqual(draft.feedback.http, []);
  assert.deepEqual(draft.feedback.disputedHttp, [name]);
  assert.deepEqual(draft.feedback.blockingIssues.map(x => x.key), ['real']);
  const nested = draftFeedback({ codingDraft: draft }, { error: 'probe_browser: repair' });
  assert.deepEqual(nested.previousReview.disputedHttp, [name]);
  last.http.scriptHash = 'stale';
  assert.deepEqual(restore().feedback.http, execution.http.failures);
});
