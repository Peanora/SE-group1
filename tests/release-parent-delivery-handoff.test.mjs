import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAgenticDeliveryService, sealAgenticDeliveryArchive } from '../lib/agentic/delivery.mjs';
import { createDeliveryContext } from '../lib/agentic/nodes/context.mjs';
import { buildPspReportParams } from '../lib/agentic/nodes/release.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';
import { computeSourceHash } from '../lib/agentic/coder/workspace.mjs';

function createMemoryStore(project) {
  const projects = new Map([[project.id, project]]);
  return {
    projects,
    get(id) {
      const found = projects.get(id);
      if (!found) throw Object.assign(new Error('not found'), { status: 404 });
      return found;
    },
    getRun(projectId, runId) {
      const found = this.get(projectId);
      const run = found.runs.find(item => item.id === runId);
      if (!run) throw Object.assign(new Error('run not found'), { status: 404 });
      return { project: found, run };
    },
    async save(updated) {
      projects.set(updated.id, updated);
    },
  };
}

async function createVerifiedParentDeliveryFixture(tmpDir, { projectId, runId, deliveredCommit }) {
  const files = [
    { path: 'src/app.mjs', content: 'export function createApp() { return { handle: () => ({ status: 200, body: "ok" }) }; }\n' },
    { path: 'public/index.html', content: '<!doctype html><html><body>ok</body></html>\n' },
  ];
  const sourceHash = computeSourceHash(files);
  const acceptance = {
    status: 'passed',
    routing: 'accepted',
    candidateCommit: deliveredCommit,
    sourceHash,
    evidenceIndex: '# Evidence Index\n',
    scripts: {
      httpHash: 'a'.repeat(64),
      browserHash: 'b'.repeat(64),
      httpTestCode: 'import test from "node:test"; test("ok", () => {});\n',
      browserTestCode: 'import test from "node:test"; test("ok", () => {});\n',
    },
    review: { verdict: 'pass', openBlockingIssues: 0, blockingCodeDefects: [], advisories: [], summary: 'ok' },
    execution: {
      http: { passed: 1, failed: 0, cases: [] },
      browserSuite: { passed: 1, failed: 0, cases: [] },
      terminationConfirmed: true,
      sourceUnchanged: true,
    },
  };
  const sealed = await sealAgenticDeliveryArchive({
    projectId,
    runId,
    requirements: 'Build a minimal task tracker',
    spec: { title: 'Task Tracker', requirements: [{ id: 'REQ-001', title: 'Core', priority: 'P0' }] },
    files,
    candidateCommit: deliveredCommit,
    acceptance,
  });

  const zipDir = path.join(tmpDir, 'agentic-deliveries', runId);
  await mkdir(zipDir, { recursive: true });
  await writeFile(path.join(zipDir, 'delivery.zip'), sealed.zipBytes);

  return {
    id: runId,
    projectId,
    workflowTemplate: 'standard',
    sourceRevision: 'rev-1',
    sourceGeneration: 1,
    status: 'completed',
    stages: [],
    events: [],
    integrationReport: { overallPassed: true },
    automaticDelivery: {
      engine: 'agentic',
      status: 'completed',
      phase: 'completed',
      workflowTemplate: 'standard',
      attempts: [
        { candidateCommit: '2'.repeat(40), routing: 'rework_code' },
        { candidateCommit: deliveredCommit, routing: 'accepted' },
      ],
      delivery: {
        sha256: sealed.sha256,
        bytes: sealed.bytes,
        candidateCommit: deliveredCommit,
        sourceHash,
        manifest: sealed.manifest,
      },
      releaseVerification: {
        status: 'checks_passed',
        candidateCommit: deliveredCommit,
        archiveHash: sealed.sha256,
        sourceUnchanged: true,
        terminationConfirmed: true,
        coldStart: { passed: true, terminationConfirmed: true, httpStatus: 200 },
        http: { ok: true, passed: 1, failed: 0 },
        browserSuite: { ok: true, passed: 1, failed: 0 },
      },
    },
  };
}

test('iterate extracts verified parentRunId and previousDeliveryCommit from sealed parent delivery and preserves across resume', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'iter-parent-commit-'));
  try {
    const projectId = 'proj-iter';
    const parentRunId = 'run-parent-verified-001';
    const deliveredCommit = '1'.repeat(40);
    const parentRun = await createVerifiedParentDeliveryFixture(tmpDir, {
      projectId,
      runId: parentRunId,
      deliveredCommit,
    });
    const project = {
      id: projectId,
      source: { content: 'Build a minimal task tracker' },
      currentSourceRevision: 'rev-1',
      sourceGeneration: 1,
      runs: [parentRun],
      updatedAt: new Date().toISOString(),
    };
    const store = createMemoryStore(project);

    const capturedCalls = [];
    const service = createAgenticDeliveryService({
      store,
      dataDir: tmpDir,
      executable: null,
      useSandbox: false,
      runBrowser: false,
      verifyArchive: false,
      coldStartCheck: false,
      runDelivery: async opts => {
        capturedCalls.push({
          parentRunId: opts.parentRunId,
          previousDeliveryCommit: opts.previousDeliveryCommit,
          resumeMode: opts.resumeFrom?.mode ?? null,
        });
        if (capturedCalls.length === 1) {
          return {
            status: 'paused',
            phase: 'spec',
            currentNodeId: 'spec',
            greenfieldSnapshot: {},
            receipts: [],
            durationMs: 10,
            nodeTraces: null,
            artifacts: [],
            usage: { calls: 0 },
          };
        }
        return {
          status: 'completed',
          phase: 'completed',
          attempts: [],
          usage: { calls: 0 },
          delivery: null,
          releaseVerification: null,
          durationMs: 20,
          error: null,
        };
      },
    });

    const childRun = await service.iterate(projectId, parentRunId, {
      modelUsageConfirmed: true,
      feedback: '增加状态筛选功能',
    });
    await service.shutdown();

    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].parentRunId, parentRunId);
    assert.equal(capturedCalls[0].previousDeliveryCommit, deliveredCommit);

    const statusBeforeResume = await service.status(project, store.getRun(projectId, childRun.id).run);
    assert.equal(statusBeforeResume.parentRunId, parentRunId);
    assert.equal(statusBeforeResume.previousDeliveryCommit, deliveredCommit);

    await service.resumeFromCheckpoint(projectId, childRun.id);
    await service.shutdown();

    assert.equal(capturedCalls.length, 2);
    assert.equal(capturedCalls[1].resumeMode, 'resume_greenfield_gate');
    assert.equal(capturedCalls[1].parentRunId, parentRunId);
    assert.equal(capturedCalls[1].previousDeliveryCommit, deliveredCommit);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('createDeliveryContext keeps previousDeliveryCommit separate from rework previousCommit', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ctx-parent-commit-'));
  try {
    const ctx = await createDeliveryContext({
      projectId: 'proj-ctx',
      runId: 'run-child',
      requirements: 'Build an app',
      rootDir: tmpDir,
      llmForRole: () => ({ chat: async () => ({ content: '', receipt: null }) }),
      parentRunId: 'run-parent-1',
      previousDeliveryCommit: 'a'.repeat(40),
      executable: null,
      useSandbox: false,
    });
    assert.equal(ctx.parentRunId, 'run-parent-1');
    assert.equal(ctx.previousDeliveryCommit, 'a'.repeat(40));
    assert.equal(ctx.previousCommit, null);
    clearTimeout(ctx.timer);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildPspReportParams does not treat first-delivery rework previousCommit as previousDeliveryCommit or iteration', () => {
  const tracer = createPipelineTracer({ workflowTemplate: 'standard' });
  const meetingResult = { prd: { openIssues: ['Clarify timeout'] } };
  const designReview = { blockingFindings: [{ id: 'DR-1', title: 'Missing index' }] };
  const firstDeliveryCtx = {
    specResult: { spec: { title: 'Demo', requirements: [] } },
    taskPlan: { tasks: [] },
    tracer,
    planSchedule: null,
    lastStaticAudit: null,
    bugTracker: [],
    attempts: [{ candidateCommit: '3'.repeat(40), routing: 'rework_code' }],
    allReceipts: [],
    priorDurationMs: 0,
    startedAt: Date.now(),
    taskActuals: {},
    meetingResult,
    designReview,
    parentRunId: null,
    previousDeliveryCommit: null,
    previousCommit: '3'.repeat(40),
  };

  const params = buildPspReportParams(firstDeliveryCtx, []);
  assert.equal(params.isIteration, false);
  assert.equal(params.parentRunId, null);
  assert.equal(params.previousDeliveryCommit, null);
  assert.equal(params.meetingResult, meetingResult);
  assert.equal(params.designReview, designReview);
});

test('buildPspReportParams preserves verified parent previousDeliveryCommit even after within-run rework', () => {
  const tracer = createPipelineTracer({ workflowTemplate: 'standard' });
  const iterationCtx = {
    specResult: { spec: { title: 'Demo', requirements: [] } },
    taskPlan: { tasks: [] },
    tracer,
    planSchedule: null,
    lastStaticAudit: null,
    bugTracker: [],
    attempts: [
      { candidateCommit: '4'.repeat(40), routing: 'rework_code' },
      { candidateCommit: '5'.repeat(40), routing: 'accepted' },
    ],
    allReceipts: [],
    priorDurationMs: 0,
    startedAt: Date.now(),
    taskActuals: {},
    meetingResult: null,
    designReview: null,
    parentRunId: 'run-parent-verified-001',
    previousDeliveryCommit: '1'.repeat(40),
    previousCommit: '4'.repeat(40),
  };

  const params = buildPspReportParams(iterationCtx, []);
  assert.equal(params.isIteration, true);
  assert.equal(params.parentRunId, 'run-parent-verified-001');
  assert.equal(params.previousDeliveryCommit, '1'.repeat(40));
});
