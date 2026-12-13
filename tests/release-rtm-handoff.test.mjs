import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'acorn';
import { releaseNode } from '../lib/agentic/nodes/release.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';
import { attachIssueEvidence } from '../lib/agentic/review/evidence.mjs';
import { normalizeSeatIssues } from '../lib/agentic/review/issues.mjs';
import { updateBugTracker } from '../lib/agentic/review/lifecycle.mjs';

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

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit);
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      walkAst(value, visit);
    }
  }
}

function isCtxRtmReportExpr(expr) {
  return expr?.type === 'MemberExpression'
    && !expr.computed
    && expr.object?.type === 'Identifier'
    && expr.object.name === 'ctx'
    && expr.property?.type === 'Identifier'
    && expr.property.name === 'rtmReport';
}

test('release.mjs passes rtm: ctx.rtmReport to both pre-seal and post-seal buildIntegrationTestReport calls', async () => {
  const source = await readFile(path.resolve('lib/agentic/nodes/release.mjs'), 'utf8');
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const calls = [];
  walkAst(ast, node => {
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'buildIntegrationTestReport') {
      calls.push(node);
    }
  });

  assert.equal(calls.length, 2, 'expected both pre-seal and post-seal buildIntegrationTestReport calls');
  for (const [idx, call] of calls.entries()) {
    const arg = call.arguments[0];
    assert.equal(arg?.type, 'ObjectExpression', `call #${idx + 1} must pass an options object`);
    const rtmProp = arg.properties.find(
      prop => prop.type === 'Property' && !prop.computed && prop.key?.type === 'Identifier' && prop.key.name === 'rtm',
    );
    assert.ok(rtmProp, `call #${idx + 1} must include rtm property`);
    assert.ok(isCtxRtmReportExpr(rtmProp.value), `call #${idx + 1} must pass rtm: ctx.rtmReport`);
  }
});

test('releaseNode.run reports a first delivery after rework and builds RTM and integration reports', async () => {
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
      scripts: {
        httpHash: 'a'.repeat(64),
        browserHash: 'b'.repeat(64),
        httpTestCode: 'import test from "node:test"; test("ok", () => {});\n',
        browserTestCode: 'import test from "node:test"; test("ok", () => {});\n',
      },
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
          requirements: [{ id: 'REQ-001', title: 'Core', priority: 'P0', description: 'Core flow' }],
        },
        specMarkdown: '# Spec\n',
      },
      taskPlan: {
        tasks: [{ id: 'T1', title: 'Implement app', requirementIds: ['REQ-001'], writePaths: ['src/app.mjs'] }],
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
      verifyArchive: false,
      onProgress() {},
    };

    await releaseNode.run(ctx);
    assert.equal(ctx.terminalResult?.status, 'failed');
    assert.equal(ctx.terminalResult?.phase, 'quality_gate');
    assert.equal(ctx.integrationReport.exitCriteria.zip_verified, false);
    assert.equal(ctx.rtmReport?.rows?.length, 1);
    assert.equal(ctx.rtmReport?.rows?.[0]?.status, 'verified');
    assert.ok(ctx.integrationReport?.markdown?.includes('集成测试报告'));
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
