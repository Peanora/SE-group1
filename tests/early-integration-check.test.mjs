import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { runEarlyIntegrationGate, runGreenfieldParallelBatch } from '../lib/agentic/coder/parallel-layer.mjs';
import {
  detectCrossTaskEditImpact,
  evaluateMidFlightSupervision,
} from '../lib/agentic/coder/stage-loop.mjs';
import { evaluateConcurrencyInvariant } from '../lib/agentic/acceptance/request-diagnostics.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { installWebShell } from '../lib/runtime/web-delivery.mjs';
import { buildR5ConcurrencyLastSeatFixture } from './fixtures/complex-delivery-fixtures.mjs';

test('Card 08 / R5: early integration gate blocks overbooking, wrong deduction, lost restart, and baseline drift while freeing independent tasks', async () => {
  const fixture = buildR5ConcurrencyLastSeatFixture();
  const baseCommit = 'a'.repeat(40);
  const files = [{ path: 'src/reservations.mjs', content: 'export const reserve = () => {};\n' }];

  for (const badKey of ['bothSucceeded', 'failedMemberCharged', 'lostAfterRestart', 'serialOnly']) {
    const res = await runEarlyIntegrationGate({
      mergedFiles: files,
      baselineCommit: baseCommit,
      affectedTaskIds: ['TASK-002', 'TASK-003'],
      dependentTaskIds: ['TASK-005', 'TASK-006'],
      independentTaskIds: ['TASK-008'],
      checkFn: async () => {
        const inv = evaluateConcurrencyInvariant(fixture.cases[badKey]);
        return { ok: inv.ok, reasonCode: inv.status, reason: inv.violations.join('；') };
      },
    });
    assert.equal(res.ok, false, `Expected ${badKey} to be rejected by early integration gate`);
    assert.equal(res.committed, false);
    assert.equal(res.preservedBaselineCommit, baseCommit);
    assert.deepEqual(res.blockedTaskIds, ['TASK-005', 'TASK-006']);
    assert.deepEqual(res.runnableIndependentTaskIds, ['TASK-008']);
    assert.ok(res.failedDraft?.files?.length === 1);
  }

  // Baseline drift during verification rejects commit
  const drifted = await runEarlyIntegrationGate({
    mergedFiles: files,
    baselineCommit: baseCommit,
    currentBaselineCommit: 'c'.repeat(40),
    dependentTaskIds: ['TASK-005'],
    independentTaskIds: ['TASK-008'],
    checkFn: async () => ({ ok: true }),
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.reasonCode, 'baseline_drifted');
  assert.equal(drifted.committed, false);

  // Valid implementation passes and authorizes commit + all downstream tasks
  const passed = await runEarlyIntegrationGate({
    mergedFiles: files,
    baselineCommit: baseCommit,
    dependentTaskIds: ['TASK-005'],
    independentTaskIds: ['TASK-008'],
    checkFn: async () => {
      const inv = evaluateConcurrencyInvariant(fixture.cases.validImplementation);
      return { ok: inv.ok, reasonCode: inv.status, summary: '抢最后一席联检通过' };
    },
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.committed, true);
  assert.deepEqual(passed.blockedTaskIds, []);
  assert.deepEqual(passed.runnableIndependentTaskIds, ['TASK-005', 'TASK-008']);
});

test('Verify-before-commit prevents committing a failed merged parallel batch and records conflict backoff', async () => {
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), 'taskflow-vbc-'));
  const rootDir = await realpath(rawRoot);
  const workspace = path.join(rootDir, 'ws');
  try {
    await mkdir(workspace, { recursive: true });
    await installWebShell({ workspace });
    await applyProjectFiles({
      workspace,
      files: [
        { path: 'src/app.mjs', content: 'export function createApp() { return { handle() {}, close() {} }; }\n' },
      ],
    });
    const makeWorkerLlm = () => {
      const callsByFile = new Map();
      return {
        async chat({ messages }) {
          const userText = messages.map(m => String(m.content || '')).join('\n');
          const target = userText.includes('src/a.mjs') ? 'src/a.mjs' : 'src/b.mjs';
          const step = callsByFile.get(target) ?? 0;
          callsByFile.set(target, step + 1);
          if (step === 0) {
            return {
              content: '',
              toolCalls: [{ id: `c1-${target}`, name: 'write_file', arguments: { path: target, content: `export const val = '${target}';\n` } }],
              receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
            };
          }
          if (step === 1) {
            return {
              content: '',
              toolCalls: [{ id: `c2-${target}`, name: 'run_self_check', arguments: {} }],
              receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
            };
          }
          return {
            content: '',
            toolCalls: [{ id: `c3-${target}`, name: 'finish', arguments: { summary: `done ${target}` } }],
            receipt: { model: 'stub', inputTokens: 10, outputTokens: 10 },
          };
        },
      };
    };

    const initialSha = '1'.repeat(40);
    const ctx = {
      workspace,
      filePolicy: null,
      rawLlm: makeWorkerLlm(),
      stackProfile: null,
      requirements: '并发模块测试',
      spec: null,
      taskPlan: null,
      testPlan: null,
      executable: null,
      useSandbox: false,
      startRuntime: async () => ({
        url: 'http://127.0.0.1:1',
        request: async () => ({ status: 200, body: 'ok' }),
        stop: async () => {},
      }),
      runTests: async () => ({ ok: true, passed: 1, failed: 0, failures: [] }),
      maxTurns: 20,
      maxTurnsPerTask: 6,
      turns: 0,
      attempt: 1,
      tracer: { log() {}, recordPrompt() {}, registerArtifact() {} },
      signal: new AbortController().signal,
      combinedSignal: new AbortController().signal,
      onProgress() {},
      receipts: [],
      toolLog: [],
      selfCheckHistory: [],
      tasksById: new Map(),
      taskStatuses: { T1: {}, T2: {} },
      layerCommits: [],
      gitInitialized: false,
      lastCommittedSha: initialSha,
      lastShellHash: null,
      emitTaskStatuses() {},
    };

    const tasks = [
      { id: 'T1', title: 'Module A', writePaths: ['src/a.mjs'] },
      { id: 'T2', title: 'Module B', writePaths: ['src/b.mjs'] },
    ];
    const out = await runGreenfieldParallelBatch(ctx, {
      layer: 1,
      tasks,
      totalTasks: 4,
      verifyBeforeCommit: true,
      onBeforeCommitVerify: async () => ({ ok: false, reasonCode: 'early_business_invariant_failed', reason: '并发扣次超卖' }),
    });

    assert.equal(out.preCommitRejected, true);
    assert.deepEqual(out.appliedTaskIds, []);
    assert.equal(out.failedTasks.length, 2);
    assert.equal(ctx.lastCommittedSha, initialSha, 'Failed pre-commit check must NOT advance lastCommittedSha');
    assert.equal(ctx.layerCommits.length, 0);
    assert.ok(ctx.conflictHistory?.has('T1') && ctx.conflictHistory?.has('T2'));
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('Mid-flight supervision escalates early and cross-task edit guard pulls owner module regression tests', () => {
  assert.equal(evaluateMidFlightSupervision({ ineffectiveEditCount: 0 }, { noProgressTurns: 1 }).action, 'continue');
  assert.equal(evaluateMidFlightSupervision({ ineffectiveEditCount: 0 }, { noProgressTurns: 5 }).action, 'nudge');
  assert.equal(evaluateMidFlightSupervision({ ineffectiveEditCount: 2 }, { noProgressTurns: 0 }).action, 'escalate_critic');
  assert.equal(evaluateMidFlightSupervision({ outOfScopeAttempts: 3 }, { noProgressTurns: 0 }).action, 'abort_stall');

  const impact = detectCrossTaskEditImpact({
    editedPaths: ['src/auth.mjs'],
    currentTaskId: 'TASK-005',
    tasksById: new Map([
      ['TASK-002', { id: 'TASK-002', title: '认证模块', writePaths: ['src/auth.mjs', 'tests/db_auth.test.mjs'] }],
      ['TASK-005', { id: 'TASK-005', title: '后端接口集成', writePaths: ['src/app.mjs', 'tests/app.test.mjs'] }],
    ]),
    existingTestFiles: ['tests/db_auth.test.mjs', 'tests/app.test.mjs'],
  });
  assert.equal(impact.crossTaskModified, true);
  assert.equal(impact.impactedOwners[0].ownerTaskId, 'TASK-002');
  assert.deepEqual(impact.requiredRegressionTests, ['tests/db_auth.test.mjs']);
});
