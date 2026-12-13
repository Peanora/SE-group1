import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { sealAgenticDeliveryArchive } from '../lib/agentic/delivery/archive.mjs';
import { createPreviewAndArchiveHandlers } from '../lib/agentic/delivery/preview-service.mjs';
import { buildAttemptRecord } from '../lib/agentic/nodes/acceptance.mjs';
import { releaseNode } from '../lib/agentic/nodes/release.mjs';
import { buildIntegrationTestReport, buildRtmMatrix } from '../lib/agentic/reports.mjs';

const COMMIT_V1 = '1'.repeat(40);
const COMMIT_V2 = '2'.repeat(40);

const BASE_SPEC = {
  title: 'Version Bound App',
  requirements: [
    { id: 'REQ-001', prdId: 'PRD-001', title: '创建任务', priority: 'P0', description: '正常创建并校验空标题' },
  ],
};
const BASE_PRD = {
  inScope: [{ id: 'PRD-001', title: '创建任务', priority: 'P0' }],
};
const BASE_TASKS = [
  { id: 'TASK-001', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] },
];
const BASE_TEST_PLAN = {
  testMatrix: [
    { id: 'TM-001', reqId: 'REQ-001', dimension: '正常路径', scenario: '正常创建', inputType: 'positive', viewport: 'api', expectedResult: '201' },
    { id: 'TM-002', reqId: 'REQ-001', dimension: '桌面交互', scenario: '桌面展示', inputType: 'positive', viewport: 'desktop', expectedResult: '显示新任务' },
  ],
  exitCriteria: [],
};

const FILES_V1 = [
  { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "v1" }) }; }\n' },
  { path: 'public/index.html', content: '<!doctype html><html><body>v1</body></html>\n' },
];
const FILES_V2 = [
  { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "v2" }) }; }\n' },
  { path: 'public/index.html', content: '<!doctype html><html><body>v2</body></html>\n' },
];
const HASH_V1 = computeSourceHash(FILES_V1);
const HASH_V2 = computeSourceHash(FILES_V2);

const VALID_HTTP_SCRIPT = `
import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson } from './harness.mjs';

test('[REQ-001][TM-001] 正常创建', async () => {
  const res = await requestJson('/api/tasks', { method: 'GET' });
  assert.equal(res.status, 200);
});
`.trim() + '\n';

const VALID_BROWSER_SCRIPT = `
import { test, expect } from './fixtures.mjs';

test('[REQ-001][TM-002] 桌面展示', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('body')).toContainText('v2');
});
`.trim() + '\n';

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

function buildAcceptanceReview(passed) {
  return {
    verdict: passed ? 'pass' : 'fail',
    openBlockingIssues: passed ? 0 : 1,
    blockingCodeDefects: passed ? [] : [{ key: 'defect', title: 'REQ-001 fail', detail: 'bad' }],
    blockingVerificationGaps: [],
    advisories: [],
    summary: passed ? 'ok' : 'fail',
  };
}

function buildAcceptanceExecution(sourceHash, { emptyCases, passed }) {
  const httpCases = emptyCases
    ? []
    : [{ name: '[REQ-001][TM-001] 正常创建', passed, recordedRequests: 2, requestDurationsMs: [14, 18] }];
  const browserCases = emptyCases
    ? []
    : [{ name: '[REQ-001][TM-002] 桌面展示', project: 'desktop', passed }];
  const passCount = passed ? 1 : 0;
  const failCount = passed ? 0 : 1;
  return {
    sourceHash,
    http: {
      ok: passed,
      passed: passCount,
      failed: failCount,
      cases: httpCases,
      failures: [],
      latencyStats: { count: 2, avgMs: 16, p95Ms: 18, maxMs: 18 },
    },
    browserSuite: {
      ok: passed,
      passed: passCount,
      failed: failCount,
      skipped: false,
      notRun: 0,
      cases: browserCases,
      failures: [],
    },
    terminationConfirmed: true,
    sourceUnchanged: true,
  };
}

function makeAcceptancePayload(candidateCommit, sourceHash, { emptyCases = false, passed = true } = {}) {
  return {
    status: passed ? 'passed' : 'failed',
    routing: passed ? 'accepted' : 'rework_code',
    candidateCommit,
    sourceHash,
    reportMarkdown: '# Review Report\n',
    evidenceIndex: '# Evidence Index\n',
    scripts: {
      httpHash: sha256Hex(VALID_HTTP_SCRIPT),
      browserHash: sha256Hex(VALID_BROWSER_SCRIPT),
      httpTestCode: VALID_HTTP_SCRIPT,
      browserTestCode: VALID_BROWSER_SCRIPT,
      browserTitles: ['[REQ-001][TM-002] 桌面展示'],
    },
    review: buildAcceptanceReview(passed),
    execution: buildAcceptanceExecution(sourceHash, { emptyCases, passed }),
  };
}

function makeCodingPayload(files, candidateCommit, sourceHash) {
  return { status: 'completed', turns: 2, files, candidateCommit, sourceHash };
}

function makeSelfCheck(extra = {}) {
  return {
    ok: true,
    tests: { passed: 2, failed: 0 },
    smoke: { ok: true },
    ...extra,
  };
}

function makeReleaseCtx(tmpDir, { coding, acceptance, attempts, verifyArchive = false }) {
  return {
    projectId: 'proj-e3',
    runId: 'run-e3-0001',
    rootDir: tmpDir,
    estimateHistoryDir: path.join(tmpDir, 'history'),
    attemptNumber: Math.max(1, attempts.length),
    attemptId: `attempt-${Math.max(1, attempts.length)}`,
    startedAt: Date.now() - 300,
    priorDurationMs: 0,
    effectiveRequirements: '创建任务并校验空标题',
    meetingResult: { prd: BASE_PRD, prdMarkdown: '# PRD\n' },
    specResult: { spec: BASE_SPEC, specMarkdown: '# Spec\n' },
    taskPlan: { tasks: BASE_TASKS },
    designReview: { testPlan: BASE_TEST_PLAN },
    attempts,
    lastCoding: coding,
    lastAcceptance: acceptance,
    allReceipts: [],
    bugTracker: [],
    tracer: createPipelineTracer({ workflowTemplate: 'standard' }),
    verifyArchive,
    onProgress() {},
  };
}

function createMockRuntimeStarter() {
  return async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      pid: null,
      async stop() {
        await new Promise(resolve => server.close(resolve));
        return { status: 'stopped', terminationConfirmed: true, sourceUnchanged: true };
      },
    };
  };
}

function createFakeArchiveHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('SE-E3-1: buildAttemptRecord binds actual candidateCommit and sourceHash without relabeling drifted evidence', () => {
  const codingV2 = makeCodingPayload(FILES_V2, COMMIT_V2, HASH_V2);
  const acceptanceV2 = makeAcceptancePayload(COMMIT_V2, HASH_V2);
  const aligned = buildAttemptRecord(
    { attemptId: 'attempt-2', attemptNumber: 2, lastSelf: makeSelfCheck() },
    codingV2,
    acceptanceV2,
  );
  assert.equal(aligned.candidateCommit, COMMIT_V2);
  assert.equal(aligned.sourceHash, HASH_V2);
  assert.equal(aligned.selfCheck.candidateCommit, COMMIT_V2);
  assert.equal(aligned.selfCheck.sourceHash, HASH_V2);
  assert.equal(aligned.http.candidateCommit, COMMIT_V2);
  assert.equal(aligned.http.sourceHash, HASH_V2);
  assert.equal(aligned.browser.candidateCommit, COMMIT_V2);
  assert.equal(aligned.browser.sourceHash, HASH_V2);
  assert.equal(aligned.review.candidateCommit, COMMIT_V2);
  assert.equal(aligned.review.sourceHash, HASH_V2);

  // Drifted acceptance (ran on v1 while coding is v2) must retain actual v1 binding instead of forging v2
  const acceptanceV1 = makeAcceptancePayload(COMMIT_V1, HASH_V1);
  const drifted = buildAttemptRecord(
    { attemptId: 'attempt-2', attemptNumber: 2, lastSelf: makeSelfCheck({ candidateCommit: COMMIT_V1, sourceHash: HASH_V1 }) },
    codingV2,
    acceptanceV1,
  );
  assert.equal(drifted.candidateCommit, COMMIT_V1);
  assert.equal(drifted.sourceHash, HASH_V1);
  assert.equal(drifted.selfCheck.candidateCommit, COMMIT_V1);
  assert.equal(drifted.http.candidateCommit, COMMIT_V1);
  assert.equal(drifted.browser.candidateCommit, COMMIT_V1);
  assert.equal(drifted.review.candidateCommit, COMMIT_V1);
});

test('SE-E3-2: releaseNode.run binds preSeal RTM and Integration reports to the actual v2 attempt without synthesizing virtual attempts', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'se-e3-release-pos-'));
  try {
    const codingV1 = makeCodingPayload(FILES_V1, COMMIT_V1, HASH_V1);
    const codingV2 = makeCodingPayload(FILES_V2, COMMIT_V2, HASH_V2);
    const acceptanceV1 = makeAcceptancePayload(COMMIT_V1, HASH_V1, { passed: false });
    const acceptanceV2 = makeAcceptancePayload(COMMIT_V2, HASH_V2, { passed: true });
    const attempt1 = buildAttemptRecord({ attemptId: 'attempt-1', attemptNumber: 1, lastSelf: makeSelfCheck() }, codingV1, acceptanceV1);
    const attempt2 = buildAttemptRecord({ attemptId: 'attempt-2', attemptNumber: 2, lastSelf: makeSelfCheck() }, codingV2, acceptanceV2);

    const ctx = makeReleaseCtx(tmpDir, {
      coding: codingV2,
      acceptance: acceptanceV2,
      attempts: [attempt1, attempt2],
      verifyArchive: false,
    });

    await releaseNode.run(ctx);
    assert.equal(ctx.attempts.length, 2);
    assert.equal(ctx.rtmReport.candidateCommit, COMMIT_V2);
    assert.equal(ctx.rtmReport.sourceHash, HASH_V2);
    assert.equal(ctx.rtmReport.rows[0].status, 'verified');
    assert.equal(ctx.integrationReport.candidateCommit, COMMIT_V2);
    assert.equal(ctx.integrationReport.sourceHash, HASH_V2);
    assert.equal(ctx.integrationReport.versionAligned, true);
    assert.equal(ctx.integrationReport.overallStatus, 'pending');
    assert.equal(ctx.integrationReport.exitCriteria.p0_verified, true);
    assert.equal(ctx.integrationReport.exitCriteria.unit_passed, true);
    assert.equal(ctx.integrationReport.exitCriteria.api_passed, true);
    assert.equal(ctx.integrationReport.exitCriteria.e2e_not_skipped, true);
    assert.equal(ctx.integrationReport.exitCriteria.no_blocking_review, true);
    assert.equal(ctx.preSealSummary.verdict, 'pending');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('SE-E3-3: releaseNode.run rejects candidate drift and never borrows old selfCheck or suites from v1', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'se-e3-release-neg-'));
  try {
    const codingV1 = makeCodingPayload(FILES_V1, COMMIT_V1, HASH_V1);
    const codingV2 = makeCodingPayload(FILES_V2, COMMIT_V2, HASH_V2);
    const passingV1Attempt = buildAttemptRecord(
      { attemptId: 'attempt-1', attemptNumber: 1, lastSelf: makeSelfCheck() },
      codingV1,
      makeAcceptancePayload(COMMIT_V1, HASH_V1, { passed: true }),
    );

    // Case A: attempts only has v1 while coding+acceptance are v2 WITH execution cases -> no fake v2 attempt, no stolen v1 selfCheck
    const ctxWithCases = makeReleaseCtx(tmpDir, {
      coding: codingV2,
      acceptance: makeAcceptancePayload(COMMIT_V2, HASH_V2, { passed: true }),
      attempts: [passingV1Attempt],
      verifyArchive: false,
    });
    await releaseNode.run(ctxWithCases);
    assert.equal(ctxWithCases.terminalResult.status, 'failed');
    assert.equal(ctxWithCases.terminalResult.phase, 'quality_gate');
    assert.equal(ctxWithCases.rtmReport.candidateCommit, COMMIT_V2);
    assert.equal(ctxWithCases.rtmReport.rows[0].status, 'untested');
    assert.equal(ctxWithCases.integrationReport.candidateCommit, COMMIT_V2);
    assert.equal(ctxWithCases.integrationReport.sourceHash, HASH_V2);
    assert.equal(ctxWithCases.integrationReport.versionAligned, false);
    assert.equal(ctxWithCases.integrationReport.layers[0].ok, false);
    assert.equal(ctxWithCases.integrationReport.layers[1].ok, false);
    assert.equal(ctxWithCases.integrationReport.layers[2].ok, false);
    assert.equal(ctxWithCases.integrationReport.exitCriteria.p0_verified, false);
    assert.equal(ctxWithCases.integrationReport.exitCriteria.no_blocking_review, false);
    assert.equal(ctxWithCases.integrationReport.overallPassed, false);
    assert.equal(ctxWithCases.preSealSummary.verdict, 'failed');
    assert.equal(ctxWithCases.deliverySummary.verdict, 'failed');

    // Case B: historical-style context (attempts only has v1, acceptance cases empty) still generates historical RTM stamped v1,
    // while Integration Report strictly evaluates v2 and refuses to pass v2
    const ctxHistorical = makeReleaseCtx(tmpDir, {
      coding: codingV2,
      acceptance: makeAcceptancePayload(COMMIT_V2, HASH_V2, { emptyCases: true, passed: true }),
      attempts: [passingV1Attempt],
      verifyArchive: false,
    });
    await releaseNode.run(ctxHistorical);
    assert.equal(ctxHistorical.rtmReport.candidateCommit, COMMIT_V1);
    assert.equal(ctxHistorical.rtmReport.sourceHash, HASH_V1);
    assert.equal(ctxHistorical.rtmReport.rows[0].status, 'verified');
    assert.equal(ctxHistorical.integrationReport.candidateCommit, COMMIT_V2);
    assert.equal(ctxHistorical.integrationReport.sourceHash, HASH_V2);
    assert.equal(ctxHistorical.integrationReport.versionAligned, false);
    assert.equal(ctxHistorical.integrationReport.exitCriteria.p0_verified, false);
    assert.equal(ctxHistorical.integrationReport.exitCriteria.unit_passed, false);
    assert.equal(ctxHistorical.integrationReport.overallPassed, false);
    assert.equal(ctxHistorical.preSealSummary.verdict, 'failed');
    assert.equal(ctxHistorical.terminalResult.status, 'failed');

    // Case C: same candidateCommit v2 in attempts, but mismatched sourceHash (HASH_V1 vs HASH_V2)
    const hashDriftAttempt = { ...passingV1Attempt, candidateCommit: COMMIT_V2, sourceHash: HASH_V1 };
    const ctxHashDrift = makeReleaseCtx(tmpDir, {
      coding: codingV2,
      acceptance: makeAcceptancePayload(COMMIT_V2, HASH_V2, { passed: true }),
      attempts: [hashDriftAttempt],
      verifyArchive: false,
    });
    await releaseNode.run(ctxHashDrift);
    assert.equal(ctxHashDrift.integrationReport.versionAligned, false);
    assert.equal(ctxHashDrift.integrationReport.overallPassed, false);
    assert.equal(ctxHashDrift.terminalResult.status, 'failed');

    // Case D: v2 attempt borrowing stale v1 selfCheck must fail L1
    const staleSelfAttempt = {
      ...buildAttemptRecord({ attemptId: 'attempt-2', attemptNumber: 2, lastSelf: makeSelfCheck() }, codingV2, makeAcceptancePayload(COMMIT_V2, HASH_V2)),
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true, candidateCommit: COMMIT_V1, sourceHash: HASH_V1 },
    };
    const ctxStaleSelf = makeReleaseCtx(tmpDir, {
      coding: codingV2,
      acceptance: makeAcceptancePayload(COMMIT_V2, HASH_V2, { passed: true }),
      attempts: [staleSelfAttempt],
      verifyArchive: false,
    });
    await releaseNode.run(ctxStaleSelf);
    assert.equal(ctxStaleSelf.integrationReport.layers[0].ok, false);
    assert.match(ctxStaleSelf.integrationReport.layers[0].detail, /旧候选版本自检结果/u);
    assert.equal(ctxStaleSelf.integrationReport.exitCriteria.unit_passed, false);
    assert.equal(ctxStaleSelf.integrationReport.overallPassed, false);
    assert.equal(ctxStaleSelf.terminalResult.status, 'failed');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

async function runReverifyScenario(tmpDir, { runId, sealed, deliveryOverride = {}, priorDeliveryOverride = null, attempts, rtm }) {
  const archiveDir = path.join(tmpDir, runId);
  await mkdir(archiveDir, { recursive: true });
  const zipPath = path.join(archiveDir, 'delivery.zip');
  const reportPath = path.join(archiveDir, 'report.json');
  await writeFile(zipPath, sealed.zipBytes);
  const delivery = {
    sha256: sealed.sha256,
    bytes: sealed.bytes,
    candidateCommit: sealed.manifest.candidateCommit,
    sourceHash: sealed.manifest.sourceHash,
    manifest: sealed.manifest,
    ...deliveryOverride,
  };
  const run = {
    id: runId,
    projectId: 'proj-reverify',
    spec: BASE_SPEC,
    designReview: { testPlan: BASE_TEST_PLAN },
    rtm,
    stages: [],
    events: [],
    nodeTraces: {},
    artifacts: [],
    automaticDelivery: {
      status: 'completed',
      phase: 'completed',
      spec: BASE_SPEC,
      attempts,
      delivery,
      usage: { calls: 1 },
      durationMs: 100,
    },
  };
  const priorDelivery = priorDeliveryOverride ? { ...delivery, ...priorDeliveryOverride } : delivery;
  await writeFile(reportPath, JSON.stringify({ runId, delivery: priorDelivery }, null, 2), 'utf8');

  const state = {
    scratchWorkDir: path.join(tmpDir, 'scratch'),
    executable: null,
    startRuntime: createMockRuntimeStarter(),
    runBrowser: false,
    coldStartCheck: async () => ({
      command: 'npm start',
      skipped: false,
      passed: true,
      httpStatus: 200,
      terminationConfirmed: true,
    }),
    verifyingRuns: new Set(),
    activeRuns: new Set(),
    archivePaths: () => ({ zip: zipPath, report: reportPath }),
    async persistRunState(_projectId, _runId, patch, mutate) {
      Object.assign(run.automaticDelivery, patch);
      mutate(run, new Date().toISOString());
    },
  };

  const handlers = createPreviewAndArchiveHandlers(state);
  const rv = await handlers.verifyArchive({ id: 'proj-reverify' }, run);
  return { run, rv, reportPath };
}

test('SE-E3-4: preview-service verifyArchive binds buildIntegrationTestReport to delivery candidateCommit and sourceHash', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'se-e3-preview-reverify-'));
  try {
    const codingV1 = makeCodingPayload(FILES_V1, COMMIT_V1, HASH_V1);
    const codingV2 = makeCodingPayload(FILES_V2, COMMIT_V2, HASH_V2);
    const acceptanceV1 = makeAcceptancePayload(COMMIT_V1, HASH_V1, { passed: true });
    const acceptanceV2 = makeAcceptancePayload(COMMIT_V2, HASH_V2, { passed: true });
    const attemptV1 = buildAttemptRecord({ attemptId: 'attempt-1', attemptNumber: 1, lastSelf: makeSelfCheck() }, codingV1, acceptanceV1);
    const attemptV2 = buildAttemptRecord({ attemptId: 'attempt-2', attemptNumber: 2, lastSelf: makeSelfCheck() }, codingV2, acceptanceV2);

    const sealedV2 = await sealAgenticDeliveryArchive({
      projectId: 'proj-reverify',
      runId: 'run-reverify-01',
      requirements: '创建任务并校验空标题',
      spec: BASE_SPEC,
      files: FILES_V2,
      candidateCommit: COMMIT_V2,
      acceptance: acceptanceV2,
    });
    const sealedV1 = await sealAgenticDeliveryArchive({
      projectId: 'proj-reverify',
      runId: 'run-reverify-04',
      requirements: '创建任务并校验空标题',
      spec: BASE_SPEC,
      files: FILES_V1,
      candidateCommit: COMMIT_V1,
      acceptance: acceptanceV1,
    });

    const v2Rtm = buildRtmMatrix({
      prd: BASE_PRD,
      spec: BASE_SPEC,
      tasks: BASE_TASKS,
      candidateFiles: FILES_V2,
      testPlan: BASE_TEST_PLAN,
      attempts: [attemptV2],
      candidateCommit: COMMIT_V2,
      sourceHash: HASH_V2,
    });
    const v1Rtm = buildRtmMatrix({
      prd: BASE_PRD,
      spec: BASE_SPEC,
      tasks: BASE_TASKS,
      candidateFiles: FILES_V1,
      testPlan: BASE_TEST_PLAN,
      attempts: [attemptV1],
      candidateCommit: COMMIT_V1,
      sourceHash: HASH_V1,
    });
    const persistedV2Rtm = { rows: v2Rtm.rows, summary: v2Rtm.summary, suiteSummary: v2Rtm.suiteSummary };

    // 1. Positive aligned reverify (including persisted rtm without candidateCommit/sourceHash, as emitted by context.mjs)
    const aligned = await runReverifyScenario(tmpDir, {
      runId: 'run-reverify-01',
      sealed: sealedV2,
      attempts: [attemptV1, attemptV2],
      rtm: persistedV2Rtm,
    });
    assert.equal(aligned.rv.candidateCommit, COMMIT_V2);
    assert.equal(aligned.run.integrationReport.candidateCommit, COMMIT_V2);
    assert.equal(aligned.run.integrationReport.sourceHash, HASH_V2);
    assert.equal(aligned.run.integrationReport.versionAligned, true);
    assert.equal(aligned.run.integrationReport.exitCriteria.p0_verified, true);
    assert.equal(aligned.run.integrationReport.exitCriteria.unit_passed, true);
    assert.equal(aligned.run.integrationReport.exitCriteria.api_passed, true);
    assert.equal(aligned.run.integrationReport.exitCriteria.e2e_not_skipped, true);
    assert.equal(aligned.run.integrationReport.exitCriteria.no_blocking_review, true);

    // 2. Negative: delivery & ZIP are v2, but attempts only contain v1 -> must NOT reuse v1 attempts
    const staleAttempts = await runReverifyScenario(tmpDir, {
      runId: 'run-reverify-02',
      sealed: sealedV2,
      attempts: [attemptV1],
      rtm: persistedV2Rtm,
    });
    assert.equal(staleAttempts.run.integrationReport.candidateCommit, COMMIT_V2);
    assert.equal(staleAttempts.run.integrationReport.versionAligned, false);
    assert.equal(staleAttempts.run.integrationReport.exitCriteria.p0_verified, false);
    assert.equal(staleAttempts.run.integrationReport.exitCriteria.unit_passed, false);
    assert.equal(staleAttempts.run.integrationReport.exitCriteria.api_passed, false);
    assert.equal(staleAttempts.run.integrationReport.exitCriteria.e2e_not_skipped, false);
    assert.equal(staleAttempts.run.integrationReport.overallPassed, false);
    assert.equal(staleAttempts.run.automaticDelivery.status, 'failed');

    // 3. Negative: delivery, attempts, ZIP are v2, but run.rtm is stale v1 -> versionAligned must fail
    const staleRtm = await runReverifyScenario(tmpDir, {
      runId: 'run-reverify-03',
      sealed: sealedV2,
      attempts: [attemptV1, attemptV2],
      rtm: v1Rtm,
    });
    assert.equal(staleRtm.run.integrationReport.versionAligned, false);
    assert.equal(staleRtm.run.integrationReport.exitCriteria.p0_verified, false);
    assert.equal(staleRtm.run.integrationReport.overallPassed, false);
    assert.equal(staleRtm.run.automaticDelivery.status, 'failed');

    // 4. Negative: delivery metadata claims v2 while ZIP on disk was sealed for v1 -> L4 must reject mismatch
    const mismatchedZip = await runReverifyScenario(tmpDir, {
      runId: 'run-reverify-04',
      sealed: sealedV1,
      deliveryOverride: { candidateCommit: COMMIT_V2, sourceHash: HASH_V2 },
      attempts: [attemptV2],
      rtm: v2Rtm,
    });
    assert.equal(mismatchedZip.rv.candidateCommit, COMMIT_V1);
    assert.equal(mismatchedZip.run.integrationReport.layers[3].ok, false);
    assert.match(mismatchedZip.run.integrationReport.layers[3].detail, /候选版本与当前被测提交不一致/u);
    assert.equal(mismatchedZip.run.integrationReport.overallPassed, false);
    assert.equal(mismatchedZip.run.automaticDelivery.status, 'failed');

    // 5. Negative: stored report.json delivery commit contradicts current delivery commit -> 409 conflict
    await assert.rejects(
      runReverifyScenario(tmpDir, {
        runId: 'run-reverify-05',
        sealed: sealedV2,
        priorDeliveryOverride: { candidateCommit: COMMIT_V1 },
        attempts: [attemptV2],
        rtm: v2Rtm,
      }),
      { status: 409 },
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('SE-E3-5: direct buildIntegrationTestReport blocks explicit version mismatches while keeping legacy versionless compatibility', () => {
  const okRelease = {
    status: 'checks_passed',
    archiveHash: createFakeArchiveHash(Buffer.from('zip')),
    sourceUnchanged: true,
    terminationConfirmed: true,
    coldStart: { passed: true, skipped: false, terminationConfirmed: true, httpStatus: 200 },
    http: { ok: true, passed: 1, failed: 0 },
    browserSuite: { ok: true, passed: 1, failed: 0 },
  };
  const v1Attempt = {
    candidateCommit: COMMIT_V1,
    sourceHash: HASH_V1,
    selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true, candidateCommit: COMMIT_V1, sourceHash: HASH_V1 },
    http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] ok', passed: true, recordedRequests: 1 }] },
    browser: { passed: 1, failed: 0, skipped: false, cases: [{ name: '[REQ-001] ui', project: 'desktop', passed: true }] },
    review: { verdict: 'pass', openBlockingIssues: 0, issues: [] },
  };

  // 1. Explicit target candidateCommit/sourceHash with no matching attempt fails even when RTM lacks version fields
  const unmatchedTarget = buildIntegrationTestReport({
    spec: BASE_SPEC,
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [v1Attempt],
    candidateCommit: COMMIT_V2,
    sourceHash: HASH_V2,
    releaseVerification: { ...okRelease, candidateCommit: COMMIT_V2, sourceHash: HASH_V2 },
  });
  assert.equal(unmatchedTarget.candidateCommit, COMMIT_V2);
  assert.equal(unmatchedTarget.versionAligned, false);
  assert.equal(unmatchedTarget.exitCriteria.p0_verified, false);
  assert.equal(unmatchedTarget.exitCriteria.unit_passed, false);
  assert.equal(unmatchedTarget.overallPassed, false);

  // 2. Stale review inside matching v2 attempt fails review gate
  const staleReviewReport = buildIntegrationTestReport({
    spec: BASE_SPEC,
    rtm: { candidateCommit: COMMIT_V2, sourceHash: HASH_V2, rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      ...v1Attempt,
      candidateCommit: COMMIT_V2,
      sourceHash: HASH_V2,
      selfCheck: { ok: true, testsPassed: 2, testsFailed: 0, smokeOk: true, candidateCommit: COMMIT_V2, sourceHash: HASH_V2 },
      review: { verdict: 'pass', openBlockingIssues: 0, issues: [], candidateCommit: COMMIT_V1, sourceHash: HASH_V1 },
    }],
    candidateCommit: COMMIT_V2,
    sourceHash: HASH_V2,
    releaseVerification: { ...okRelease, candidateCommit: COMMIT_V2, sourceHash: HASH_V2 },
  });
  assert.equal(staleReviewReport.exitCriteria.no_blocking_review, false);
  assert.equal(staleReviewReport.overallPassed, false);

  // 3. Versionless attempt cannot mask explicit contradiction between RTM commit (v1) and releaseVerification commit (v2)
  const crossArtifactConflict = buildIntegrationTestReport({
    spec: BASE_SPEC,
    rtm: { candidateCommit: COMMIT_V1, rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 0 },
      browser: { passed: 1, failed: 0, skipped: false },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: { ...okRelease, candidateCommit: COMMIT_V2 },
  });
  assert.equal(crossArtifactConflict.versionAligned, false);
  assert.equal(crossArtifactConflict.layers[3].ok, false);
  assert.equal(crossArtifactConflict.overallPassed, false);

  // 4. Pure legacy versionless inputs without contradictions remain compatible
  const legacyCompatible = buildIntegrationTestReport({
    spec: BASE_SPEC,
    rtm: { rows: [{ reqId: 'REQ-001', priority: 'P0', status: 'verified' }] },
    attempts: [{
      selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
      http: { passed: 1, failed: 0 },
      browser: { passed: 1, failed: 0, skipped: false },
      review: { verdict: 'pass', openBlockingIssues: 0 },
    }],
    releaseVerification: okRelease,
  });
  assert.equal(legacyCompatible.versionAligned, true);
  assert.equal(legacyCompatible.overallPassed, true);
});
