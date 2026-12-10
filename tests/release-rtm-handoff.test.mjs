import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hashAcceptanceScripts } from '../lib/agentic/acceptance.mjs';
import { releaseNode } from '../lib/agentic/nodes/release.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { attachIssueEvidence } from '../lib/agentic/review/evidence.mjs';
import { normalizeSeatIssues } from '../lib/agentic/review/issues.mjs';
import { updateBugTracker } from '../lib/agentic/review/lifecycle.mjs';
import { readWebArchiveEntries } from '../lib/runtime/web-archive.mjs';

function registerReviewIssue(tracker, { key, sourceStage, candidateCommit, files }) {
  const file = files[0];
  const [issue] = normalizeSeatIssues([{
    key,
    sourceStage,
    evidence: { path: file.path, startLine: 1, endLine: 1, quote: file.content.split('\n')[0] },
  }]);
  const verifiedIssue = attachIssueEvidence(issue, files, { candidateCommit, sourceHash: computeSourceHash(files) });
  assert.equal(verifiedIssue.evidenceStatus, 'verified');
  return updateBugTracker(tracker, { issues: [verifiedIssue] });
}

test('releaseNode.run uses RTM in both archived pre-seal and final integration reports after rework', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'release-rtm-handoff-'));
  try {
    const tracer = createPipelineTracer({ workflowTemplate: 'standard' });
    const files = [
      { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' },
      { path: 'public/index.html', content: '<!doctype html><html><body>ok</body></html>\n' },
    ];
    const sourceHash = computeSourceHash(files);
    const candidateCommit = '0123456789abcdef0123456789abcdef01234567';
    const previousCommit = 'a'.repeat(40);
    const bugTracker = registerReviewIssue([], {
      key: 'first-delivery-rework',
      sourceStage: 'coding',
      candidateCommit: previousCommit,
      files: [{ path: 'src/app.mjs', content: 'export function createApp() {}' }],
    });
    const coding = { files, candidateCommit, sourceHash };
    const acceptance = {
      status: 'passed',
      routing: 'accepted',
      candidateCommit,
      sourceHash,
      reportMarkdown: '# Review Report\n',
      evidenceIndex: '# Evidence Index\n',
      scripts: hashAcceptanceScripts('', ''),
      review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [], advisories: [], summary: 'ok' },
      execution: {
        http: { passed: 1, failed: 0, cases: [], latencyStats: { count: 1, avgMs: 12, p95Ms: 12, maxMs: 12 } },
        browserSuite: { passed: 1, failed: 0, skipped: false, cases: [] },
        terminationConfirmed: true,
        sourceUnchanged: true,
      },
    };
    const ctx = {
      projectId: 'proj-rtm',
      runId: 'run-12345678',
      rootDir: tmpDir,
      estimateHistoryDir: path.join(tmpDir, 'history'),
      attemptNumber: 2,
      previousCommit,
      startedAt: Date.now() - 500,
      priorDurationMs: 0,
      effectiveRequirements: 'Build a minimal app',
      specResult: {
        spec: {
          title: 'Demo',
          requirements: [
            { id: 'REQ-001', title: 'Core', priority: 'P0', description: 'Core flow' },
            { id: 'REQ-002', title: 'Fallback', priority: 'P0', description: 'Fallback flow' },
          ],
        },
        specMarkdown: '# Spec\n',
      },
      taskPlan: {
        tasks: [{ id: 'T1', title: 'Implement app', requirementIds: ['REQ-001', 'REQ-002'], writePaths: ['src/app.mjs'] }],
      },
      designReview: {
        testPlan: {
          testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', scenario: 'Core works' }],
          exitCriteria: [],
        },
      },
      attempts: [{
        candidateCommit: 'abc12345',
        selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
        http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] core flow works', passed: true }] },
        browser: { passed: 1, failed: 0, skipped: false, cases: [{ name: '[REQ-001] browser core flow', passed: true }] },
        review: { verdict: 'pass', openBlockingIssues: 0 },
        routing: 'accepted',
      }],
      lastCoding: coding,
      lastAcceptance: acceptance,
      allReceipts: [],
      bugTracker,
      tracer,
      verifyArchive: true,
      coldStartCheck: false,
      runBrowser: false,
      runApiTest: false,
      onProgress() {},
    };

    await releaseNode.run(ctx);
    assert.equal(ctx.terminalResult?.status, 'completed');
    assert.equal(ctx.rtmReport?.rows?.length, 2);
    assert.equal(ctx.rtmReport?.rows?.[0]?.status, 'verified');
    assert.ok(ctx.integrationReport?.markdown?.includes('集成测试报告'));
    assert.deepEqual(ctx.rtmReport.untestedReqIds, ['REQ-002']);
    const { entries } = readWebArchiveEntries(ctx.terminalResult.zipBytes);
    const archived = entries.get('docs/integration-test-report.md').content;
    const final = ctx.integrationReport.markdown;
    for (const report of [archived, final]) {
      assert.match(report, /`p0_verified`[^\n]+`FAIL`/u);
    }
    assert.match(archived, /`zip_verified`[^\n]+`PENDING`/u);
    assert.notEqual(archived, final);
    const summary = ctx.terminalResult.artifacts.find(artifact => artifact.name === 'executive-summary.md');
    assert.match(summary.content, /\*\*Conditional Passed\*\*/u);
    assert.match(summary.content, /未测需求（1）：REQ-002/u);
    assert.equal(entries.get('delivery/executive-summary.md').content, summary.content);
    assert.equal(ctx.pspReport.errorDefectSplit.isIteration, false);
    assert.equal(ctx.pspReport.errorDefectSplit.errorCount, 1);
    assert.equal(ctx.pspReport.errorDefectSplit.defectCount, 0);
    assert.ok(ctx.pspReport.markdown.includes('首次交付前'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('releaseNode.run forwards meetingResult, designReview, B sourceStage, and per-issue Error/Defect split to PSP report', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'release-psp-e4-e6-'));
  try {
    const tracer = createPipelineTracer({ workflowTemplate: 'standard' });
    const files = [
      { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' },
      { path: 'public/index.html', content: '<!doctype html><html><body>ok</body></html>\n' },
    ];
    const sourceHash = computeSourceHash(files);
    const candidateCommit = '0123456789abcdef0123456789abcdef01234567';
    const previousDeliveryCommit = 'b'.repeat(40);
    const oldTracker = registerReviewIssue([], {
      key: 'old-release-defect',
      sourceStage: 'design_review',
      candidateCommit: previousDeliveryCommit,
      files: [{ path: 'src/app.mjs', content: 'export function createApp() { return null; }' }],
    });
    const bugTracker = registerReviewIssue(oldTracker, {
      key: 'current-candidate-error',
      sourceStage: 'coding',
      candidateCommit,
      files,
    });
    const ctx = {
      projectId: 'proj-psp',
      runId: 'run-iter-2',
      parentRunId: 'run-prev-1',
      previousDeliveryCommit,
      previousCommit: candidateCommit,
      rootDir: tmpDir,
      estimateHistoryDir: path.join(tmpDir, 'history'),
      attemptNumber: 1,
      startedAt: Date.now() - 500,
      priorDurationMs: 0,
      effectiveRequirements: 'Iterate on minimal app',
      meetingResult: { prd: { openIssues: [{ id: 'OI-1', question: '分页边界' }] } },
      specResult: {
        spec: {
          title: 'Iter Demo',
          requirements: [{ id: 'REQ-001', title: 'Core', priority: 'P0', description: 'Core flow' }],
        },
        specMarkdown: '# Spec\n',
      },
      taskPlan: {
        tasks: [{ id: 'T1', title: 'Implement app', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }],
      },
      designReview: {
        blockingFindings: [{ id: 'DR-02', detail: 'Schema mismatch' }],
        testPlan: { testMatrix: [{ id: 'TM-001', reqId: 'REQ-001', scenario: 'Core works' }], exitCriteria: [] },
      },
      attempts: [{
        candidateCommit: 'abc12345',
        selfCheck: { ok: true, testsPassed: 1, testsFailed: 0, smokeOk: true },
        http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] core flow works', passed: true }] },
        browser: { passed: 1, failed: 0, skipped: false, cases: [{ name: '[REQ-001] browser core flow', passed: true }] },
        review: { verdict: 'pass', openBlockingIssues: 0 },
        routing: 'accepted',
      }],
      lastCoding: { files, candidateCommit, sourceHash },
      lastAcceptance: {
        status: 'passed',
        routing: 'accepted',
        candidateCommit,
        sourceHash,
        reportMarkdown: '# Review Report\n',
        evidenceIndex: '# Evidence Index\n',
        scripts: {
          httpHash: 'a'.repeat(64),
          browserHash: 'b'.repeat(64),
          httpTestCode: 'import test from "node:test"; test("[REQ-001] ok", () => {});\n',
          browserTestCode: 'import test from "node:test"; test("[REQ-001] ok", () => {});\n',
        },
        review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [], advisories: [], summary: 'ok' },
        execution: {
          http: { passed: 1, failed: 0, cases: [{ name: '[REQ-001] ok', passed: true }], latencyStats: { count: 1, avgMs: 12, p95Ms: 12, maxMs: 12 } },
          browserSuite: { passed: 1, failed: 0, skipped: false, cases: [{ name: '[REQ-001] ok', passed: true }] },
          terminationConfirmed: true,
          sourceUnchanged: true,
        },
      },
      allReceipts: [],
      bugTracker,
      tracer,
      verifyArchive: false,
      onProgress() {},
    };

    await releaseNode.run(ctx);
    const amp = ctx.pspReport.defectAmplification;
    const reqPhase = amp.phases.find(p => p.phaseId === 'requirements');
    const designPhase = amp.phases.find(p => p.phaseId === 'design_review');
    assert.equal(reqPhase.found, 1);
    assert.equal(designPhase.found, 1);
    assert.equal(designPhase.injected, 1);
    assert.equal(designPhase.escapedToLater, 1);
    const split = ctx.pspReport.errorDefectSplit;
    assert.equal(split.isIteration, true);
    assert.equal(split.defectCount, 1);
    assert.equal(split.errorCount, 1);
    assert.deepEqual(split.defects.map(bug => bug.key), ['old-release-defect']);
    assert.deepEqual(split.errors.map(bug => bug.key), ['current-candidate-error']);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
