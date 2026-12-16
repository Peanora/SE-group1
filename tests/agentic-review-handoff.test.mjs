import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { rewindCheckpoint } from '../lib/agentic/delivery/checkpoint.mjs';
import { decideReview, issueSuite } from '../lib/agentic/review/decision.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const name = '[TM-002] list after many successful writes';
const gap = {
  key: 'wrong_status', title: 'The success path asserts an error', category: 'verification_gap',
  severity: 'blocking', target: 'http.test.mjs:20-51（TM-002）', detail: 'Verify all inserted rows instead.',
};
const browserGap = { ...gap, key: 'filters', target: 'browser.test.mjs:31-54、80-91（TM-006）' };
const scripts = {
  httpTestCode: 'sealed http', httpHash: hash('sealed http'),
  browserTestCode: 'sealed browser', browserHash: hash('sealed browser'),
};
const previous = {
  attemptId: 'attempt-1', http: { scriptHash: scripts.httpHash, cases: [{ name, passed: true, line: 20 }] },
  review: { complete: true, blockingVerificationGaps: [gap, browserGap] },
};

test('retrying a draft keeps specific test disputes across intervening rework without replacing either suite', () => {
  const checkpoint = {
    greenfieldSnapshot: { codingDraft: { feedback: { reason: 'interrupted' }, scripts },
      attempts: [previous, { attemptId: 'attempt-2', status: 'coding_failed' }] },
    priorArtifacts: [{ name: 'e2e-tests-r1.test.mjs', content: scripts.browserTestCode, nodeId: 'e2e_test' }],
  };
  const next = rewindCheckpoint(checkpoint, 'coding').greenfieldSnapshot.codingDraft;
  assert.deepEqual(next.feedback.reviewGaps?.map(i => i.key), [gap.key, browserGap.key]);
  assert.equal(next.feedback.reason, 'interrupted');
  assert.equal(next.scripts.httpTestCode, scripts.httpTestCode);
  assert.equal(next.scripts.browserTestCode, scripts.browserTestCode);
  assert.equal(next.scripts.httpHash, scripts.httpHash);
  assert.equal(scripts.reviewGaps, undefined);
  assert.equal(issueSuite({ target: 'http.test.mjs:20-51 / browser.test.mjs' }), null);
  assert.equal(issueSuite({ target: 'src/http.test.mjs:20' }), null);
  const stale = structuredClone(checkpoint);
  stale.greenfieldSnapshot.codingDraft.scripts.httpTestCode = 'different';
  stale.priorArtifacts[0].content = 'wrong browser';
  assert.equal(rewindCheckpoint(stale, 'coding').greenfieldSnapshot.codingDraft.feedback.reviewGaps, undefined);
});

test('a disputed regression stays blocked and requires both independent reviews to identify that exact case', () => {
  const evaluate = (overrides = {}, issue = gap) => decideReview({
    attempt: 2, complete: true, normalizedIssues: [{ ...issue }],
    executionResult: { allPassed: false, http: { ok: false, regressions: [name], disputed: [name],
      cases: [{ name, line: 20, passed: false }], failures: [{ name }], ...overrides },
    browserSuite: { ok: true, failures: [] } },
  });
  const disputed = evaluate();
  assert.equal(disputed.routing, 'reverify_same_candidate');
  assert.equal(disputed.verdict, 'fail');
  assert.equal(disputed.blockingVerificationGaps.length, 1);
  assert.equal(evaluate({ disputed: [] }).routing, 'rework_code');
  assert.equal(evaluate({}, browserGap).routing, 'rework_code');
  assert.equal(evaluate({}, { ...gap, evidenceStatus: 'unverified' }).routing, 'rework_code');
  assert.equal(evaluate({}, { ...gap, target: 'http.test.mjs:21-54' }).routing, 'rework_code');
  assert.equal(evaluate({ cases: [{ name, line: 20 }, { name, line: 20 }] }).routing, 'rework_code');
  const mixed = evaluate({ regressions: [name, 'existing contract'] });
  assert.equal(mixed.routing, 'rework_code');
  assert.deepEqual(mixed.blockingCodeDefects[0].regressionTests, [{ suite: 'http', name: 'existing contract' }]);
});

test('only a completed, same-script review can contribute test concerns to the next reviewer', async () => {
  const { retainReviewGaps, reviewContext, disputedRegressions } = await import('../lib/agentic/review/concerns.mjs');
  const retained = retainReviewGaps(scripts, [previous]);
  assert.deepEqual(reviewContext([], retained).map(i => i.key), [gap.key]);
  assert.deepEqual(reviewContext([gap], retained), [gap]);
  assert.deepEqual(reviewContext([], { ...retained, httpHash: hash('changed') }), []);
  const incomplete = { ...previous, review: { ...previous.review, complete: false } };
  assert.deepEqual(retainReviewGaps(scripts, [incomplete]), scripts);
  const failed = { regressions: [name, 'other'] };
  assert.deepEqual(disputedRegressions(previous, failed), [name]);
  assert.deepEqual(disputedRegressions(incomplete, failed), []);
});

test('coder HTTP replay reports actual counts and never converts an incomplete or disputed run into a pass', async () => {
  const { summarizeHttpReplayOutcome } = await import('../lib/agentic/coder/stage-loop.mjs');
  const messages = [];
  const ctx = { tracer: { log: (...items) => messages.push(items.at(-1)) }, draftFeedback: { reviewGaps: [gap] } };
  const interrupted = { ok: false, passed: 22, failed: 42,
    failures: Array.from({ length: 42 }, (_, i) => ({ name: 'case-' + i, message: 'runner stopped' })) };
  assert.equal(summarizeHttpReplayOutcome(ctx, interrupted).advisoryOnly, false);
  assert.match(messages.at(-1), /42 项失败（22 通过）/u);
  assert.equal(summarizeHttpReplayOutcome(ctx, { ok: false, passed: 1, failures: [] }).ok, false);
  const disputed = { ok: false, passed: 62, failed: 1, cases: [{ name, line: 20 }], failures: [{ name }] };
  const outcome = summarizeHttpReplayOutcome(ctx, disputed);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.advisoryOnly, true);
  assert.equal(outcome.failed, 1);
  assert.equal(summarizeHttpReplayOutcome(ctx, { ok: true, passed: 63, failed: 0 }).ok, true);
});

test('preflight reuse is scoped to one coder, exact script and unchanged verified source', async () => {
  const { runReworkHttpVerification } = await import('../lib/agentic/coder/stage-loop.mjs');
  const ctx = { frozenRepair: true, failedHttpNames: ['test'], previousHttpTestCode: 'original' };
  let count = 0;
  const run = async (sourceHash, overrides = {}) => runReworkHttpVerification(ctx, sourceHash, async options => {
    count++;
    assert.equal(options.timeoutMs, undefined);
    assert.equal(options.runBrowser, false);
    return { sourceHash, sourceUnchanged: true, terminationConfirmed: true,
      allPassed: true, http: { ok: true, passed: 63, failed: 0 }, ...overrides };
  });
  assert.equal((await run('one')).ok, true);
  assert.equal((await run('one')).reused, true);
  assert.equal(count, 1);
  await run('two');
  ctx.previousHttpTestCode = 'other';
  assert.equal((await run('two')).reused, undefined);
  assert.equal(count, 3);
  assert.equal((await run('three', { terminationConfirmed: false })).ok, false);
  assert.equal((await run('three', { sourceUnchanged: false })).ok, false);
  assert.equal((await run('three', { sourceHash: 'stale' })).ok, false);
  await run('three', { allPassed: false, http: { ok: false, failed: 1, failures: [{ name }] } });
  assert.equal((await run('three')).reused, undefined);
  assert.equal(count, 8);
  ctx.combinedSignal = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(run('three'), /cancelled/u);
  assert.equal(count, 8);
});

test('rework reserves the original test window without increasing calls or overriding an explicit deadline', async t => {
  const { allocateCodingBudget, AGENTIC_BUDGET } = await import('../lib/agentic/nodes/context.mjs');
  const ctx = { limits: { ...AGENTIC_BUDGET }, totalCalls: 27, budgetOverrides: {},
    controller: new AbortController(), startedAt: Date.now(), codingDraft: { taskId: null } };
  t.after(() => clearTimeout(ctx.timer));
  const defaults = allocateCodingBudget(ctx, 0);
  const allowed = ctx.limits.maxTotalCalls;
  const httpTestCode = Array.from({ length: 63 }, (_, i) => 'test("case-' + i + '",()=>{});').join('\n');
  ctx.previousScripts = { httpTestCode };
  const replay = allocateCodingBudget(ctx, 0);
  assert.equal(replay.timeoutMs, defaults.timeoutMs + 534000);
  assert.equal(replay.maxTurns, defaults.maxTurns);
  assert.equal(ctx.limits.maxTotalCalls, allowed);
  ctx.budgetOverrides = { timeoutMs: 1000 };
  ctx.limits.timeoutMs = 1000;
  allocateCodingBudget(ctx, 0);
  assert.equal(ctx.limits.timeoutMs, 1000);
});
