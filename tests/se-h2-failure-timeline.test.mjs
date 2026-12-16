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

function defaultReviewSeats() {
  return [{
    seatId: 'review',
    title: '独立代码审查',
    verdict: 'fail',
    summary: '实现完整，但缺少边界交互验证。',
    issueCount: 3,
    blockingCount: 1,
    issues: [
      {
        key: 'gap-empty-filter',
        category: 'verification_gap',
        severity: 'blocking',
        sev: 'Sev2',
        title: '补充空状态与筛选切换端到端用例',
      },
      {
        key: 'eslint:src/app.js:complexity:12',
        category: 'code_defect',
        severity: 'advisory',
        level: 'minor',
        sev: 'Sev3',
        title: 'complexity',
        detail: 'Function renderList has a complexity of 18. Maximum allowed is 15.',
        target: 'src/app.js',
      },
      {
        key: 'eslint:src/api.js:complexity:44',
        category: 'code_defect',
        severity: 'advisory',
        level: 'minor',
        sev: 'Sev3',
        title: 'complexity',
        detail: 'Function parseFilter has a complexity of 17. Maximum allowed is 15.',
        target: 'src/api.js',
      },
    ],
  }];
}

function buildStageTraces(stage, errorText, seats) {
  if (stage === 'coding') {
    return {
      coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'failed', summary: errorText, testSuite: null },
      api_test: { nodeId: 'api_test', title: '接口测试', agentRole: 'verification', mode: 'single_agent', attempt: 0, status: 'pending', testSuite: null },
      e2e_test: { nodeId: 'e2e_test', title: '端到端', agentRole: 'verification', mode: 'platform_gate', attempt: 0, status: 'pending', summary: '', logs: [], testSuite: null },
      review: { nodeId: 'review', title: '代码审查', agentRole: 'review', mode: 'single_agent', attempt: 0, status: 'pending' },
      release: { nodeId: 'release', title: '交付复验', agentRole: 'gate', mode: 'platform_gate', attempt: 0, status: 'pending' },
    };
  }
  return {
    coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'passed', summary: '自检通过', testSuite: { kind: 'self_check', passed: 5, failed: 0, cases: [] } },
    api_test: { nodeId: 'api_test', title: '接口测试', agentRole: 'verification', mode: 'single_agent', attempt: 1, status: 'passed', testSuite: { kind: 'api_http_sqlite', passed: 8, failed: 0, cases: [] } },
    e2e_test: {
      nodeId: 'e2e_test',
      title: '端到端',
      agentRole: 'verification',
      mode: 'platform_gate',
      attempt: 2,
      status: 'failed',
      summary: errorText,
      logs: [{ time: '2026-12-10T10:14:00.000Z', level: 'error', category: 'lifecycle', message: errorText }],
      testSuite: { kind: 'e2e_browser_edge', passed: 4, failed: 0, cases: [{ name: '[REQ-01] home', passed: true }] },
    },
    review: {
      nodeId: 'review',
      title: '代码审查',
      agentRole: 'review',
      mode: 'single_agent',
      attempt: 1,
      status: 'failed',
      reviewSeats: {
        mode: 'single_agent',
        verdict: 'fail',
        routing: 'reverify_same_candidate',
        openBlockingIssues: 1,
        seats: seats ?? defaultReviewSeats(),
      },
    },
    release: { nodeId: 'release', title: '交付复验', agentRole: 'gate', mode: 'platform_gate', attempt: 0, status: 'pending' },
  };
}

function buildBudgetRun({ used, limit, stage = 'e2e_test', unknownUsageCalls = 0, seats = null }) {
  const errorText = `Exceeded delivery input token budget (${used} > ${limit}).`;
  const traces = buildStageTraces(stage, errorText, seats);
  const automatic = {
    engine: 'agentic',
    workflowTemplate: 'standard',
    status: 'failed',
    phase: stage,
    error: errorText,
    durationMs: 180_000,
    attempts: [],
    usage: { calls: 22, inputTokens: Math.max(0, used - 10_000), outputTokens: 12_000, unknownUsageCalls },
    nodeTraces: traces,
  };
  const run = {
    id: `run-${stage}-${used}`,
    projectId: 'proj-h2',
    status: 'failed',
    createdAt: '2026-12-10T10:00:00.000Z',
    workflowTemplate: 'standard',
    workflowVersionTag: 'v1',
    nodeTraces: traces,
    automaticDelivery: automatic,
    artifacts: [],
    events: [{ time: '2026-12-10T10:14:00.000Z', level: 'error', stageId: stage, message: errorText }],
  };
  return { run, automatic };
}

test('DiagnosticActionCard puts one-sentence conclusion and unique primary action at top, shows budget numbers once, and avoids fabricated claims or attempts=0', async () => {
  const { DiagnosticActionCard } = await loadModule('frontend/studio/DiagnosticActionCard.tsx');
  const { ExecutionView } = await loadModule('frontend/studio/ExecutionWorkspace.tsx');
  const { TraceView } = await loadModule('frontend/studio/TraceWorkspace.tsx');

  for (const pair of [{ used: 412500, limit: 400000, unknownUsageCalls: 0 }, { used: 1250300, limit: 1200000, unknownUsageCalls: 2 }]) {
    const { run, automatic } = buildBudgetRun(pair);
    const cardHtml = renderToStaticMarkup(React.createElement(DiagnosticActionCard, {
      run,
      automatic,
      busy: false,
      onRetryNode: asyncNoop,
      onRetryArchive: noop,
      onInspectStage: noop,
    }));

    // Primary action sits in top hero BEFORE timeline steps (above-the-fold on desktop & mobile)
    const actionPos = cardHtml.indexOf('data-testid="primary-next-action"');
    const retryPos = cardHtml.indexOf('data-testid="primary-retry-open"');
    const timelinePos = cardHtml.indexOf('data-testid="timeline-passed-evidence"');
    assert.ok(actionPos > 0 && retryPos > actionPos && timelinePos > retryPos);

    // Budget numbers appear strictly once in visible card copy (formatted numbers not repeated)
    const usedFmt = pair.used.toLocaleString();
    const limitFmt = pair.limit.toLocaleString();
    const overFmt = (pair.used - pair.limit).toLocaleString();
    const countWhole = num => (cardHtml.match(new RegExp(`(?<![\\d,])${num.replace(/,/gu, ',')}(?![\\d,])`, 'gu')) ?? []).length;
    assert.equal(countWhole(usedFmt), 1, `Expected ${usedFmt} once`);
    assert.equal(countWhole(limitFmt), 1, `Expected ${limitFmt} once`);
    assert.equal(countWhole(overFmt), 1, `Expected ${overFmt} once`);

    // No dev-spec jargon, no internal attempts=0, no fabricated pre-call or fresh-budget claims
    assert.doesNotMatch(cardHtml, /已通过的具体证据|本轮中断与唯一下一步|attempts=0|attempts 为空/u);
    assert.doesNotMatch(cardHtml, /下次模型请求预计|调用前中止|开始新一轮上下文计数/u);

    // Honest caution for token budget retry
    assert.match(cardHtml, /data-testid="primary-action-caution"[\s\S]*沿用已累计输入 Token/u);

    // Unknown usage shown only when > 0
    if (pair.unknownUsageCalls > 0) {
      assert.match(cardHtml, new RegExp(`另有 <strong>${pair.unknownUsageCalls}</strong> 次未知用量`, 'u'));
    } else {
      assert.doesNotMatch(cardHtml, /次未知用量/u);
    }

    // Raw error and missing evidence are folded in closed <details>
    assert.match(cardHtml, /<details class="tfd-fold" data-testid="raw-error-details">/u);
    assert.match(cardHtml, /<details class="tfd-fold" data-testid="missing-evidence-summary">/u);

    // Natural headings in ExecutionView and TraceView (no awkward "在端到端中断" / "中断于端到端" / "attempts=0")
    const project = { id: 'proj-h2', name: 'Demo', createdAt: '2026-12-10T09:00:00.000Z', runs: [run] };
    const execHtml = renderToStaticMarkup(React.createElement(ExecutionView, {
      view: 'execution', pinnedStage: '', onStageSelect: noop, onRetryNode: asyncNoop,
      project, run, automatic, busy: false, onStartDelivery: noop, onRetryArchive: noop,
      onTogglePreview: noop, onIterate: noop, onPrdDecision: asyncNoop, onToast: noop,
    }));
    assert.match(execHtml, /端到端测试已中断/u);
    assert.doesNotMatch(execHtml, /在端到端中断/u);

    const traceHtml = renderToStaticMarkup(React.createElement(TraceView, { run, automatic }));
    assert.match(traceHtml, /端到端测试已中断/u);
    assert.doesNotMatch(traceHtml, /中断于端到端|attempts=0/u);
  }
});

test('review timeline shows only deduplicated blocking issues with real descriptions and folds non-blocking advisories', async () => {
  const { analyzeRunDiagnosis } = await loadModule('frontend/studio/failure-diagnosis.ts');
  const { DiagnosticActionCard, deriveDiagnostics } = await loadModule('frontend/studio/DiagnosticActionCard.tsx');

  const multiSeats = [
    {
      seatId: 'correctness',
      title: '正确性审查',
      verdict: 'fail',
      summary: '存在阻塞问题与风格建议。',
      issueCount: 4,
      blockingCount: 2,
      issues: [
        {
          key: 'gap-filter-empty',
          category: 'verification_gap',
          severity: 'blocking',
          sev: 'Sev2',
          title: '补充筛选空状态的端到端断言。',
        },
        {
          key: 'eslint:src/server.js:no-undef:20',
          category: 'code_defect',
          severity: 'blocking',
          level: 'blocking',
          sev: 'Sev2',
          title: 'no-undef',
          detail: "'sessionStore' is not defined.",
          target: 'src/server.js',
        },
        {
          key: 'eslint:src/app.js:complexity:12',
          category: 'code_defect',
          severity: 'advisory',
          level: 'minor',
          sev: 'Sev3',
          title: 'complexity',
          detail: 'Function renderBoard has a complexity of 19. Maximum allowed is 15.',
          target: 'src/app.js',
        },
        {
          key: 'doc-readme',
          category: 'documentation_evidence',
          title: '补充接口参数示例说明',
        },
      ],
    },
    {
      seatId: 'maintainability',
      title: '可维护性审查',
      verdict: 'pass',
      summary: '仅风格建议。',
      issueCount: 2,
      blockingCount: 0,
      issues: [
        // Duplicate blocking description across seats -> must be deduplicated
        {
          category: 'verification_gap',
          severity: 'blocking',
          sev: 'Sev2',
          title: '补充筛选空状态的端到端断言',
        },
        // Unlabelled issue on 0-blocking seat -> treated as advisory, not blocking
        {
          title: 'complexity',
          detail: 'Function sortTasks has a complexity of 16. Maximum allowed is 15.',
          target: 'src/tasks.js',
        },
      ],
    },
  ];

  const { run, automatic } = buildBudgetRun({ used: 505000, limit: 500000, seats: multiSeats });
  const diagnostics = deriveDiagnostics(run, automatic);
  const model = analyzeRunDiagnosis(run, automatic, diagnostics);

  assert.equal(model.reviewStep.topIssues.length, 2);
  assert.ok(model.reviewStep.topIssues.includes('补充筛选空状态的端到端断言。'));
  assert.ok(model.reviewStep.topIssues.some(t => t.includes("src/server.js：'sessionStore' is not defined.")));
  assert.ok(model.reviewStep.topIssues.every(t => !/complexity/iu.test(t)));

  assert.equal(model.reviewStep.advisoryIssues.length, 3);
  assert.ok(model.reviewStep.advisoryIssues.some(t => t.includes('src/app.js：Function renderBoard has a complexity of 19')));
  assert.ok(model.reviewStep.advisoryIssues.some(t => t.includes('src/tasks.js：Function sortTasks has a complexity of 16')));
  assert.ok(model.reviewStep.advisoryIssues.includes('补充接口参数示例说明'));

  const html = renderToStaticMarkup(React.createElement(DiagnosticActionCard, {
    run, automatic, busy: false, onRetryNode: asyncNoop, onInspectStage: noop,
  }));
  const blockingSection = html.match(/data-testid="review-blocking-issues">([\s\S]*?)<\/ul>/u)?.[1] ?? '';
  assert.match(blockingSection, /补充筛选空状态的端到端断言/u);
  assert.match(blockingSection, /sessionStore/u);
  assert.doesNotMatch(blockingSection, /complexity/iu);
  assert.match(html, /<details class="tfd-fold" data-testid="review-advisory-details">[\s\S]*非阻塞建议（3）/u);
});

test('coding-stage token-budget halt and normal test failure stay accurate without misleading copy', async () => {
  const { analyzeRunDiagnosis } = await loadModule('frontend/studio/failure-diagnosis.ts');
  const { DiagnosticActionCard, deriveDiagnostics } = await loadModule('frontend/studio/DiagnosticActionCard.tsx');

  // 1. Coding-stage token budget halt should not claim "未产出新测试结果"
  const { run: codingRun, automatic: codingAd } = buildBudgetRun({ used: 310000, limit: 300000, stage: 'coding' });
  const codingModel = analyzeRunDiagnosis(codingRun, codingAd, deriveDiagnostics(codingRun, codingAd));
  assert.equal(codingModel.primaryStageId, 'coding');
  assert.equal(codingModel.reason.kind, 'token_budget');
  assert.doesNotMatch(codingModel.reason.detail, /新测试结果/u);

  // 2. Normal API test failure: no token caution, no budget strip, no advisory fold
  const normalTraces = {
    coding: { nodeId: 'coding', title: '开发自测', agentRole: 'coding', mode: 'single_agent', attempt: 1, status: 'passed' },
    api_test: {
      nodeId: 'api_test',
      title: '接口测试',
      agentRole: 'verification',
      mode: 'single_agent',
      attempt: 1,
      status: 'failed',
      testSuite: {
        kind: 'api_http_sqlite',
        passed: 6,
        failed: 1,
        failures: [{ name: '[REQ-02] create item', message: 'Expected 201 got 500' }],
      },
    },
  };
  const normalAd = { engine: 'agentic', status: 'failed', phase: 'api_test', error: 'HTTP failed', attempts: [], nodeTraces: normalTraces };
  const normalRun = { id: 'run-normal', projectId: 'proj-h2', status: 'failed', createdAt: '2026-12-10T10:00:00.000Z', nodeTraces: normalTraces, automaticDelivery: normalAd, artifacts: [] };
  const normalHtml = renderToStaticMarkup(React.createElement(DiagnosticActionCard, {
    run: normalRun, automatic: normalAd, busy: false, onRetryNode: asyncNoop, onInspectStage: noop,
  }));

  assert.doesNotMatch(normalHtml, /data-testid="primary-action-caution"/u);
  assert.doesNotMatch(normalHtml, /data-testid="diagnosis-budget-metrics"/u);
  assert.doesNotMatch(normalHtml, /data-testid="review-advisory-details"/u);
  assert.match(normalHtml, /接口测试有 1 条用例未通过/u);
});
