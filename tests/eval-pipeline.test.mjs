import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve('scripts/eval-pipeline.mjs');

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SCRIPT_PATH, ...args], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? ''),
    };
  }
}

test('S1-1: --list reports 3 gradient benchmarks with REQ counts, scale tiers, and phase-2 change input', async () => {
  const res = await runCli(['--list']);
  assert.equal(res.code, 0, `Expected exit 0, got ${res.code}: ${res.stderr}`);
  assert.match(res.stdout, /01-light-crud/u);
  assert.match(res.stdout, /02-stateful-workflow/u);
  assert.match(res.stdout, /03-medium-multi-entity/u);
  assert.match(res.stdout, /REQ-/u);
  assert.match(res.stdout, /change|二期|变更/iu);

  const mod = await import('../scripts/eval-pipeline.mjs');
  const benchmarks = await mod.loadBenchmarks();
  assert.equal(benchmarks.length, 3);
  const [light, stateful, medium] = benchmarks;
  assert.ok(light.requirementIds.length >= 5 && light.requirementIds.length < stateful.requirementIds.length);
  assert.ok(stateful.requirementIds.length < medium.requirementIds.length);
  assert.ok(medium.requirementIds.length >= 12);
  assert.ok(typeof stateful.changeRequirements === 'string' && stateful.changeRequirements.trim().length > 40);
  assert.equal(light.changeRequirements, null);
});

function buildMockAttempts(isNoReview, isNoE2e) {
  const browser = isNoE2e
    ? { passed: 0, failed: 0, skipped: 3, status: 'skipped' }
    : { passed: 3, failed: 0, skipped: 0, status: 'passed' };
  const firstReview = isNoReview
    ? { verdict: 'skipped', openBlockingIssues: 0, metrics: null, issues: [] }
    : {
      verdict: 'fail',
      openBlockingIssues: 2,
      metrics: { verifiedBlockingDefects: 2, unverifiedDegradedCount: 1 },
      issues: [
        { key: 'B-1', severity: 'blocking', verificationStatus: 'verified' },
        { key: 'B-2', severity: 'blocking', verificationStatus: 'verified' },
        { key: 'U-1', severity: 'advisory', verificationStatus: 'unverified_degraded' },
      ],
    };
  const attempts = [{
    attemptId: 'attempt-1',
    status: isNoReview ? 'passed' : 'rework',
    routing: isNoReview ? 'accepted' : 'rework',
    turns: 3,
    selfCheck: { ok: true, testsPassed: 4, testsFailed: 0, testsSkipped: 1, smokeOk: true },
    http: { passed: 5, failed: 0, skipped: 1 },
    browser,
    review: firstReview,
  }];
  if (!isNoReview) {
    attempts.push({
      attemptId: 'attempt-2',
      status: 'passed',
      routing: 'accepted',
      turns: 2,
      selfCheck: { ok: true, testsPassed: 5, testsFailed: 0, testsSkipped: 0, smokeOk: true },
      http: { passed: 6, failed: 0, skipped: 0 },
      browser,
      review: {
        verdict: 'pass',
        openBlockingIssues: 0,
        metrics: { verifiedBlockingDefects: 0, unverifiedDegradedCount: 0 },
        issues: [],
      },
    });
  }
  return attempts;
}

function createObservedMockDelivery(observedCalls) {
  return async (options) => {
    const nodesById = new Map((options.workflowGraph?.nodes || []).map(n => [n.id, n]));
    const isNoE2e = nodesById.get('e2e_test')?.enabled === false || options.runBrowser === false;
    const isNoReview = nodesById.get('review')?.enabled === false;
    const isNoDesignReview = nodesById.get('design_review')?.enabled === false;
    observedCalls.push({
      designReviewEnabled: nodesById.get('design_review')?.enabled,
      reviewEnabled: nodesById.get('review')?.enabled,
      e2eEnabled: nodesById.get('e2e_test')?.enabled,
      runBrowser: options.runBrowser,
      ablationName: options.ablationName,
    });
    const receipts = [
      { role: 'spec', purpose: 'design_spec', inputTokens: 120, outputTokens: 80, usageKnown: true, durationMs: 12 },
      { role: 'coding', purpose: 'coding_turn_1', inputTokens: null, outputTokens: null, usageKnown: false, durationMs: 35 },
      ...(isNoDesignReview ? [] : [{ role: 'review', purpose: 'design_review_gate', inputTokens: 90, outputTokens: 60, usageKnown: true, durationMs: 18 }]),
    ];
    return {
      runId: `mock-${options.ablationName}`,
      status: 'completed',
      phase: 'completed',
      durationMs: 250,
      attempts: buildMockAttempts(isNoReview, isNoE2e),
      receipts,
      usage: {
        calls: receipts.length,
        inputTokens: null,
        outputTokens: null,
        unknownUsageCalls: 1,
        totalDurationMs: 65,
        byRole: {
          spec: { calls: 1, inputTokens: 120, outputTokens: 80, unknownUsageCalls: 0, durationMs: 12 },
          coding: { calls: 1, inputTokens: 0, outputTokens: 0, unknownUsageCalls: 1, durationMs: 35 },
        },
      },
      nodeTraces: {
        design_review: { status: isNoDesignReview ? 'skipped' : 'passed', durationMs: isNoDesignReview ? 0 : 18 },
        coding: { status: 'passed', durationMs: 80 },
        review: { status: isNoReview ? 'skipped' : 'passed', durationMs: isNoReview ? 0 : 40 },
      },
      error: null,
    };
  };
}

test('S1-2: offline mock ablation engine runs all 4 configs, preserves skipped and unknown usage truthfully', async () => {
  const mod = await import('../scripts/eval-pipeline.mjs');
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'eval-pipeline-test-'));
  const observedCalls = [];
  const mockRunDelivery = createObservedMockDelivery(observedCalls);

  try {
    const report = await mod.runEvaluationSuite({
      mode: 'mock',
      caseIds: ['01-light-crud'],
      ablations: ['full', 'no_design_review', 'no_review', 'no_e2e_test'],
      outDir,
      runDelivery: mockRunDelivery,
    });

    assert.equal(observedCalls.length, 4);
    assert.deepEqual(
      observedCalls.map(c => ({
        ablation: c.ablationName,
        dr: c.designReviewEnabled,
        rev: c.reviewEnabled,
        e2e: c.e2eEnabled,
        browser: c.runBrowser,
      })),
      [
        { ablation: 'full', dr: true, rev: true, e2e: true, browser: true },
        { ablation: 'no_design_review', dr: false, rev: true, e2e: true, browser: true },
        { ablation: 'no_review', dr: true, rev: false, e2e: true, browser: true },
        { ablation: 'no_e2e_test', dr: true, rev: true, e2e: false, browser: false },
      ],
    );

    assert.equal(report.results.length, 4);
    const fullRow = report.results.find(r => r.ablation === 'full');
    const noE2eRow = report.results.find(r => r.ablation === 'no_e2e_test');
    const noReviewRow = report.results.find(r => r.ablation === 'no_review');

    assert.equal(fullRow.status, 'succeeded');
    assert.equal(fullRow.unknownUsageCalls, 1);
    assert.equal(fullRow.inputTokens, 'unknown');
    assert.equal(fullRow.outputTokens, 'unknown');
    assert.equal(fullRow.verifiedBlockingDefects, 2);
    assert.equal(fullRow.unverifiedDegradedCount, 1);
    assert.equal(fullRow.reworkConverged, true);
    assert.equal(fullRow.stalled, false);

    assert.equal(noE2eRow.e2eTests.passed, 0, 'Skipped E2E must not be counted as passed');
    assert.equal(noE2eRow.e2eTests.skipped, 3);
    assert.equal(noReviewRow.attemptsCount, 1);
    assert.equal(noReviewRow.reworkConverged, 'not_applicable');

    const jsonText = await readFile(report.jsonPath, 'utf8');
    const mdText = await readFile(report.markdownPath, 'utf8');
    assert.ok(JSON.parse(jsonText).results.length === 4);
    assert.match(mdText, /01-light-crud/u);
    assert.match(mdText, /unknown/u);
    assert.doesNotMatch(mdText, /开启评审显著提升质量|证明显著提升/u);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('S1-3: --live without --confirm-model-usage refuses execution with non-zero exit and 0 external calls', async () => {
  const res = await runCli(['--live', '--case', '01-light-crud']);
  assert.notEqual(res.code, 0, 'Expected non-zero exit code when --confirm-model-usage is missing');
  assert.match(`${res.stdout}\n${res.stderr}`, /--confirm-model-usage/u);
});

test('S1-4: createLocalProtocolRuntime isolates cwd to candidate workspace instead of host repo root', async () => {
  const { createLocalProtocolRuntime } = await import('./helpers/eval-local-runtime.mjs');
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'eval-local-rt-'));
  try {
    await mkdir(path.join(workspace, 'src'), { recursive: true });
    await mkdir(path.join(workspace, 'public'), { recursive: true });
    await writeFile(path.join(workspace, 'public', 'index.html'), '<h1>CANDIDATE_WORKSPACE_HTML</h1>\n', 'utf8');
    await writeFile(path.join(workspace, 'src', 'app.mjs'), [
      'import { readFile } from "node:fs/promises";',
      'import path from "node:path";',
      'export async function createApp() {',
      '  return {',
      '    async handle() {',
      '      const html = await readFile(path.resolve("public", "index.html"), "utf8");',
      '      return { status: 200, headers: { "content-type": "text/html" }, body: html };',
      '    },',
      '    close() {},',
      '  };',
      '}',
    ].join('\n'), 'utf8');
    const runtime = await createLocalProtocolRuntime()({ workspace });
    try {
      const response = await fetch(runtime.url);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /CANDIDATE_WORKSPACE_HTML/u);
    } finally {
      const stopped = await runtime.stop();
      assert.equal(stopped.terminationConfirmed, true);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
