import test from 'node:test';
import assert from 'node:assert/strict';
import { canDownload, gateState } from '../frontend/studio/delivery.ts';
import { executionDetail, resultLabel, summarizeCoverage, verifiedCount } from '../frontend/studio/coverage.ts';

test('studio distinguishes functional coverage from missing nonfunctional evidence', () => {
  const coverage = summarizeCoverage({ rows: [
    { reqId: 'A', priority: 'P0', status: 'verified' },
    { reqId: 'B', priority: 'NFR', status: 'untested', reqTitle: '窄屏', executionSummary: '窄屏 · 未复验' },
    { reqId: 'C', isNfr: true, status: 'failed' },
  ] });
  assert.equal(verifiedCount(coverage.functional), 1);
  assert.equal(verifiedCount(coverage.nfr), 0);
  assert.equal(coverage.gaps.length, 2);
  assert.equal(resultLabel(coverage.nfr[0]), '未实测');
  assert.equal(executionDetail(coverage.nfr[0]), '未复验');
  assert.equal(resultLabel(coverage.nfr[1]), '失败');
});

test('the DAG never grants a download based on a ZIP hash or historical pass', () => {
  const accepted = { status: 'passed', routing: 'accepted' };
  const blocked = { engine: 'agentic', status: 'completed', attempts: [accepted, { status: 'failed' }],
    delivery: { sha256: 'old' }, downloadAvailable: true, downloadReady: false };
  assert.equal(canDownload(blocked), false);
  assert.deepEqual(gateState(blocked), { qa: 'failed', zip: 'planned', done: 'failed' });
  const pending = { ...blocked, attempts: [accepted], status: 'running', phase: 'verifying_archive' };
  assert.deepEqual(gateState(pending), { qa: 'passed', zip: 'running', done: 'planned' });
  const failed = { ...pending, status: 'failed', releaseVerification: { status: 'checks_failed' } };
  assert.deepEqual(gateState(failed), { qa: 'passed', zip: 'failed', done: 'failed' });
  const revoked = { ...blocked, attempts: [accepted], releaseVerification: { status: 'checks_passed' } };
  assert.deepEqual(gateState(revoked), { qa: 'passed', zip: 'passed', done: 'failed' });
  assert.equal(canDownload({ ...revoked, downloadReady: true }), true);
  assert.equal(gateState({ ...revoked, downloadReady: true }).done, 'passed');
});
