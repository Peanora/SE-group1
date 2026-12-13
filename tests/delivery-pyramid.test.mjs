import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyArtifactTier, createPipelineTracer } from '../lib/agentic/context.mjs';
import {
  buildConsolidatedAppendices,
  buildDeliverySummary,
  buildDiagnosticItems,
  buildIntegrationTestReport,
  buildRtmMatrix,
} from '../lib/agentic/reports.mjs';
import { GENERATED_DELIVERY_DOC_PATHS, isPlatformDeliveryFile } from '../lib/agentic/delivery/archive.mjs';

test('artifact tiering separates 1 executive summary + 3 appendices from raw evidence', () => {
  assert.equal(classifyArtifactTier('DELIVERY-SUMMARY.md'), 'summary');
  assert.equal(classifyArtifactTier('appendix-requirements-design.md'), 'appendix');
  assert.equal(classifyArtifactTier('appendix-verification-rtm.md'), 'appendix');
  assert.equal(classifyArtifactTier('appendix-review-metrics.md'), 'appendix');
  assert.equal(classifyArtifactTier('meeting-minutes.md'), 'evidence');
  assert.equal(classifyArtifactTier('http-test-log-r1.txt'), 'evidence');

  const tracer = createPipelineTracer();
  tracer.registerArtifact({ nodeId: 'release', name: 'DELIVERY-SUMMARY.md', title: '总览', content: '# Summary' });
  tracer.registerArtifact({ nodeId: 'release', name: 'appendix-verification-rtm.md', title: '附录 B', content: '# RTM' });
  tracer.registerArtifact({ nodeId: 'api_test', name: 'http-test-log-r1.txt', title: 'Log', content: 'ok' });
  const list = tracer.listArtifacts();
  assert.equal(list.find(a => a.name === 'DELIVERY-SUMMARY.md').tier, 'summary');
  assert.equal(list.find(a => a.name === 'appendix-verification-rtm.md').tier, 'appendix');
  assert.equal(list.find(a => a.name === 'http-test-log-r1.txt').tier, 'evidence');
});

test('isPlatformDeliveryFile cleanly isolates consolidated docs from candidate sources', () => {
  assert.equal(isPlatformDeliveryFile('docs/DELIVERY-SUMMARY.md'), true);
  assert.equal(isPlatformDeliveryFile('docs/appendix-requirements-design.md'), true);
  assert.equal(isPlatformDeliveryFile('delivery/manifest.json'), true);
  assert.equal(isPlatformDeliveryFile('src/app.mjs'), false);
  assert.equal(isPlatformDeliveryFile('docs/user-guide.md'), false);
  assert.ok(GENERATED_DELIVERY_DOC_PATHS.has('docs/DELIVERY-SUMMARY.md'));
});

test('buildDeliverySummary generates concise executive report and actionable diagnostics on failure and completion', () => {
  const rtm = buildRtmMatrix({
    prd: { inScope: [{ id: 'PRD-001', title: 'Add todo', priority: 'P0' }, { id: 'PRD-002', title: 'Filter todo', priority: 'P0' }] },
    spec: { title: 'Todo App', requirements: [{ id: 'REQ-001', prdId: 'PRD-001', title: 'Add todo', priority: 'P0' }] },
    tasks: [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }],
    candidateFiles: [{ path: 'src/app.mjs' }],
    attempts: [{
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 1, cases: [{ name: '[REQ-001] add', passed: true, recordedRequests: 2 }], failures: [{ name: '[REQ-002] filter', message: 'Expected 200 got 404' }] },
      browser: { passed: 0, failed: 1, cases: [], failures: [{ name: 'filter ui', message: 'Timeout waiting for filter button' }] },
      review: { verdict: 'fail', openBlockingIssues: 1, blockingCodeDefects: [{ category: 'code_defect', key: 'missing_filter', title: 'Missing filter route', detail: 'GET /api/todos?done=1 returns 404', target: 'src/app.mjs' }] },
    }],
  });
  const integrationReport = buildIntegrationTestReport({
    spec: { title: 'Todo App' },
    rtm,
    attempts: [{
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 1 },
      browser: { passed: 0, failed: 1, skipped: false },
      review: { verdict: 'fail', openBlockingIssues: 1 },
    }],
  });
  const failedSummary = buildDeliverySummary({
    status: 'failed',
    phase: 'quality_gate',
    spec: { title: 'Todo App' },
    rtm,
    integrationReport,
    attempts: [{
      http: { failures: [{ name: '[REQ-002] filter', message: 'Expected 200 got 404' }] },
      browser: { failures: [{ name: 'filter ui', message: 'Timeout waiting for filter button' }] },
      review: { blockingCodeDefects: [{ category: 'code_defect', key: 'missing_filter', title: 'Missing filter route', detail: '404 on filter', target: 'src/app.mjs' }] },
    }],
    usage: { calls: 12, inputTokens: 28_000, outputTokens: 6_000, unknownUsageCalls: 0 },
    durationMs: 125_000,
    contextTelemetry: { callCount: 12, totalEstimatedInputTokens: 27_500, totalActualInputTokens: 28_000, peakCallTokens: 6400, compactedCount: 2, shardedCalls: 1, duplicatePrefixRatio: 0.12 },
  });
  assert.equal(failedSummary.verdict, 'failed');
  assert.equal(failedSummary.requirements.unmapped, 1);
  assert.ok(failedSummary.diagnostics.length >= 3);
  assert.ok(failedSummary.diagnostics.some(d => d.attribution === 'scope_gap' && d.recommendedRetryNode === 'spec'));
  assert.equal(failedSummary.governance.durationLabel, '2m 5s');
  assert.match(failedSummary.markdown, /DELIVERY SUMMARY/u);
  assert.match(failedSummary.markdown, /PRD-002/u);

  const preSeal = buildDeliverySummary({ preSeal: true, spec: { title: 'Todo App' }, usage: { calls: 5 }, durationMs: 30_000 });
  assert.equal(preSeal.verdict, 'pending');
  assert.match(preSeal.markdown, /封包后将执行空目录冷启动复验/u);

  const diagnostics = buildDiagnosticItems({ status: 'stopped', phase: 'coding', error: 'User stopped run' });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].attribution, 'operator_cancelled');

  const appendices = buildConsolidatedAppendices({
    spec: { title: 'Todo App' },
    prdMarkdown: '# PRD',
    specMarkdown: '# Spec',
    rtmMarkdown: rtm.markdown,
    integrationMarkdown: integrationReport.markdown,
    reviewMarkdown: '# Review',
    pspMarkdown: '# PSP',
    contextTelemetry: { callCount: 12, totalEstimatedInputTokens: 27_500, totalActualInputTokens: 28_000, peakCallTokens: 6400, compactedCount: 2, shardedCalls: 1, duplicatePrefixRatio: 0.12 },
  });
  assert.match(appendices.requirementsDesign, /附录 A/u);
  assert.match(appendices.verificationRtm, /附录 B/u);
  assert.match(appendices.reviewMetrics, /附录 C/u);
  assert.match(appendices.reviewMetrics, /上下文预算与 Token 治理遥测/u);
});
