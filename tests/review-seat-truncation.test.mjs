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

test('a seat with unverified blocking evidence retries alone with file snippets and recovers without killing peer seats', async () => {
  const [affected, unaffected] = REVIEW_SEATS;
  const candidateFiles = [{
    path: 'public/index.html',
    content: '<!doctype html>\n<html>\n<body>\n  <script>alert(1)</script>\n</body>\n</html>\n',
  }];
  const calls = [];
  const receipts = [];
  const llm = { async chat({ purpose, messages }) {
    calls.push({ purpose, prompt: messages.at(-1)?.content ?? '' });
    if (purpose === `review_seat_${affected.id}`) {
      return {
        content: JSON.stringify({
          verdict: 'fail',
          summary: 'CSP inline script violation',
          checklist: [{ item: 'CSP 合规', status: 'fail', note: '存在内联脚本' }],
          issues: [{
            category: 'code_defect', severity: 'blocking', key: 'csp_inline', title: '内联脚本违反 CSP',
            target: 'public/index.html', detail: '禁止内联脚本',
            evidence: { path: 'public/index.html', startLine: 4, endLine: 4, quote: '<script>fabricated_summary()</script>' },
          }],
        }),
        finishReason: 'stop', receipt: { purpose, outputTokens: 80 },
      };
    }
    if (purpose === `review_seat_${affected.id}_evidence_retry`) {
      assert.match(messages.at(-1).content, /4:   <script>alert\(1\)<\/script>/u);
      return {
        content: JSON.stringify({
          verdict: 'fail',
          summary: 'CSP inline script violation',
          checklist: [{ item: 'CSP 合规', status: 'fail', note: '存在内联脚本' }],
          issues: [{
            category: 'code_defect', severity: 'blocking', key: 'csp_inline', title: '内联脚本违反 CSP',
            target: 'public/index.html', detail: '禁止内联脚本',
            evidence: { path: 'public/index.html', startLine: 4, endLine: 4, quote: '  <script>alert(1)</script>' },
          }],
        }),
        finishReason: 'stop', receipt: { purpose, outputTokens: 80 },
      };
    }
    return {
      content: JSON.stringify({ verdict: 'pass', checklist: buildValidReviewChecklist(), issues: [] }),
      finishReason: 'stop', receipt: { purpose, outputTokens: 50 },
    };
  } };
  const opts = {
    llm, requirements: 'Enforce strict CSP.', candidateFiles, httpTestCode: '', browserTestCode: '',
    executionResult: { allPassed: false, http: { ok: true }, browserSuite: { ok: false } },
    resolvedStaticAudit: { lint: { status: 'completed' } }, previousIssues: [], bugTracker: [], receipts,
  };
  const [first, second] = await Promise.all([affected, unaffected].map(seat => runReviewSeat({ ...opts, seat })));
  assert.deepEqual(calls.map(call => call.purpose).sort(), [
    `review_seat_${affected.id}`,
    `review_seat_${affected.id}_evidence_retry`,
    `review_seat_${unaffected.id}`,
  ].sort());
  assert.equal(first.complete, true);
  assert.equal(first.verdict, 'fail');
  assert.equal(first.blockingCount, 1);
  assert.equal(first.issues[0].evidenceStatus, 'verified');
  assert.equal(second.complete, true);
  assert.equal(second.verdict, 'pass');
});
