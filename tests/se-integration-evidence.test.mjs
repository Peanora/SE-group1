import test from 'node:test';
import assert from 'node:assert/strict';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { canDownloadDelivery } from '../lib/agentic/delivery/release-policy.mjs';

test('a module export is not an unrequested business export, but a data export still is', async () => {
  const { evaluateItemEvidenceSupport } = await import('../lib/agentic/evidence-grounding.mjs');
  const check = requirement => evaluateItemEvidenceSupport({
    item: { title: '新增 triple', requirement },
    citedSegments: [{ id: 'SRC-02', text: '为 calc.mjs 增加 triple(n) 函数并补齐单元测试。' }],
  });
  const declaration = 'export const triple = n => n * 3';
  assert.equal(check(declaration).status, 'verified');
  assert.equal(check(declaration + '，允许用户导出订单').status, 'unsupported');
  assert.equal(check(declaration + ' and export orders').status, 'unsupported');
});

test('retry and restart preserve the source round even when attempts repeat or fail before testing', () => {
  const t = createPipelineTracer();
  t.startNode('api_test', { attempt: 1 });
  t.finishNode('api_test', { status: 'failed', testSuite: { passed: 1, failed: 1 } });
  const recovered = createPipelineTracer({ initialNodeTraces: t.snapshot() });
  const current = () => recovered.snapshot().api_test;
  assert.equal(current().testSuiteCurrent, true);
  recovered.startNode('api_test', { attempt: 1 });
  assert.equal(current().testSuiteCurrent, false);
  recovered.finishNode('api_test', { status: 'failed' });
  recovered.startNode('api_test', { attempt: 3 });
  assert.equal(current().testSuiteAttempt, 1);
  assert.equal(current().testSuite.failed, 1);
  recovered.finishNode('api_test', { status: 'passed', testSuite: { passed: 2, failed: 0 } });
  assert.equal(current().testSuiteCurrent, true);
  assert.equal(current().testSuiteAttempt, 3);
  assert.equal(current().testSuite.failed, 0);
});

test('ZIP download rejects conflicting source versions even when the stored overall verdict and archive hash match', () => {
  const suite = { ok: true, passed: 1 };
  const delivery = { sha256: 'a'.repeat(64), candidateCommit: '1'.repeat(40), sourceHash: 'f'.repeat(64) };
  const releaseVerification = {
    status: 'checks_passed', archiveHash: delivery.sha256, sourceUnchanged: true, terminationConfirmed: true,
    coldStart: { passed: true, httpStatus: 200, terminationConfirmed: true }, http: suite, browserSuite: suite,
  };
  const run = {
    automaticDelivery: { status: 'completed', delivery, releaseVerification },
    integrationReport: { overallPassed: true },
  };
  assert.equal(canDownloadDelivery(run), true);
  releaseVerification.candidateCommit = '2'.repeat(40);
  assert.equal(canDownloadDelivery(run), false);
  releaseVerification.candidateCommit = delivery.candidateCommit;
  releaseVerification.sourceHash = 'b'.repeat(64);
  assert.equal(canDownloadDelivery(run), false);
  releaseVerification.sourceHash = delivery.sourceHash;
  assert.equal(canDownloadDelivery(run), true);
});

test('an ambiguous title or a name with no verdict cannot stand in for a mandatory execution', async () => {
  const { collectLatestCandidateCases, evaluateRequirementMatrixRows } = await import('../lib/agentic/reports/matrix-verification.mjs');
  const first = { id: 'TM-A', reqId: 'REQ-001', viewport: 'api' };
  const desktop = { ...first, id: 'TM-B', viewport: 'desktop' };
  function inspect(http, rows = [first, desktop]) {
    const evidence = collectLatestCandidateCases([{
      http: { cases: [http] }, browser: { cases: [{ name: '[REQ-001] list', passed: true }] },
    }]);
    return evaluateRequirementMatrixRows('REQ-001', rows, evidence).verifiedMatrixIds;
  }
  const valid = { name: '[REQ-001] list', passed: true, recordedRequests: 1 };
  assert.deepEqual(inspect(valid), ['TM-A', 'TM-B']);
  assert.deepEqual(inspect({ name: '[TM-A] list' }), ['TM-B']);
  assert.deepEqual(inspect({ ...valid, ok: false }), ['TM-B']);
  assert.deepEqual(inspect(valid, [first, desktop, { ...first, id: 'TM-C' }]), ['TM-B']);
});
