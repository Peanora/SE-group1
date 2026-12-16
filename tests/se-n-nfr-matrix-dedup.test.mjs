import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendNfrRowsToRtm,
  normalizeDesignReviewOutput,
} from '../lib/agentic/design-review.mjs';
import {
  buildDeliverySummary,
  buildIntegrationTestReport,
  buildRtmMatrix,
} from '../lib/agentic/reports.mjs';

const AUTH_NFR_SPEC = {
  title: 'Auth NFR Verification App',
  requirements: [
    { id: 'REQ-001', prdId: 'PRD-001', title: '受保护接口', priority: 'P0' },
  ],
  nonFunctionalRequirements: [
    {
      id: 'NFR-001',
      category: 'security',
      requirement: 'API requires login and admin RBAC',
      testableClause: '匿名返回 401 且普通用户访问管理端返回 403',
    },
  ],
};

const TWO_SCENARIO_API_MATRIX = {
  testMatrix: [
    { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '已登录访问受保护接口返回 200' },
    { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api', inputType: 'security', scenario: '匿名访问返回 401' },
    { id: 'TM-NFR-002', reqId: 'NFR-001', viewport: 'api', inputType: 'security', scenario: '普通用户访问管理员接口返回 403' },
  ],
};

const MIXED_CHANNEL_NFR_SPEC = {
  title: 'Mixed Channel NFR App',
  requirements: [
    { id: 'REQ-001', prdId: 'PRD-001', title: '受保护页面', priority: 'P0' },
  ],
  nonFunctionalRequirements: [
    {
      id: 'NFR-001',
      category: 'security',
      requirement: 'API requires login and UI displays visible unauthorized banner',
      testableClause: '接口返回 401 且桌面界面可见未登录提示',
    },
  ],
};

const MIXED_CHANNEL_MATRIX = {
  testMatrix: [
    { id: 'TM-001', reqId: 'REQ-001', viewport: 'api', inputType: 'positive', scenario: '已登录访问返回 200' },
    { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api', inputType: 'security', scenario: '匿名请求接口返回 401' },
    { id: 'TM-NFR-002', reqId: 'NFR-001', viewport: 'desktop', inputType: 'security', scenario: '桌面端展示未登录提示横幅' },
  ],
};

test('SE-N-1: multi-row NFR cannot pass via generic [NFR-001] tag or partial matrix pass; pinpoints exact missing row', () => {
  // 1a. Generic [NFR-001] tag alone must NOT verify a 2-row NFR
  const genericOnly = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[NFR-001] generic auth check', passed: true, recordedRequests: 2 }],
      },
    }],
  });
  const genericRow = genericOnly.nfrRows[0];
  assert.equal(genericRow.status, 'untested');
  assert.deepEqual(genericRow.verifiedMatrixIds, []);
  assert.deepEqual(genericRow.missingMatrixIds, ['TM-NFR-001', 'TM-NFR-002']);

  // 1b. Only TM-NFR-001 passes while TM-NFR-002 is missing -> must report ONLY TM-NFR-002 as missing
  const partialPass = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[NFR-001][TM-NFR-001] 匿名访问返回 401', passed: true, recordedRequests: 1 }],
      },
    }],
  });
  const partialRow = partialPass.nfrRows[0];
  assert.equal(partialRow.status, 'untested');
  assert.deepEqual(partialRow.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(partialRow.missingMatrixIds, ['TM-NFR-002']);
  assert.deepEqual(partialRow.failedMatrixIds, []);
  assert.equal(partialRow.missingMatrixItems.length, 1);
  assert.equal(partialRow.missingMatrixItems[0].id, 'TM-NFR-002');
  assert.match(partialRow.executionSummary, /TM-NFR-002/u);
  assert.doesNotMatch(partialRow.executionSummary, /缺项：[^\n]*TM-NFR-001/u);

  // 1c. Prefix/ID collision: [TM-NFR-0020] must not satisfy TM-NFR-002
  const collision = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[TM-NFR-001] 匿名返回 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-0020] mentions TM-NFR-002 in prose', passed: true, recordedRequests: 1 },
        ],
      },
    }],
  });
  assert.equal(collision.nfrRows[0].status, 'untested');
  assert.deepEqual(collision.nfrRows[0].verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(collision.nfrRows[0].missingMatrixIds, ['TM-NFR-002']);
});

test('SE-N-2: skipped, wrong-channel, zero-HTTP, stale-version, and failed second row each report exact failing/missing row', () => {
  // 2a. Second row skipped
  const skipped = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [
          { name: '[TM-NFR-001] 匿名返回 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-002] 普通用户返回 403', skipped: true },
        ],
      },
    }],
  }).nfrRows[0];
  assert.equal(skipped.status, 'untested');
  assert.deepEqual(skipped.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(skipped.missingMatrixIds, ['TM-NFR-002']);
  assert.match(skipped.missingMatrixItems[0].reason, /跳过/u);

  // 2b. Wrong channel: desktop row TM-NFR-002 executed only in HTTP (or mobile browser project)
  const wrongChannelHttp = appendNfrRowsToRtm({ rows: [] }, {
    spec: MIXED_CHANNEL_NFR_SPEC,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: [{
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[TM-NFR-001] 匿名接口 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-002] 假装在 HTTP 验证桌面提示', passed: true, recordedRequests: 1 },
        ],
      },
      browser: { passed: 0, failed: 0, cases: [] },
    }],
  }).nfrRows[0];
  assert.equal(wrongChannelHttp.status, 'untested');
  assert.deepEqual(wrongChannelHttp.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(wrongChannelHttp.missingMatrixIds, ['TM-NFR-002']);
  assert.match(wrongChannelHttp.missingMatrixItems[0].reason, /缺少桌面浏览器执行证据/u);

  // Reverse wrong channel: API row TM-NFR-001 executed only in browser while desktop TM-NFR-002 passes
  const wrongChannelBrowser = appendNfrRowsToRtm({ rows: [] }, {
    spec: MIXED_CHANNEL_NFR_SPEC,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: [{
      http: { passed: 0, failed: 0, cases: [] },
      browser: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[TM-NFR-001] 仅浏览器执行接口项', project: 'desktop', passed: true },
          { name: '[TM-NFR-002] 桌面端提示可见', project: 'desktop', passed: true },
        ],
      },
    }],
  }).nfrRows[0];
  assert.equal(wrongChannelBrowser.status, 'untested');
  assert.deepEqual(wrongChannelBrowser.verifiedMatrixIds, ['TM-NFR-002']);
  assert.deepEqual(wrongChannelBrowser.missingMatrixIds, ['TM-NFR-001']);
  assert.match(wrongChannelBrowser.missingMatrixItems[0].reason, /缺少接口执行证据/u);

  // 2c. Zero recorded HTTP requests on second row
  const emptyHttp = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[TM-NFR-001] 匿名返回 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-002] 普通用户返回 403', passed: true, recordedRequests: 0 },
        ],
      },
    }],
  }).nfrRows[0];
  assert.equal(emptyHttp.status, 'untested');
  assert.deepEqual(emptyHttp.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(emptyHttp.missingMatrixIds, ['TM-NFR-002']);
  assert.match(emptyHttp.missingMatrixItems[0].reason, /无真实 HTTP 请求记录/u);

  // 2d. Stale candidate version (case-level smuggled case AND suite-level stale commit)
  const commitV1 = '1'.repeat(40);
  const commitV2 = '2'.repeat(40);
  const staleCase = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    candidateCommit: commitV2,
    sourceHash: 'hash-v2',
    attempts: [{
      candidateCommit: commitV2,
      sourceHash: 'hash-v2',
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[TM-NFR-001] 匿名返回 401', passed: true, recordedRequests: 1, candidateCommit: commitV2, sourceHash: 'hash-v2' },
          { name: '[TM-NFR-002] 普通用户返回 403', passed: true, recordedRequests: 1, candidateCommit: commitV1, sourceHash: 'hash-v1' },
        ],
      },
    }],
  }).nfrRows[0];
  assert.equal(staleCase.status, 'untested');
  assert.deepEqual(staleCase.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(staleCase.missingMatrixIds, ['TM-NFR-002']);
  assert.match(staleCase.missingMatrixItems[0].reason, /旧候选版本/u);

  const staleSuite = appendNfrRowsToRtm({ rows: [] }, {
    spec: MIXED_CHANNEL_NFR_SPEC,
    testPlan: MIXED_CHANNEL_MATRIX,
    candidateCommit: commitV2,
    sourceHash: 'hash-v2',
    attempts: [{
      candidateCommit: commitV2,
      sourceHash: 'hash-v2',
      http: {
        candidateCommit: commitV2,
        passed: 1,
        failed: 0,
        cases: [{ name: '[TM-NFR-001] 匿名返回 401', passed: true, recordedRequests: 1 }],
      },
      browser: {
        candidateCommit: commitV1,
        passed: 1,
        failed: 0,
        cases: [{ name: '[TM-NFR-002] 桌面端提示可见', project: 'desktop', passed: true }],
      },
    }],
  }).nfrRows[0];
  assert.equal(staleSuite.status, 'untested');
  assert.deepEqual(staleSuite.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(staleSuite.missingMatrixIds, ['TM-NFR-002']);
  assert.match(staleSuite.missingMatrixItems[0].reason, /旧候选版本/u);

  // 2e. Failed second row
  const failedSecond = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 1,
        cases: [
          { name: '[TM-NFR-001] 匿名返回 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-002] 普通用户返回 403', passed: false, recordedRequests: 1 },
        ],
      },
    }],
  }).nfrRows[0];
  assert.equal(failedSecond.status, 'failed');
  assert.deepEqual(failedSecond.verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(failedSecond.failedMatrixIds, ['TM-NFR-002']);
  assert.deepEqual(failedSecond.missingMatrixIds, []);
  assert.match(failedSecond.executionSummary, /失败：TM-NFR-002/u);
});

test('SE-N-3: positive multi-row (separate & multi-[TM] title), single-row [NFR-001], auto-generated TM-NFR-001, and missing matrix compatibility', () => {
  // 3a. Two separate passing cases verify both rows
  const separatePass = appendNfrRowsToRtm({ rows: [] }, {
    spec: MIXED_CHANNEL_NFR_SPEC,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[TM-NFR-001] 匿名接口返回 401', passed: true, recordedRequests: 1 }],
      },
      browser: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[TM-NFR-002] 桌面端展示登录提示', project: 'desktop', passed: true }],
      },
    }],
  }).nfrRows[0];
  assert.equal(separatePass.status, 'verified');
  assert.deepEqual(separatePass.verifiedMatrixIds, ['TM-NFR-001', 'TM-NFR-002']);
  assert.deepEqual(separatePass.missingMatrixIds, []);
  assert.deepEqual(separatePass.failedMatrixIds, []);

  // 3b. Single test title containing multiple real [TM-xxx] tags legitimately verifies both rows
  const multiTagPass = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: TWO_SCENARIO_API_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[TM-NFR-001][TM-NFR-002] 匿名 401 与普通用户 403 边界校验', passed: true, recordedRequests: 2 }],
      },
    }],
  }).nfrRows[0];
  assert.equal(multiTagPass.status, 'verified');
  assert.deepEqual(multiTagPass.verifiedMatrixIds, ['TM-NFR-001', 'TM-NFR-002']);
  assert.deepEqual(multiTagPass.missingMatrixIds, []);

  // 3c. Auto-generated TM-NFR-001 single-row NFR still accepts generic [NFR-001] tag
  const dr = normalizeDesignReviewOutput({ verdict: 'pass', testPlan: { testMatrix: [] } }, { spec: AUTH_NFR_SPEC });
  const autoRow = dr.testPlan.testMatrix.find(r => r.reqId === 'NFR-001');
  assert.equal(autoRow.id, 'TM-NFR-001');
  const singleGeneric = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: dr.testPlan,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[NFR-001] auth check via generic tag', passed: true, recordedRequests: 2, requestLog: [{ status: 401 }, { status: 403 }] }],
      },
    }],
  }).nfrRows[0];
  assert.equal(singleGeneric.status, 'verified');
  assert.deepEqual(singleGeneric.verifiedMatrixIds, ['TM-NFR-001']);

  // Single-row NFR must NOT match a case explicitly scoped to another matrix ID
  const scopedOther = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    testPlan: dr.testPlan,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[NFR-001][TM-001] belongs to another matrix row', passed: true, recordedRequests: 1 }],
      },
    }],
  }).nfrRows[0];
  assert.equal(scopedOther.status, 'untested');
  assert.deepEqual(scopedOther.missingMatrixIds, ['TM-NFR-001']);

  // 3d. Unspecified testMatrix preserves historical 'uncovered' behavior
  const noMatrix = appendNfrRowsToRtm({ rows: [] }, {
    spec: AUTH_NFR_SPEC,
    attempts: [{ http: { passed: 1, failed: 0, cases: [{ name: '[NFR-001] check', passed: true, recordedRequests: 1 }] } }],
  }).nfrRows[0];
  assert.equal(noMatrix.status, 'uncovered');
  assert.deepEqual(noMatrix.testMatrixIds, []);
  assert.deepEqual(noMatrix.missingMatrixIds, []);
  assert.match(noMatrix.executionSummary, /测试矩阵中缺少此项/u);
});

test('SE-N-4: preserves API requires/needs login word-boundary fix and deduplicated performance P95 evidence across multi-row NFR', () => {
  // 4a. API requires login vs API needs login & UI NFR with api-only matrix row
  const spec = {
    title: 'Word Boundary & Perf',
    nonFunctionalRequirements: [
      { id: 'NFR-001', category: 'security', requirement: 'API requires login', testableClause: 'API requires login -> 401' },
      { id: 'NFR-002', category: 'security', requirement: 'API needs login', testableClause: 'API needs login -> 401' },
      { id: 'NFR-003', category: 'security', requirement: 'UI requires visible login', testableClause: 'Desktop UI shows visible login' },
      { id: 'NFR-004', category: 'performance', requirement: 'list latency', testableClause: '列表接口至少 100 次请求，P95 响应时间小于 300ms' },
    ],
  };
  const testPlan = {
    testMatrix: [
      { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api' },
      { id: 'TM-NFR-002', reqId: 'NFR-002', viewport: 'api' },
      { id: 'TM-NFR-003', reqId: 'NFR-003', viewport: 'api' },
      { id: 'TM-NFR-004A', reqId: 'NFR-004', viewport: 'api', scenario: '热缓存列表延迟' },
      { id: 'TM-NFR-004B', reqId: 'NFR-004', viewport: 'api', scenario: '带筛选条件列表延迟' },
    ],
  };

  // Multi-[TM] title on NFR-004 with only 60 timings must NOT double-count as 120
  const underSampled = appendNfrRowsToRtm({ rows: [] }, {
    spec,
    testPlan,
    attempts: [{
      http: {
        cases: [
          { name: '[TM-NFR-001] requires login 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-002] needs login 401', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-003] api check cannot replace desktop UI', passed: true, recordedRequests: 1 },
          { name: '[TM-NFR-004A][TM-NFR-004B] combined latency', passed: true, requestDurationsMs: Array(60).fill(50) },
        ],
      },
    }],
  }).nfrRows;

  assert.equal(underSampled.find(r => r.reqId === 'NFR-001').status, 'verified');
  assert.equal(underSampled.find(r => r.reqId === 'NFR-002').status, 'verified');
  const uiApiOnly = underSampled.find(r => r.reqId === 'NFR-003');
  assert.equal(uiApiOnly.status, 'untested');
  assert.deepEqual(uiApiOnly.missingMatrixIds, ['TM-NFR-003']);
  assert.match(uiApiOnly.executionSummary, /仅接口测试无法替代桌面浏览器验证/u);

  const perfRow = underSampled.find(r => r.reqId === 'NFR-004');
  assert.equal(perfRow.status, 'untested');
  assert.match(perfRow.executionSummary, /已采集 60 次，要求 100 次/u);

  // One perf row passing 100 samples while the second perf row is missing -> still untested, naming TM-NFR-004B
  const partialPerf = appendNfrRowsToRtm({ rows: [] }, {
    spec: { nonFunctionalRequirements: [spec.nonFunctionalRequirements[3]] },
    testPlan: { testMatrix: testPlan.testMatrix.slice(3) },
    attempts: [{
      http: {
        cases: [{ name: '[TM-NFR-004A] hot latency', passed: true, requestDurationsMs: Array(100).fill(40) }],
      },
    }],
  }).nfrRows[0];
  assert.equal(partialPerf.status, 'untested');
  assert.deepEqual(partialPerf.verifiedMatrixIds, ['TM-NFR-004A']);
  assert.deepEqual(partialPerf.missingMatrixIds, ['TM-NFR-004B']);

  // Both perf rows passing with 50 + 50 timings < 300ms -> verified
  const fullPerf = appendNfrRowsToRtm({ rows: [] }, {
    spec: { nonFunctionalRequirements: [spec.nonFunctionalRequirements[3]] },
    testPlan: { testMatrix: testPlan.testMatrix.slice(3) },
    attempts: [{
      http: {
        cases: [
          { name: '[TM-NFR-004A] hot latency', passed: true, requestDurationsMs: Array(50).fill(40) },
          { name: '[TM-NFR-004B] filtered latency', passed: true, requestDurationsMs: Array(50).fill(120) },
        ],
      },
    }],
  }).nfrRows[0];
  assert.equal(fullPerf.status, 'verified');
  assert.deepEqual(fullPerf.verifiedMatrixIds, ['TM-NFR-004A', 'TM-NFR-004B']);
  assert.match(fullPerf.executionSummary, /共 100 次请求/u);
});

test('SE-N-5: rtm.nfrRows, rtm.summary, delivery summary diagnostics, and integration report align on missing vs passing NFR items', () => {
  const prd = { inScope: [{ id: 'PRD-001', title: '受保护页面', priority: 'P0' }] };
  const tasks = [{ id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }];
  const candidateFiles = [{ path: 'src/app.mjs' }];
  const okRelease = {
    status: 'checks_passed',
    candidateCommit: '3'.repeat(40),
    sourceHash: 'h3',
    coldStart: { skipped: false, httpStatus: 200 },
    http: { passed: 2, failed: 0 },
    browserSuite: { passed: 1, failed: 0 },
  };

  // Case A: TM-NFR-001 passes, desktop TM-NFR-002 missing
  const missingSecondAttempts = [{
    candidateCommit: '3'.repeat(40),
    sourceHash: 'h3',
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 2,
      failed: 0,
      cases: [
        { name: '[REQ-001][TM-001] 已登录返回 200', passed: true, recordedRequests: 1 },
        { name: '[TM-NFR-001] 匿名接口返回 401', passed: true, recordedRequests: 1 },
      ],
    },
    browser: {
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001] 桌面端首页可见', project: 'desktop', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  }];

  const baseRtm = buildRtmMatrix({
    prd,
    spec: MIXED_CHANNEL_NFR_SPEC,
    tasks,
    candidateFiles,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: missingSecondAttempts,
  });
  const fullRtm = appendNfrRowsToRtm(baseRtm, {
    spec: MIXED_CHANNEL_NFR_SPEC,
    prd,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: missingSecondAttempts,
  });

  assert.equal(fullRtm.nfrRows[0].status, 'untested');
  assert.deepEqual(fullRtm.nfrRows[0].verifiedMatrixIds, ['TM-NFR-001']);
  assert.deepEqual(fullRtm.nfrRows[0].missingMatrixIds, ['TM-NFR-002']);
  assert.deepEqual(fullRtm.summary.missingMatrixIds, ['TM-NFR-002']);
  assert.equal(fullRtm.summary.totalMatrixItems, 3);
  assert.equal(fullRtm.summary.verifiedMatrixCount, 2);
  assert.match(fullRtm.markdown, /TM-NFR-002/u);

  const integrationFail = buildIntegrationTestReport({
    spec: MIXED_CHANNEL_NFR_SPEC,
    rtm: fullRtm,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: missingSecondAttempts,
    releaseVerification: okRelease,
  });
  assert.equal(integrationFail.matrixComplete, false);
  assert.equal(integrationFail.overallPassed, false);
  assert.ok(integrationFail.missingMatrixItems.some(item => item.id === 'TM-NFR-002'));

  const deliveryFail = buildDeliverySummary({
    status: 'failed',
    phase: 'quality_gate',
    spec: MIXED_CHANNEL_NFR_SPEC,
    rtm: fullRtm,
    integrationReport: integrationFail,
    attempts: missingSecondAttempts,
  });
  const covDiag = deliveryFail.diagnostics.find(d => d.attribution === 'verification_coverage');
  assert.ok(covDiag, 'delivery summary should include verification_coverage diagnostic');
  assert.match(covDiag.actual, /TM-NFR-002/u);
  assert.doesNotMatch(covDiag.actual, /TM-NFR-001/u);
  assert.equal(covDiag.recommendedRetryNode, 'e2e_test');

  // Case B: both TM-NFR-001 and TM-NFR-002 pass -> RTM, summary, and integration report all pass
  const allPassAttempts = [{
    ...missingSecondAttempts[0],
    browser: {
      passed: 2,
      failed: 0,
      skipped: false,
      cases: [
        { name: '[REQ-001] 桌面端首页可见', project: 'desktop', passed: true },
        { name: '[TM-NFR-002] 桌面端展示未登录提示横幅', project: 'desktop', passed: true },
      ],
    },
  }];
  const passRtm = appendNfrRowsToRtm(
    buildRtmMatrix({
      prd,
      spec: MIXED_CHANNEL_NFR_SPEC,
      tasks,
      candidateFiles,
      testPlan: MIXED_CHANNEL_MATRIX,
      attempts: allPassAttempts,
    }),
    {
      spec: MIXED_CHANNEL_NFR_SPEC,
      prd,
      testPlan: MIXED_CHANNEL_MATRIX,
      attempts: allPassAttempts,
    },
  );
  assert.equal(passRtm.nfrRows[0].status, 'verified');
  assert.deepEqual(passRtm.summary.missingMatrixIds, []);
  assert.equal(passRtm.summary.verifiedMatrixCount, 3);

  const integrationPass = buildIntegrationTestReport({
    spec: MIXED_CHANNEL_NFR_SPEC,
    rtm: passRtm,
    testPlan: MIXED_CHANNEL_MATRIX,
    attempts: allPassAttempts,
    releaseVerification: okRelease,
  });
  assert.equal(integrationPass.matrixComplete, true);
  assert.equal(integrationPass.overallPassed, true);
});
