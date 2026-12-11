import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewSeat } from '../lib/agentic/review/seats.mjs';
import { REVIEW_SEATS } from '../lib/agentic/prompts/review.mjs';
import { buildValidReviewChecklist } from './helpers/b-review-fixtures.mjs';

for (const truncateRetry of [false, true]) {
  test(`a truncated seat retries alone and ${truncateRetry ? 'stays incomplete' : 'completes'}`, async () => {
    const [affected, unaffected] = REVIEW_SEATS;
    const affectedPurpose = `review_seat_${affected.id}`;
    const calls = [];
    const receipts = [];
    const llm = { async chat({ purpose, maxOutputTokens }) {
      calls.push({ purpose, maxOutputTokens });
      const length = purpose === affectedPurpose && (truncateRetry || calls.filter(call => call.purpose === purpose).length === 1);
      const finishReason = length ? 'length' : 'stop';
      return {
        // Even parseable output must stay incomplete if the provider reports truncation.
        content: JSON.stringify({ verdict: 'pass', checklist: buildValidReviewChecklist(), issues: [] }),
        finishReason, receipt: { purpose, finishReason, outputTokens: 100 },
      };
    } };
    const opts = {
      llm, requirements: 'Verify status.', candidateFiles: [], httpTestCode: '', browserTestCode: '',
      executionResult: { allPassed: true, http: { ok: true }, browserSuite: { ok: true } },
      resolvedStaticAudit: { lint: { status: 'completed' } }, previousIssues: [], bugTracker: [], receipts,
    };
    const [first, second] = await Promise.all([affected, unaffected].map(seat => runReviewSeat({ ...opts, seat })));
    assert.deepEqual(calls.filter(call => call.purpose === affectedPurpose).map(call => call.maxOutputTokens), [6144, 8192]);
    assert.deepEqual(calls.filter(call => call.purpose !== affectedPurpose).map(call => call.maxOutputTokens), [6144]);
    assert.equal(receipts.length, 3);
    assert.equal(second.verdict, 'pass');
    assert.equal(first.complete, !truncateRetry);
    assert.equal(first.verdict, truncateRetry ? 'incomplete' : 'pass');
  });
}
