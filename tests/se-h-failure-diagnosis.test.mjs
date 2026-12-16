import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let viteServer = null;

async function loadModule(relPath) {
  if (!viteServer) {
    viteServer = await createServer({
      root: process.cwd(),
      server: { middlewareMode: true, hmr: false, watch: null },
      ssr: { external: ['lucide-react', '@xyflow/react', 'react', 'react-dom'] },
      appType: 'custom',
      logLevel: 'silent',
    });
  }
  return viteServer.ssrLoadModule(path.resolve(process.cwd(), relPath));
}

test.after(async () => {
  if (viteServer) await viteServer.close();
});

function noop() {}
async function asyncNoop() {}

function makeBudgetInterruptedRun({ used = 812340, limit = 800000, e2eLogs = true } = {}) {
  const errorText = `Exceeded delivery input token budget (${used} > ${limit}).`;
  const traces = {
    intake: { nodeId: 'intake', title: '原始需求', agentRole: 'gate', mode: 'platform_gate', attempt: 1, status: 'passed' },
    coding: {
      nodeId: 'coding',
      title: '开发自测',
      agentRole: 'coding',
      mode: 'single_agent',
      attempt: 1,
      status: 'passed',
      testSuite: { kind: 'self_check', passed: 6, failed: 0, cases: [] },
    },
    api_test: {
      nodeId: 'api_test',
      title: '接口测试',
      agentRole: 'verification',
      mode: 'single_agent',
      attempt: 1,
      status: 'passed',
      finishedAt: '2026-12-10T10:05:00.000Z',
      testSuite: {
        kind: 'api_http_sqlite',
        passed: 12,
        failed: 0,
        scriptArtifact: 'http-test-r1.mjs',
        logArtifact: 'http-test-log-r1.txt',
        cases: Array.from({ length: 12 }, (_, i) => ({ name: `[REQ-0${i + 1}] api check ${i + 1}`, passed: true })),
      },
    },
    e2e_test: {
      nodeId: 'e2e_test',
      title: '端到端',
      agentRole: 'verification',
      mode: 'platform_gate',
      attempt: 2,
      status: 'failed',
      startedAt: '2026-12-10T10:12:00.000Z',
      finishedAt: '2026-12-10T10:14:00.000Z',
      summary: errorText,
      logs: e2eLogs
        ? [{ time: '2026-12-10T10:14:00.000Z', level: 'error', category: 'lifecycle', message: errorText }]
        : [],
      testSuite: {
        kind: 'e2e_browser_edge',
        passed: 3,
        failed: 0,
        scriptArtifact: 'e2e-test-r1.spec.mjs',
        logArtifact: 'e2e-test-log-r1.txt',
        rawLog: 'round 1 passed 3 specs',
        cases: [
          { name: '[REQ-01] home flow', passed: true, durationMs: 320 },
          { name: '[REQ-02] create flow', passed: true, durationMs: 410 },
          { name: '[REQ-03] reload persistence', passed: true, durationMs: 280 },
        ],
      },
    },
    review: {
      nodeId: 'review',
      title: '代码审查',
      agentRole: 'review',
      mode: 'single_agent',
      attempt: 1,
      status: 'failed',
      finishedAt: '2026-12-10T10:09:00.000Z',
      summary: '审查裁决：fail → reverify_same_candidate（阻塞 1 项，建议 0 项）',
      reviewSeats: {
        mode: 'single_agent',
        verdict: 'fail',
        routing: 'reverify_same_candidate',
        openBlockingIssues: 1,
        reportArtifact: 'review-report-r1.md',
        seats: [{
          seatId: 'review',
          title: '独立代码审查',
          verdict: 'fail',
          summary: '候选代码实现完整，但缺少边界条件端到端验证。',
          issueCount: 1,
          blockingCount: 1,
          issues: [{ sev: 'Sev2', title: '补充空状态与筛选交互端到端用例' }],
        }],
      },
    },
    release: { nodeId: 'release', title: '交付复验', agentRole: 'gate', mode: 'platform_gate', attempt: 0, status: 'pending' },
  };
  const automatic = {
    engine: 'agentic',
    workflowTemplate: 'standard',
    status: 'failed',
    phase: 'e2e_test',
    error: errorText,
    durationMs: 245_000,
    attempts: [],
    usage: { calls: 34, inputTokens: 785_000, outputTokens: 21_000, unknownUsageCalls: 0 },
    nodeTraces: traces,
  };
  const run = {
    id: 'run-budget-1',
    projectId: 'proj-1',
    status: 'failed',
    createdAt: '2026-12-10T10:00:00.000Z',
    workflowTemplate: 'standard',
    workflowVersionTag: 'v1',
    nodeTraces: traces,
    automaticDelivery: automatic,
    artifacts: [
      { name: 'e2e-test-r1.spec.mjs', nodeId: 'e2e_test', tier: 'evidence', content: 'test("ok", () => {});' },
      { name: 'e2e-test-log-r1.txt', nodeId: 'e2e_test', tier: 'evidence', content: '3 passed' },
      { name: 'review-report-r1.md', nodeId: 'review', tier: 'evidence', content: '# Review' },
    ],
    events: [
      { time: '2026-12-10T10:14:00.000Z', level: 'error', stageId: 'export', message: errorText },
    ],
  };
  return { run, automatic, errorText };
}

function makeNormalApiFailureRun() {
  const traces = {
    coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'passed' },
    api_test: {
      nodeId: 'api_test',
      title: '接口测试',
      agentRole: 'verification',
      mode: 'single_agent',
      attempt: 1,
      status: 'failed',
      summary: 'HTTP 验收失败：2 条用例未通过',
      testSuite: {
        kind: 'api_http_sqlite',
        passed: 10,
        failed: 2,
        scriptArtifact: 'http-test-r1.mjs',
        logArtifact: 'http-test-log-r1.txt',
        cases: [
          { name: '[REQ-01] list items', passed: true },
          { name: '[REQ-02] create item', passed: false },
        ],
        failures: [
          { name: '[REQ-02] create item', message: 'Expected status 201, received 500' },
          { name: '[REQ-03] delete item', message: 'Expected status 204, received 404' },
        ],
      },
    },
    e2e_test: { nodeId: 'e2e_test', title: '端到端', agentRole: 'verification', mode: 'platform_gate', attempt: 0, status: 'pending' },
    review: { nodeId: 'review', title: '代码审查', agentRole: 'review', mode: 'single_agent', attempt: 0, status: 'pending' },
    release: { nodeId: 'release', title: '交付复验', agentRole: 'gate', mode: 'platform_gate', attempt: 0, status: 'pending' },
  };
  const automatic = {
    engine: 'agentic',
    workflowTemplate: 'standard',
    status: 'failed',
    phase: 'api_test',
    error: 'HTTP verification failed',
    durationMs: 92_000,
    attempts: [{ attemptId: 'attempt-1', status: 'failed', http: { passed: 10, failed: 2 } }],
    usage: { calls: 15, inputTokens: 120_000, outputTokens: 8_000, unknownUsageCalls: 0 },
    nodeTraces: traces,
  };
  const run = {
    id: 'run-api-fail',
    projectId: 'proj-1',
    status: 'failed',
    createdAt: '2026-12-10T11:00:00.000Z',
    nodeTraces: traces,
    automaticDelivery: automatic,
    deliverySummary: {
      title: 'Demo',
      executionMode: 'greenfield',
      verdict: 'failed',
      headline: '接口验收失败：[REQ-02] create item',
      gates: [{ id: 'api_passed', label: 'L2 接口测试', status: 'failed', detail: '10/12 通过' }],
      requirements: { total: 3, verified: 1, passPct: 33.3, unmapped: 0, untested: 0, failed: 2, suiteSummary: '' },
      diagnostics: [{
        id: 'DIAG-01',
        severity: 'blocking',
        stageId: 'api_test',
        attribution: 'api_verification',
        title: '接口验收失败：[REQ-02] create item',
        expected: 'HTTP 201',
        actual: 'Expected status 201, received 500',
        recommendedRetryNode: 'coding',
        blastRadius: ['api_test', 'e2e_test', 'review', 'release'],
      }],
      governance: { durationMs: 92_000, durationLabel: '1m 32s', llmCalls: 15, unknownUsageCalls: 0, inputTokens: 120_000, outputTokens: 8_000, peakCallTokens: 18_000, compactedCalls: 0, shardedCalls: 0, duplicatePrefixRatio: 0.2 },
    },
    artifacts: [],
  };
  return { run, automatic };
}

test('analyzeRunDiagnosis separates historical passed evidence, prior review routing, current token-budget halt, and unique valid action', async () => {
  const { analyzeRunDiagnosis, isStaleTestSuite, isRetryableNodeForRun } = await loadModule('frontend/studio/failure-diagnosis.ts');
  const { deriveDiagnostics } = await loadModule('frontend/studio/DiagnosticActionCard.tsx');

  // Verify general parsing across arbitrary token budget figures (no sample hardcoding)
  for (const pair of [{ used: 812340, limit: 800000 }, { used: 901868, limit: 900000 }]) {
    const { run, automatic, errorText } = makeBudgetInterruptedRun(pair);
    const diagnostics = deriveDiagnostics(run, automatic);
    const model = analyzeRunDiagnosis(run, automatic, diagnostics);

    assert.equal(model.isTerminalIssue, true);
    assert.equal(model.primaryStageId, 'e2e_test');
    assert.equal(model.reason.kind, 'token_budget');
    assert.equal(model.reason.tone, 'halt');
    assert.equal(model.reason.rawError, errorText);
    assert.equal(model.reason.hasExpandableRaw, true);
    assert.deepEqual(model.reason.budgetMetrics, {
      used: pair.used,
      limit: pair.limit,
      overage: pair.used - pair.limit,
      unit: 'tokens',
    });

    assert.equal(isStaleTestSuite(run.nodeTraces.e2e_test), true);
    assert.equal(isStaleTestSuite(run.nodeTraces.api_test), false);
    assert.ok(model.passedEvidence.some(e => e.stageId === 'api_test' && e.summary.includes('12/12')));
    assert.ok(model.passedEvidence.some(e => e.stageId === 'e2e_test' && e.summary.includes('3/3') && e.isHistoricalRound));
    assert.equal(model.reviewStep?.routing, 'reverify_same_candidate');
    assert.equal(model.reviewStep?.isPriorRound, true);
    assert.equal(model.primaryAction.kind, 'retry_node');
    assert.equal(model.primaryAction.nodeId, 'e2e_test');
    assert.equal(model.rounds.archivedAttempts, 0);
    assert.equal(model.rounds.observedVerificationRound, 2);
    assert.match(model.rounds.headline, /第 2 轮未归档/u);
    assert.equal(isRetryableNodeForRun('e2e_test', run, automatic), true);
    assert.equal(isRetryableNodeForRun('release', run, automatic), false);
    assert.equal(isRetryableNodeForRun('review', run, automatic), false);
  }
});

test('ExecutionView deduplicates red banners, raw error text, and retry buttons while keeping single timeline and expandable English error', async () => {
  const { ExecutionView } = await loadModule('frontend/studio/ExecutionWorkspace.tsx');
  const { run, automatic } = makeBudgetInterruptedRun({ used: 901868, limit: 900000 });
  const project = { id: 'proj-1', name: 'Demo', createdAt: '2026-12-10T09:00:00.000Z', runs: [run] };

  const html = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'execution',
    pinnedStage: '',
    onStageSelect: noop,
    onRetryNode: asyncNoop,
    project,
    run,
    automatic,
    busy: false,
    onStartDelivery: noop,
    onRetryArchive: noop,
    onTogglePreview: noop,
    onIterate: noop,
    onPrdDecision: asyncNoop,
    onToast: noop,
  }));

  // Calm run header (not red .is-failed) and accurate stage title (not merging review + e2e)
  assert.match(html, /tf-run-head is-halted-warn/u);
  assert.doesNotMatch(html, /端到端、代码审查未通过/u);

  // Single timeline with all three factual stages in order
  const passedPos = html.indexOf('data-testid="timeline-passed-evidence"');
  const reviewPos = html.indexOf('data-testid="timeline-review-opinion"');
  const currentPos = html.indexOf('data-testid="timeline-current-interruption"');
  assert.ok(passedPos > 0 && reviewPos > passedPos && currentPos > reviewPos);

  // Raw English error appears inside expandable <details> and is NOT echoed in NodeInspector summary
  assert.match(html, /data-testid="raw-error-details"[\s\S]*Exceeded delivery input token budget \(901868 &gt; 900000\)\./u);
  const rawMatches = html.match(/Exceeded delivery input token budget \(901868 &gt; 900000\)\./gu) ?? [];
  // One in raw-error-details + one in node execution log pane (when logs tab is active), never duplicated in banner/summary
  assert.ok(rawMatches.length <= 2, `Expected no duplicate banner/summary error, got ${rawMatches.length}`);

  // Strictly ONE retry button on landing view (primary in timeline, none duplicated in NodeInspector)
  assert.equal((html.match(/data-testid="primary-retry-open"/gu) ?? []).length, 1);
  assert.equal((html.match(/data-testid="retry-node-open"/gu) ?? []).length, 0);
  assert.match(html, /aria-expanded="false"/u);
  assert.match(html, /aria-controls="tfd-primary-retry-form"/u);

  // Stale e2e test tab is clearly labeled historical and logs tab is active first
  assert.match(html, /上轮用例（历史）/u);
  assert.match(html, /data-testid="inspector-logs-pane"/u);
  assert.match(html, /data-testid="unarchived-rounds-note"/u);
});

test('TestEvidence clearly marks stale historical suites as previous-round evidence while preserving script and raw logs', async () => {
  const { TestEvidence } = await loadModule('frontend/studio/NodeEvidence.tsx');
  const { run, automatic } = makeBudgetInterruptedRun({ used: 901868, limit: 900000, e2eLogs: false });

  const staleHtml = renderToStaticMarkup(React.createElement(TestEvidence, {
    ad: automatic,
    archive: false,
    chooseArchive: noop,
    suite: run.nodeTraces.e2e_test.testSuite,
    script: 'test("home", () => {});',
    historicalNotice: { round: 2, stageLabel: '端到端' },
    openDocument: noop,
  }));

  assert.match(staleHtml, /data-testid="stale-test-evidence-notice"/u);
  assert.match(staleHtml, /上轮 3 通过/u);
  assert.match(staleHtml, /本轮中断无新结果/u);
  assert.match(staleHtml, /上轮验证通过（本轮中断未重测）/u);
  assert.match(staleHtml, /测试脚本/u);
  assert.match(staleHtml, /原始日志/u);
  assert.match(staleHtml, /执行日志/u);

  // Positive control: normal passing suite must NOT show historical banner
  const normalHtml = renderToStaticMarkup(React.createElement(TestEvidence, {
    ad: automatic,
    archive: false,
    chooseArchive: noop,
    suite: run.nodeTraces.api_test.testSuite,
    openDocument: noop,
  }));
  assert.doesNotMatch(normalHtml, /stale-test-evidence-notice/u);
  assert.match(normalHtml, /12 通过/u);
  assert.match(normalHtml, /验证通过/u);
});

test('TraceView and DeliverySummaryPanel report honest rounds without metric duplication and mark missing appendices', async () => {
  const { TraceView } = await loadModule('frontend/studio/TraceWorkspace.tsx');
  const { DeliverySummaryPanel } = await loadModule('frontend/studio/DeliverySummaryPanel.tsx');
  const { run, automatic } = makeBudgetInterruptedRun();

  const traceHtml = renderToStaticMarkup(React.createElement(TraceView, { run, automatic }));
  assert.match(traceHtml, /data-testid="trace-rounds-metric"[\s\S]*第 2 轮未归档/u);
  assert.doesNotMatch(traceHtml, /次 \/ 0 轮/u);
  // Duration card only appears once (inside ContextGovernanceCard), not duplicated in top grid
  assert.equal((traceHtml.match(/运行总历时（含重试）/gu) ?? []).length, 1);
  assert.match(traceHtml, /附录 0/u);
  assert.match(traceHtml, /data-testid="missing-appendices-notice"/u);
  assert.match(traceHtml, /data-testid="raw-evidence-drawer"/u);

  const deliveryHtml = renderToStaticMarkup(React.createElement(DeliverySummaryPanel, { run, automatic }));
  assert.match(deliveryHtml, /data-testid="missing-appendices-notice"/u);
  assert.match(deliveryHtml, /三份专题附录未生成/u);
  assert.match(deliveryHtml, /e2e-test-r1\.spec\.mjs/u);
});

test('normal API test failure keeps real failure diagnostics, single landing retry, and validates pinned-node retries', async () => {
  const { ExecutionView } = await loadModule('frontend/studio/ExecutionWorkspace.tsx');
  const { isStaleTestSuite } = await loadModule('frontend/studio/failure-diagnosis.ts');
  const { run, automatic } = makeNormalApiFailureRun();
  const project = { id: 'proj-1', name: 'Demo', createdAt: '2026-12-10T09:00:00.000Z', runs: [run] };

  assert.equal(isStaleTestSuite(run.nodeTraces.api_test), false);

  const landingHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'execution',
    pinnedStage: '',
    onStageSelect: noop,
    onRetryNode: asyncNoop,
    project,
    run,
    automatic,
    busy: false,
    onStartDelivery: noop,
    onRetryArchive: noop,
    onTogglePreview: noop,
    onIterate: noop,
    onPrdDecision: asyncNoop,
    onToast: noop,
  }));
  assert.match(landingHtml, /从「开发自测」继续重试/u);
  assert.equal((landingHtml.match(/data-testid="primary-retry-open"/gu) ?? []).length, 1);
  assert.equal((landingHtml.match(/data-testid="retry-node-open"/gu) ?? []).length, 0);
  assert.match(landingHtml, /10 通过/u);
  assert.match(landingHtml, /2 失败/u);
  assert.doesNotMatch(landingHtml, /stale-test-evidence-notice/u);

  // Pinning invalid release stage must never fabricate a retry button
  const pinnedReleaseHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'delivery',
    pinnedStage: 'release',
    onStageSelect: noop,
    onRetryNode: asyncNoop,
    project,
    run,
    automatic,
    busy: false,
    onStartDelivery: noop,
    onRetryArchive: noop,
    onTogglePreview: noop,
    onIterate: noop,
    onPrdDecision: asyncNoop,
    onToast: noop,
  }));
  assert.equal((pinnedReleaseHtml.match(/data-testid="retry-node-open"/gu) ?? []).length, 0);
  assert.match(pinnedReleaseHtml, /未到达封包/u);
});

test('call-budget exhaustion never fabricates a broken retry button and archive retry is rendered only once', async () => {
  const { ExecutionView } = await loadModule('frontend/studio/ExecutionWorkspace.tsx');
  const { run, automatic } = makeBudgetInterruptedRun();
  const project = { id: 'proj-1', name: 'Demo', createdAt: '2026-12-10T09:00:00.000Z', runs: [run] };

  // 1. Call budget exhausted -> no retry button fabricated
  const callExhaustedAd = { ...automatic, error: 'Exceeded delivery call budget (80).' };
  const callExhaustedRun = { ...run, automaticDelivery: callExhaustedAd };
  const callHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'execution',
    pinnedStage: '',
    onStageSelect: noop,
    onRetryNode: asyncNoop,
    project,
    run: callExhaustedRun,
    automatic: callExhaustedAd,
    busy: false,
    onStartDelivery: noop,
    onRetryArchive: noop,
    onTogglePreview: noop,
    onIterate: noop,
    onPrdDecision: asyncNoop,
    onToast: noop,
  }));
  assert.equal((callHtml.match(/data-testid="primary-retry-open"/gu) ?? []).length, 0);
  assert.equal((callHtml.match(/data-testid="retry-node-open"/gu) ?? []).length, 0);
  assert.match(callHtml, /模型调用总次数已达上限/u);

  // 2. Archive verification failure -> exactly one ZIP retry button (no header + card duplicate)
  const zipFailedTraces = {
    ...run.nodeTraces,
    e2e_test: { ...run.nodeTraces.e2e_test, status: 'passed', summary: '3/3 passed' },
    review: { ...run.nodeTraces.review, status: 'passed', reviewSeats: { ...run.nodeTraces.review.reviewSeats, verdict: 'pass', routing: 'accepted', openBlockingIssues: 0 } },
    release: { nodeId: 'release', title: '交付复验', agentRole: 'gate', mode: 'platform_gate', attempt: 1, status: 'failed', summary: 'Cold start failed' },
  };
  const zipFailedAd = {
    ...automatic,
    phase: 'verifying_archive',
    error: 'Cold start returned HTTP 500',
    canRetryArchiveVerification: true,
    releaseVerification: { status: 'checks_failed', error: 'Cold start returned HTTP 500' },
    nodeTraces: zipFailedTraces,
  };
  const zipFailedRun = { ...run, nodeTraces: zipFailedTraces, automaticDelivery: zipFailedAd };
  const zipHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'delivery',
    pinnedStage: '',
    onStageSelect: noop,
    onRetryNode: asyncNoop,
    project,
    run: zipFailedRun,
    automatic: zipFailedAd,
    busy: false,
    onStartDelivery: noop,
    onRetryArchive: noop,
    onTogglePreview: noop,
    onIterate: noop,
    onPrdDecision: asyncNoop,
    onToast: noop,
  }));
  assert.equal((zipHtml.match(/重新复验 ZIP（不调模型）/gu) ?? []).length, 1);
});

test('empty, paused, stopped, and completed runs preserve full usability and contracts', async () => {
  const { ExecutionView } = await loadModule('frontend/studio/ExecutionWorkspace.tsx');
  const { TraceView } = await loadModule('frontend/studio/TraceWorkspace.tsx');
  const project = { id: 'proj-1', name: 'Demo', createdAt: '2026-12-10T09:00:00.000Z', runs: [] };

  // Empty
  const emptyExec = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'execution', pinnedStage: '', onStageSelect: noop, onRetryNode: asyncNoop,
    project, run: null, automatic: null, busy: false, onStartDelivery: noop,
    onRetryArchive: noop, onTogglePreview: noop, onIterate: noop, onPrdDecision: asyncNoop, onToast: noop,
  }));
  assert.match(emptyExec, /准备开始第一轮交付/u);
  const emptyTrace = renderToStaticMarkup(React.createElement(TraceView, { run: null, automatic: null }));
  assert.match(emptyTrace, /暂无运行观测记录/u);

  // Paused -> resume button shown, no diagnostic card
  const pausedRun = {
    id: 'run-paused', projectId: 'proj-1', status: 'paused', currentNodeId: 'coding', createdAt: '2026-12-10T10:00:00.000Z',
    nodeTraces: { coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'paused' } },
    automaticDelivery: { engine: 'agentic', status: 'paused', phase: 'coding', attempts: [] },
  };
  const pausedHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'execution', pinnedStage: '', onStageSelect: noop, onRetryNode: asyncNoop,
    project, run: pausedRun, automatic: pausedRun.automaticDelivery, busy: false, onStartDelivery: noop,
    onResumeRun: noop, onRetryArchive: noop, onTogglePreview: noop, onIterate: noop, onPrdDecision: asyncNoop, onToast: noop,
  }));
  assert.match(pausedHtml, /data-testid="run-resume-btn"/u);
  assert.doesNotMatch(pausedHtml, /data-testid="diagnostic-action-card"/u);

  // Stopped -> calm halt tone, single primary retry action, no red failure box
  const stoppedRun = {
    id: 'run-stopped', projectId: 'proj-1', status: 'stopped', currentNodeId: 'coding', createdAt: '2026-12-10T10:00:00.000Z',
    nodeTraces: { coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'stopped' } },
    automaticDelivery: { engine: 'agentic', status: 'stopped', phase: 'coding', error: 'User stopped run', attempts: [] },
  };
  const stoppedHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'execution', pinnedStage: '', onStageSelect: noop, onRetryNode: asyncNoop,
    project, run: stoppedRun, automatic: stoppedRun.automaticDelivery, busy: false, onStartDelivery: noop,
    onRetryArchive: noop, onTogglePreview: noop, onIterate: noop, onPrdDecision: asyncNoop, onToast: noop,
  }));
  assert.match(stoppedHtml, /人工停止/u);
  assert.match(stoppedHtml, /tf-run-head is-halted-warn/u);
  assert.equal((stoppedHtml.match(/data-testid="primary-retry-open"/gu) ?? []).length, 1);
  assert.equal((stoppedHtml.match(/data-testid="retry-node-open"/gu) ?? []).length, 0);

  // Completed -> no diagnostic card, no retry button, formal appendices & honest 1 轮 shown
  const doneRun = {
    id: 'run-done', projectId: 'proj-1', status: 'completed', createdAt: '2026-12-10T10:00:00.000Z',
    nodeTraces: { release: { nodeId: 'release', title: '交付复验', agentRole: 'gate', mode: 'platform_gate', attempt: 1, status: 'passed' } },
    artifacts: [
      { name: 'DELIVERY-SUMMARY.md', tier: 'summary', content: '# Summary' },
      { name: 'appendix-requirements-design.md', tier: 'appendix', content: '# A' },
      { name: 'appendix-verification-rtm.md', tier: 'appendix', content: '# B' },
      { name: 'appendix-review-metrics.md', tier: 'appendix', content: '# C' },
    ],
    deliverySummary: {
      title: 'Demo', executionMode: 'greenfield', verdict: 'passed', headline: '全部验收门禁与独立复验已通过',
      gates: [{ id: 'zip_verified', label: 'L4 复验', status: 'passed', detail: 'HTTP 200' }],
      requirements: { total: 1, verified: 1, passPct: 100, unmapped: 0, untested: 0, failed: 0, suiteSummary: '' },
      diagnostics: [],
      governance: { durationMs: 60_000, durationLabel: '1m', llmCalls: 10, unknownUsageCalls: 0, inputTokens: 20_000, outputTokens: 4_000, peakCallTokens: 5_000, compactedCalls: 0, shardedCalls: 0, duplicatePrefixRatio: 0.3 },
    },
    automaticDelivery: {
      engine: 'agentic', status: 'completed', downloadReady: true, downloadAvailable: true,
      attempts: [{ attemptId: 'attempt-1', status: 'passed', routing: 'accepted' }],
      delivery: { sha256: 'a'.repeat(64), candidateCommit: 'b'.repeat(40), sourceHash: 'c'.repeat(64) },
      releaseVerification: { status: 'checks_passed', archiveHash: 'a'.repeat(64), candidateCommit: 'b'.repeat(40), sourceHash: 'c'.repeat(64) },
      usage: { calls: 10, inputTokens: 20_000, outputTokens: 4_000, unknownUsageCalls: 0 },
      durationMs: 60_000,
    },
  };
  const doneExec = renderToStaticMarkup(React.createElement(ExecutionView, {
    view: 'delivery', pinnedStage: '', onStageSelect: noop, onRetryNode: asyncNoop,
    project, run: doneRun, automatic: doneRun.automaticDelivery, busy: false, onStartDelivery: noop,
    onRetryArchive: noop, onTogglePreview: noop, onIterate: noop, onPrdDecision: asyncNoop, onToast: noop,
  }));
  assert.doesNotMatch(doneExec, /data-testid="diagnostic-action-card"/u);
  assert.doesNotMatch(doneExec, /data-testid="missing-appendices-notice"/u);
  assert.equal((doneExec.match(/data-testid="retry-node-open"/gu) ?? []).length, 0);
  assert.match(doneExec, /data-testid="se-formal-reports-card"/u);

  const doneTrace = renderToStaticMarkup(React.createElement(TraceView, { run: doneRun, automatic: doneRun.automaticDelivery }));
  assert.match(doneTrace, /data-testid="trace-rounds-metric"[\s\S]*1 轮/u);
  assert.match(doneTrace, /附录 3/u);
});
