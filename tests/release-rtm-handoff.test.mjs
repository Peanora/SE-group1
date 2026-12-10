import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'acorn';
import { releaseNode } from '../lib/agentic/nodes/release.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';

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

test('releaseNode.run builds rtmReport and integrationReport cleanly during release', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'release-rtm-handoff-'));
  try {
    const tracer = createPipelineTracer({ workflowTemplate: 'standard' });
    const files = [
      { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' },
      { path: 'public/index.html', content: '<!doctype html><html><body>ok</body></html>\n' },
    ];
    const sourceHash = computeSourceHash(files);
    const candidateCommit = '0123456789abcdef0123456789abcdef01234567';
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
      attemptNumber: 1,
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
      bugTracker: [],
      tracer,
      verifyArchive: false,
      onProgress() {},
    };

    await releaseNode.run(ctx);
    assert.equal(ctx.terminalResult?.status, 'completed');
    assert.equal(ctx.rtmReport?.rows?.length, 1);
    assert.equal(ctx.rtmReport?.rows?.[0]?.status, 'verified');
    assert.ok(ctx.integrationReport?.markdown?.includes('集成测试报告'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
