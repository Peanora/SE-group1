import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildDeliverySummary,
  buildDiagnosticItems,
  buildIntegrationTestReport,
  buildRtmMatrix,
} from '../lib/agentic/reports.mjs';
import { appendNfrRowsToRtm, normalizeDesignReviewOutput } from '../lib/agentic/design-review.mjs';
import { buildReviewRecord } from '../lib/agentic/nodes/acceptance.mjs';
import { releaseNode } from '../lib/agentic/nodes/release.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';

const BASE_SPEC = {
  title: 'Task App',
  requirements: [
    { id: 'REQ-001', prdId: 'PRD-001', title: '新增任务', priority: 'P0', description: '支持正常新增与空标题校验' },
  ],
};
const BASE_PRD = {
  inScope: [{ id: 'PRD-001', title: '新增任务', priority: 'P0' }],
};
const BASE_TASKS = [
  { id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] },
];
const BASE_FILES = [
  { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' },
  { path: 'public/index.html', content: '<!doctype html><html><body>ok</body></html>\n' },
];
const THREE_ROW_MATRIX = {
  testMatrix: [
    { id: 'TM-001', reqId: 'REQ-001', dimension: '正常路径', scenario: '正常新增', inputType: 'positive', viewport: 'api', expectedResult: '201' },
    { id: 'TM-002', reqId: 'REQ-001', dimension: '参数校验', scenario: '空标题400', inputType: 'negative', viewport: 'api', expectedResult: '400' },
    { id: 'TM-003', reqId: 'REQ-001', dimension: '桌面交互', scenario: '桌面端新增', inputType: 'positive', viewport: 'desktop', expectedResult: '列表展示新任务' },
  ],
};
const OK_RELEASE = {
  status: 'checks_passed',
  sourceUnchanged: true,
  terminationConfirmed: true,
  coldStart: { passed: true, skipped: false, terminationConfirmed: true, httpStatus: 200 },
  http: { ok: true, passed: 2, failed: 0 },
  browserSuite: { ok: true, passed: 1, failed: 0 },
};

test('SE-E1: missing negative matrix row TM-002 blocks verified/overallPassed/release even when TM-001 and TM-003 pass', async () => {
  const attemptsMissingTm002 = [{
    attemptId: 'attempt-1',
    candidateCommit: 'c'.repeat(40),
    sourceHash: computeSourceHash(BASE_FILES),
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 1,
      failed: 0,
      cases: [{ name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 2 }],
    },
    browser: {
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001][TM-003] 桌面端新增 (desktop)', project: 'desktop', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
    routing: 'accepted',
  }];

  const rtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: attemptsMissingTm002,
  });

  const row = rtm.rows[0];
  assert.equal(row.status, 'untested');
  assert.deepEqual(row.verifiedMatrixIds, ['TM-001', 'TM-003']);
  assert.deepEqual(row.missingMatrixIds, ['TM-002']);
  assert.equal(rtm.summary.verifiedCount, 0);
  assert.equal(rtm.summary.totalMatrixItems, 3);
  assert.equal(rtm.summary.verifiedMatrixCount, 2);
  assert.deepEqual(rtm.summary.missingMatrixIds, ['TM-002']);
  assert.match(row.executionSummary, /TM-002/u);
  assert.match(row.executionSummary, /空标题400/u);
  assert.match(rtm.markdown, /必测矩阵缺项告警.*TM-002/u);

  const report = buildIntegrationTestReport({
    spec: BASE_SPEC,
    rtm,
    attempts: attemptsMissingTm002,
    testPlan: THREE_ROW_MATRIX,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(report.exitCriteria.p0_verified, false);
  assert.equal(report.overallPassed, false);
  assert.equal(report.overallStatus, 'failed');
  assert.equal(report.missingMatrixItems.length, 1);
  assert.equal(report.missingMatrixItems[0].id, 'TM-002');

  const preSealSummary = buildDeliverySummary({
    preSeal: true,
    spec: BASE_SPEC,
    rtm,
    integrationReport: report,
    attempts: attemptsMissingTm002,
  });
  assert.equal(preSealSummary.verdict, 'failed');
  assert.ok(preSealSummary.diagnostics.some(d => d.actual.includes('TM-002') && d.recommendedRetryNode === 'api_test'));

  // Release node must refuse to mark completed when TM-002 is missing
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'se-e-release-block-'));
  try {
    const tracer = createPipelineTracer({ workflowTemplate: 'standard' });
    const sourceHash = computeSourceHash(BASE_FILES);
    const candidateCommit = 'c'.repeat(40);
    const ctx = {
      projectId: 'proj-se-e',
      runId: 'run-se-e-001',
      rootDir: tmpDir,
      estimateHistoryDir: path.join(tmpDir, 'history'),
      attemptNumber: 1,
      startedAt: Date.now() - 200,
      priorDurationMs: 0,
      effectiveRequirements: '新增任务并校验空标题',
      meetingResult: { prd: BASE_PRD, prdMarkdown: '# PRD' },
      specResult: { spec: BASE_SPEC, specMarkdown: '# Spec' },
      taskPlan: { tasks: BASE_TASKS },
      designReview: { testPlan: THREE_ROW_MATRIX },
      attempts: attemptsMissingTm002,
      lastCoding: { files: BASE_FILES, candidateCommit, sourceHash },
      lastAcceptance: {
        status: 'passed',
        routing: 'accepted',
        candidateCommit,
        sourceHash,
        reportMarkdown: '# Review',
        evidenceIndex: '# Evidence Index\n',
        scripts: {
          httpHash: 'a'.repeat(64),
          browserHash: 'b'.repeat(64),
          httpTestCode: 'import test from "node:test"; test("[REQ-001][TM-001] ok", () => {});\n',
          browserTestCode: 'import test from "node:test"; test("[REQ-001][TM-003] ok", () => {});\n',
        },
        review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [], advisories: [], issues: [] },
        execution: {
          http: attemptsMissingTm002[0].http,
          browserSuite: attemptsMissingTm002[0].browser,
          terminationConfirmed: true,
          sourceUnchanged: true,
        },
      },
      allReceipts: [],
      bugTracker: [],
      tracer,
      verifyArchive: false,
      onProgress() {},
    };

    await releaseNode.run(ctx);
    assert.equal(ctx.terminalResult.status, 'failed');
    assert.equal(ctx.terminalResult.phase, 'quality_gate');
    assert.match(ctx.terminalResult.error, /TM-002/u);
    assert.equal(ctx.rtmReport.rows[0].status, 'untested');
    assert.equal(ctx.integrationReport.overallPassed, false);
    assert.equal(ctx.deliverySummary.appendices.length, 3);
    assert.equal(ctx.deliverySummary.appendicesGenerated, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('SE-E2: legitimate multi-tag mapping, full coverage, and matrix-less compatibility pass cleanly', () => {
  // Multi-tag single HTTP test covering TM-001 + TM-002, plus desktop TM-003
  const multiTagAttempt = [{
    candidateCommit: 'd'.repeat(40),
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true },
    http: {
      passed: 1,
      failed: 0,
      cases: [{ name: '[REQ-001][TM-001][TM-002] 正常新增与空标题400校验', passed: true, recordedRequests: 3 }],
    },
    browser: {
      passed: 1,
      failed: 0,
      skipped: false,
      cases: [{ name: '[REQ-001][TM-003] 桌面端新增 (desktop)', project: 'desktop', passed: true }],
    },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  }];
  const multiRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: multiTagAttempt,
  });
  assert.equal(multiRtm.rows[0].status, 'verified');
  assert.deepEqual(multiRtm.rows[0].verifiedMatrixIds, ['TM-001', 'TM-002', 'TM-003']);
  assert.deepEqual(multiRtm.rows[0].missingMatrixIds, []);

  const multiReport = buildIntegrationTestReport({
    spec: BASE_SPEC,
    rtm: multiRtm,
    attempts: multiTagAttempt,
    testPlan: THREE_ROW_MATRIX,
    releaseVerification: OK_RELEASE,
  });
  assert.equal(multiReport.exitCriteria.p0_verified, true);
  assert.equal(multiReport.overallPassed, true);

  // Wrong-channel multi-tag: HTTP case claiming desktop TM-003 must NOT satisfy TM-003
  const wrongChannelRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: [{
      http: {
        passed: 1,
        failed: 0,
        cases: [{ name: '[REQ-001][TM-001][TM-002][TM-003] all in http', passed: true, recordedRequests: 3 }],
      },
      browser: { passed: 0, failed: 0, skipped: false, cases: [] },
      review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
    }],
  });
  assert.equal(wrongChannelRtm.rows[0].status, 'untested');
  assert.deepEqual(wrongChannelRtm.rows[0].missingMatrixIds, ['TM-003']);
  assert.match(wrongChannelRtm.rows[0].missingMatrixItems[0].reason, /缺少桌面浏览器执行证据/u);

  // Matrix-less compatibility: no testPlan / empty testMatrix still verifies via [REQ-001]
  const legacyNoMatrix = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    attempts: [{
      http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] add task', passed: true, recordedRequests: 1 }] },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] desktop', passed: true }] },
      review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
    }],
  });
  assert.equal(legacyNoMatrix.rows[0].status, 'verified');
});

test('SE-E3: latest same-candidate isolation, title collision, skip masking, and ID boundary guards', () => {
  // 1. Stale older candidate commit passing TM-002 must NOT verify newer candidate missing TM-002
  const staleCandidateRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: [
      {
        candidateCommit: '1'.repeat(40),
        http: {
          passed: 2,
          failed: 0,
          cases: [
            { name: '[REQ-001][TM-001] ok', passed: true, recordedRequests: 1 },
            { name: '[REQ-001][TM-002] empty 400', passed: true, recordedRequests: 1 },
          ],
        },
        browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001][TM-003] ui', project: 'desktop', passed: true }] },
      },
      {
        candidateCommit: '2'.repeat(40),
        http: {
          passed: 1,
          failed: 0,
          cases: [{ name: '[REQ-001][TM-001] ok', passed: true, recordedRequests: 1 }],
        },
        browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001][TM-003] ui', project: 'desktop', passed: true }] },
      },
    ],
  });
  assert.equal(staleCandidateRtm.rows[0].status, 'untested');
  assert.deepEqual(staleCandidateRtm.rows[0].missingMatrixIds, ['TM-002']);

  // Explicit candidateCommit with no matching attempt -> untested
  const mismatchedCommitRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    candidateCommit: '3'.repeat(40),
    attempts: [{
      candidateCommit: '1'.repeat(40),
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[REQ-001][TM-001] ok', passed: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-002] empty 400', passed: true, recordedRequests: 1 },
        ],
      },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001][TM-003] ui', project: 'desktop', passed: true }] },
    }],
  });
  assert.equal(mismatchedCommitRtm.rows[0].status, 'untested');
  assert.deepEqual(mismatchedCommitRtm.rows[0].missingMatrixIds, ['TM-001', 'TM-002', 'TM-003']);

  // 2. Duplicate/colliding case title: passing duplicate cannot overwrite failed case
  const titleCollisionRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: [{
      http: {
        passed: 2,
        failed: 1,
        cases: [
          { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-002] 空标题400', passed: false, recordedRequests: 1 },
          { name: '[REQ-001][TM-002] 空标题400', passed: true, recordedRequests: 1 },
        ],
      },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001][TM-003] ui', project: 'desktop', passed: true }] },
    }],
  });
  assert.equal(titleCollisionRtm.rows[0].status, 'failed');
  assert.deepEqual(titleCollisionRtm.rows[0].failedMatrixIds, ['TM-002']);

  // 3. Skip masking: passing case with same TM tag or skipped:true + passed:true cannot verify TM-002
  const skipMaskRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: [{
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-002] 空标题400', passed: true, skipped: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-002] 空标题400', passed: true, recordedRequests: 1 },
        ],
      },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001][TM-003] ui', project: 'desktop', passed: true }] },
    }],
  });
  assert.equal(skipMaskRtm.rows[0].status, 'untested');
  assert.deepEqual(skipMaskRtm.rows[0].missingMatrixIds, ['TM-002']);

  // 4. Substring & bare-ID collision: [TM-0020] or bare "TM-002" must not satisfy TM-002
  const idCollisionRtm = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    testPlan: THREE_ROW_MATRIX,
    attempts: [{
      http: {
        passed: 2,
        failed: 0,
        cases: [
          { name: '[REQ-001][TM-001] 正常新增', passed: true, recordedRequests: 1 },
          { name: '[REQ-001][TM-0020] covers TM-002 prose', passed: true, recordedRequests: 1 },
        ],
      },
      browser: { passed: 1, failed: 0, cases: [{ name: '[REQ-001][TM-003] ui', project: 'desktop', passed: true }] },
    }],
  });
  assert.equal(idCollisionRtm.rows[0].status, 'untested');
  assert.deepEqual(idCollisionRtm.rows[0].missingMatrixIds, ['TM-002']);
});

const runtimeContract = {
  id: 'NFR-101', category: 'compatibility', requirement: '遵守平台运行契约，使用内置模块。',
  metric: '不安装额外依赖', testableClause: '在 Node.js 22 启动 ESM 应用，实际访问 JSON 接口并使用 node:sqlite 持久化。',
};
function evaluateCompatibility(nfr, example = {}, matrix = {}) {
  const testPlan = { testMatrix: [{ id: 'TM-501', reqId: nfr.id, viewport: 'api', ...matrix }] };
  const http = { name: '[TM-501] [NFR-101] 启动并访问资源', recordedRequests: 1, passed: true, ...example };
  const spec = { nonFunctionalRequirements: [nfr] };
  return appendNfrRowsToRtm({ rows: [] }, {
    spec, testPlan, attempts: [{ http: { passed: 1, failed: 0, cases: [http] } }],
  }).nfrRows[0];
}

test('a server runtime contract uses recorded HTTP cases in planning and final verification', () => {
  const spec = { ...BASE_SPEC, nonFunctionalRequirements: [runtimeContract] };
  const dr = normalizeDesignReviewOutput({ verdict: 'pass', testPlan: { testMatrix: [] } }, { spec });
  const row = dr.testPlan.testMatrix.find(item => item.reqId === runtimeContract.id);
  assert.equal(row.viewport, 'api');
  const evidence = evaluateCompatibility(runtimeContract);
  assert.equal(evidence.status, 'verified');
  assert.deepEqual(evidence.verifiedMatrixIds, ['TM-501']);
  assert.equal(evidence.matrixResults[0].expectedChannel, 'http');
});

test('runtime compatibility still rejects no-op, skipped, failed, unlinked and wrong-channel cases', () => {
  for (const example of [{ recordedRequests: 0 }, { skipped: true }, { name: '[TM-502] unrelated' }]) {
    assert.equal(evaluateCompatibility(runtimeContract, example).status, 'untested');
  }
  assert.equal(evaluateCompatibility(runtimeContract, { passed: false }).status, 'failed');
  assert.equal(evaluateCompatibility(runtimeContract, {}, { viewport: 'desktop' }).status, 'untested');
});

test('an HTTP-only runtime check cannot stand in for browser, layout, mixed or unspecified compatibility', () => {
  for (const constraint of ['页面渲染正常', '浏览器支持', '支持移动端', 'Chrome and Safari', 'desktop layout', '适配 390px']) {
    for (const field of ['testableClause', 'metric']) {
      const nfr = { ...runtimeContract, [field]: runtimeContract[field] + ' ' + constraint };
      assert.equal(evaluateCompatibility(nfr).status, 'untested', constraint);
    }
    assert.equal(evaluateCompatibility(runtimeContract, {}, { expectedResult: constraint }).status, 'untested');
  }
  assert.equal(evaluateCompatibility({ ...runtimeContract, testableClause: '兼容当前环境' }).status, 'untested');
  assert.equal(evaluateCompatibility({ ...runtimeContract, category: 'usability' }).status, 'untested');
});

test('SE-E4: NFR word boundary prevents "API requires login" and "random domain" from misclassifying as desktop UI', () => {
  const spec = {
    title: 'Auth API',
    requirements: [{ id: 'REQ-001', title: 'Login' }],
    nonFunctionalRequirements: [
      { id: 'NFR-001', category: 'security', requirement: 'API requires login', testableClause: 'API requires login and returns 401 when anonymous' },
      { id: 'NFR-002', category: 'security', requirement: 'API needs login', testableClause: 'API needs login and returns 401 when anonymous' },
      { id: 'NFR-003', category: 'security', requirement: 'API returns random domain token', testableClause: 'Token uses random domain-scoped value' },
      { id: 'NFR-004', category: 'security', requirement: 'UI requires login banner', testableClause: 'Desktop UI shows visible login form' },
    ],
  };

  const dr = normalizeDesignReviewOutput({ verdict: 'pass', testPlan: { testMatrix: [] } }, { spec });
  const matrixByReq = new Map(dr.testPlan.testMatrix.map(row => [row.reqId, row]));
  assert.equal(matrixByReq.get('NFR-001').viewport, 'api');
  assert.equal(matrixByReq.get('NFR-002').viewport, 'api');
  assert.equal(matrixByReq.get('NFR-003').viewport, 'api');
  assert.equal(matrixByReq.get('NFR-004').viewport, 'api'); // security category auto-maps api, while requiresBrowserChannel catches UI!

  const testPlan = {
    testMatrix: [
      { id: 'TM-NFR-001', reqId: 'NFR-001', viewport: 'api' },
      { id: 'TM-NFR-002', reqId: 'NFR-002', viewport: 'api' },
      { id: 'TM-NFR-003', reqId: 'NFR-003', viewport: 'api' },
      { id: 'TM-NFR-004', reqId: 'NFR-004', viewport: 'desktop' },
    ],
  };
  const attempts = [{
    http: {
      passed: 4,
      failed: 0,
      cases: [
        { name: '[TM-NFR-001] API requires login returns 401', passed: true, recordedRequests: 1 },
        { name: '[TM-NFR-002] API needs login returns 401', passed: true, recordedRequests: 1 },
        { name: '[TM-NFR-003] random domain token', passed: true, recordedRequests: 1 },
        { name: '[TM-NFR-004] HTTP only check', passed: true, recordedRequests: 1 },
      ],
    },
    browser: { passed: 0, failed: 0, cases: [] },
  }];

  const withNfr = appendNfrRowsToRtm({ rows: [] }, { spec, testPlan, attempts });
  const statusById = Object.fromEntries(withNfr.nfrRows.map(r => [r.reqId, r.status]));
  assert.equal(statusById['NFR-001'], 'verified', '"API requires login" must verify via API just like "API needs login"');
  assert.equal(statusById['NFR-002'], 'verified');
  assert.equal(statusById['NFR-003'], 'verified', '"random domain" must not trigger DOM UI check');
  assert.equal(statusById['NFR-004'], 'untested', 'actual UI NFR must still require desktop browser');

  // Verify NFR-004 passes once desktop browser executes it
  const withDesktop = appendNfrRowsToRtm({ rows: [] }, {
    spec,
    testPlan,
    attempts: [{
      http: attempts[0].http,
      browser: { passed: 1, failed: 0, cases: [{ name: '[TM-NFR-004] desktop login form visible', project: 'desktop', passed: true }] },
    }],
  });
  assert.equal(withDesktop.nfrRows.find(r => r.reqId === 'NFR-004').status, 'verified');
});

test('SE-E5: review.issues consistency and verification_gap browser attribution route to e2e_test instead of coding', () => {
  // Case A: acceptance.mjs buildReviewRecord preserves both split arrays and flat issues
  const recorded = buildReviewRecord({
    verdict: 'fail',
    routing: 'reverify_same_candidate',
    openBlockingIssues: 1,
    blockingCodeDefects: [],
    blockingVerificationGaps: [{
      bugId: 'BUG-R1-01',
      key: 'missing_desktop_filter_assertion',
      category: 'verification_gap',
      severity: 'blocking',
      title: '桌面端缺少筛选后持久化断言',
      detail: 'browser 用例未覆盖筛选状态刷新后保持',
      target: 'browser',
      rootCause: '未提供',
    }],
    advisories: [{
      bugId: 'BUG-R1-02',
      key: 'doc_note',
      category: 'documentation_evidence',
      severity: 'advisory',
      title: '补充说明',
      detail: '可选文档提示',
    }],
  }, 1);
  assert.equal(recorded.issues.length, 2);
  assert.equal(recorded.blockingVerificationGaps.length, 1);

  const diagsFromRecorded = buildDiagnosticItems({
    status: 'failed',
    phase: 'acceptance',
    attempts: [{ review: recorded }],
  });
  assert.equal(diagsFromRecorded.length, 1, 'must deduplicate blocking issue across review.issues and blockingVerificationGaps');
  assert.equal(diagsFromRecorded[0].attribution, 'test_gap');
  assert.equal(diagsFromRecorded[0].recommendedRetryNode, 'e2e_test');
  assert.deepEqual(diagsFromRecorded[0].blastRadius, ['review', 'release']);
  assert.match(diagsFromRecorded[0].expected, /原候选提交.*E2E/u);

  // Case B: attempt record with ONLY flat review.issues (legacy/serialized format)
  const flatBrowserAttempt = [{
    review: {
      verdict: 'fail',
      openBlockingIssues: 2,
      issues: [
        {
          category: 'verification_gap',
          severity: 'blocking',
          key: 'e2e_gap',
          title: '补测桌面端删除确认取消路径',
          detail: 'browser.test.mjs 缺少取消确认分支',
          target: 'browser',
        },
        {
          category: 'verification_gap',
          severity: 'blocking',
          key: 'api_gap',
          title: '补测空标题 400 接口',
          detail: 'http.test.mjs 未测空标题',
          target: 'http.test.mjs',
        },
        {
          category: 'documentation_evidence',
          severity: 'advisory',
          key: 'doc_only',
          title: '文档建议',
          detail: '非阻塞',
        },
      ],
    },
  }];
  const diagsFromFlat = buildDiagnosticItems({
    status: 'failed',
    phase: 'acceptance',
    attempts: flatBrowserAttempt,
  });
  assert.equal(diagsFromFlat.length, 2);
  assert.equal(diagsFromFlat[0].recommendedRetryNode, 'e2e_test');
  assert.equal(diagsFromFlat[1].recommendedRetryNode, 'api_test');
  assert.ok(diagsFromFlat.every(d => d.recommendedRetryNode !== 'coding'));

  // Case C: RTM also recognizes blocking code_defect inside review.issues
  const rtmWithReviewIssues = buildRtmMatrix({
    prd: BASE_PRD,
    spec: BASE_SPEC,
    tasks: BASE_TASKS,
    candidateFiles: BASE_FILES,
    attempts: [{
      http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] add', passed: true, recordedRequests: 1 }] },
      review: {
        verdict: 'fail',
        openBlockingIssues: 1,
        issues: [{ category: 'code_defect', severity: 'blocking', title: 'REQ-001 缺少标题长度校验', detail: 'REQ-001 未拦截超长标题' }],
      },
    }],
  });
  assert.equal(rtmWithReviewIssues.rows[0].status, 'failed');
});

test('SE-E6: interruption preserves previous passing evidence and current interruption, and failed summary never fabricates 3 appendices', () => {
  const nodeTraces = {
    intake: { nodeId: 'intake', status: 'passed', summary: '已锁定需求', artifacts: [{ name: 'requirements.md' }] },
    meeting: { nodeId: 'meeting', status: 'passed', summary: '会议通过', artifacts: [{ name: 'prd.md' }] },
    spec: { nodeId: 'spec', status: 'passed', summary: '规格通过', artifacts: [{ name: 'spec.md' }] },
    planning: { nodeId: 'planning', status: 'passed', summary: '规划通过', artifacts: [{ name: 'tasks.md' }] },
    design_review: { nodeId: 'design_review', status: 'passed', summary: '设计评审通过', artifacts: [{ name: 'test-plan.md' }] },
    coding: { nodeId: 'coding', status: 'passed', summary: '编码单测 4/4 通过', artifacts: [] },
    api_test: { nodeId: 'api_test', status: 'passed', summary: 'HTTP 5 通过 / 0 失败', artifacts: [{ name: 'http-test-log-r1.txt' }] },
    e2e_test: {
      nodeId: 'e2e_test',
      status: 'failed',
      summary: 'Edge browser process disconnected during retry',
      testSuite: { passed: 3, failed: 0, skipped: false },
      artifacts: [{ name: 'e2e-test-log-r1.txt' }],
    },
    review: { nodeId: 'review', status: 'pending', summary: '', artifacts: [] },
    release: { nodeId: 'release', status: 'pending', summary: '', artifacts: [] },
  };
  const attempts = [
    {
      attemptId: 'attempt-1',
      candidateCommit: 'a'.repeat(40),
      status: 'passed',
      routing: 'accepted',
      http: { passed: 5, failed: 0, failures: [] },
      browser: { passed: 3, failed: 0, skipped: false, failures: [] },
      review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
    },
  ];

  const summary = buildDeliverySummary({
    status: 'failed',
    phase: 'acceptance',
    error: 'Edge browser process disconnected during retry',
    spec: BASE_SPEC,
    nodeTraces,
    attempts,
    usage: { calls: 9, inputTokens: 12_000, outputTokens: 2_000, unknownUsageCalls: 0 },
    durationMs: 42_000,
  });

  // Preserves BOTH previous passing state and current interruption
  assert.equal(summary.verdict, 'failed');
  assert.ok(summary.interruption);
  assert.equal(summary.interruption.currentStage, 'e2e_test');
  assert.equal(summary.interruption.lastPassedStage, 'api_test');
  assert.equal(summary.interruption.lastPassedAttempt.attemptId, 'attempt-1');
  assert.match(summary.interruption.priorStagePassDetail, /上次通过 3 项用例/u);

  const apiGate = summary.gates.find(g => g.id === 'api_passed');
  const e2eGate = summary.gates.find(g => g.id === 'e2e_not_skipped');
  assert.equal(apiGate.status, 'passed');
  assert.match(apiGate.detail, /HTTP 5 通过/u);
  assert.equal(e2eGate.status, 'failed');
  assert.match(e2eGate.detail, /当前中断.*disconnected/u);
  assert.match(e2eGate.detail, /上次通过 3 项用例/u);

  // Diagnostic targets actual interrupted e2e_test stage, never blindly coding
  assert.equal(summary.diagnostics.length, 1);
  assert.equal(summary.diagnostics[0].stageId, 'e2e_test');
  assert.equal(summary.diagnostics[0].recommendedRetryNode, 'e2e_test');
  assert.match(summary.diagnostics[0].actual, /上次通过阶段：api_test/u);

  // Must NOT fabricate 3 appendices on failure before release
  assert.deepEqual(summary.appendices, []);
  assert.equal(summary.appendicesGenerated, false);
  assert.doesNotMatch(summary.markdown, /appendix-requirements-design\.md/u);
  assert.doesNotMatch(summary.markdown, /appendix-verification-rtm\.md/u);
  assert.doesNotMatch(summary.markdown, /appendix-review-metrics\.md/u);
  assert.match(summary.markdown, /尚未生成三份专题附录/u);
  assert.match(summary.markdown, /http-test-log-r1\.txt/u);

  // Stopped run after an earlier attempt had failures must STILL retain the stop interruption diagnostic
  const stoppedAfterFailure = buildDeliverySummary({
    status: 'stopped',
    phase: 'e2e_test',
    error: '用户手动停止',
    spec: BASE_SPEC,
    nodeTraces,
    attempts: [{
      attemptId: 'attempt-1',
      http: { passed: 4, failed: 1, failures: [{ name: '[REQ-001] old fail', message: 'Expected 201 got 500' }] },
      browser: { passed: 0, failed: 0, failures: [] },
      review: { verdict: 'fail', openBlockingIssues: 0, issues: [] },
    }],
  });
  assert.equal(stoppedAfterFailure.verdict, 'stopped');
  assert.ok(stoppedAfterFailure.diagnostics.some(d => d.attribution === 'operator_cancelled' && d.stageId === 'e2e_test'));
  assert.deepEqual(stoppedAfterFailure.appendices, []);
});
