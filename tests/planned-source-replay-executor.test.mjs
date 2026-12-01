import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { preflightPlannedTasks } from '../scripts/check-planned-tasks.mjs';
import { browserScenarioChecks, browserScenarioPolicyHash } from '../lib/browser-scenario-contract.mjs';
import { createPlannedTaskSeed, assertPlannedTaskSeed } from '../lib/planned-task-base.mjs';
import { validateProjectFiles } from '../lib/project-files.mjs';
import { canonicalJSON } from '../lib/verification-contract.mjs';

if (!process.env.TASKFLOW_REPLAY_EXECUTOR_CHILD) {
  test('replay executor checks real Git candidates with synthetic model, verification and worker-authority transport', () => {
    const env = { ...process.env, TASKFLOW_REPLAY_EXECUTOR_CHILD: '1' }; delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--test', import.meta.filename], {
      env, encoding: 'utf8', timeout: 120000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
} else {
  const digest = value => createHash('sha256').update(value).digest('hex');
  const sourceHash = files => digest(JSON.stringify(validateProjectFiles(files)));
  const authority = Object.freeze({}), stopped = { status: 'stopped', terminationConfirmed: true, sourceUnchanged: true, exitCode: 0, stopAcknowledged: true };
  let fixture, seen, failSelf, failBrowser, failReview;
  mock.module(new URL('../lib/planned-worker-seals.mjs', import.meta.url).href, { namedExports: {
    assertVerifiedWorkerReplay(grant, args) {
      assert.equal(grant, authority);
      assert.equal(args.retrySource.replay.sourceTaskManifestHash, args.manifestHash);
      return { sourceReportPath: path.join(fixture, args.retrySource.replay.sourceReportPath) };
    },
  } });
  mock.module(new URL('../lib/windows-sandbox.mjs', import.meta.url).href, { namedExports: {
    createWindowsSandbox: () => ({ preflight: async () => ({ kind: 'synthetic-infrastructure' }) }),
  } });
  mock.module(new URL('../lib/http-scenarios.mjs', import.meta.url).href, { namedExports: { runHttpScenarios: async ({ manifest, binding }) => {
    ++seen.http; const fail = failSelf && seen.http === 1;
    return { status: fail ? 'failed' : 'passed', binding, sourceHash: binding.sourceHash, manifestHash: manifest.manifestHash, policyHash: manifest.policyHash,
      checks: manifest.checks.map((rule, index) => ({ ...rule, passed: !(fail && index === 1), actual: 'HTTP 403' })), processes: [stopped], terminationConfirmed: true };
  } } });
  mock.module(new URL('../lib/browser-scenarios.mjs', import.meta.url).href, { namedExports: { runBrowserScenarios: async ({ manifest, binding }) => {
    ++seen.edge; const fail = failBrowser && seen.edge === 1;
    return { status: fail ? 'failed' : 'passed', binding, manifestHash: manifest.manifestHash, sourceHash: binding.sourceHash, browserPolicyHash: browserScenarioPolicyHash,
      browser: { closed: true, version: 'test-browser' }, terminationConfirmed: true, processes: [stopped, stopped, { ...stopped, kind: 'browser' }],
      checks: browserScenarioChecks(manifest.browser).map((rule, index) => ({ ...rule, passed: !(fail && index === 2), actual: 'visible count 0' })) };
  } } });
  const { startPlannedWebExecution, isPlannedWebTaskAccepted } = await import('../lib/planned-web-executor.mjs');
  async function exercise(t, mode) {
    const { task, binding, manifest: parentManifest, children } = await preflightPlannedTasks();
    const { taskId, manifest } = children[0];
    fixture = await mkdtemp(path.join(os.tmpdir(), 'planned-replay-'));
    const outputDir = fixture;
    t.after(() => rm(outputDir, { recursive: true, force: true }));
    const base = await createPlannedTaskSeed({ rootDir: outputDir, binding }), { provenance } = assertPlannedTaskSeed(base, binding);
    const content = 'export function createApp() { return { handle() { return { status: 200, body: "first" }; } }; }\n';
    const files = [{ path: 'src/app.mjs', content, baseHash: null, contentHash: digest(content) }];
    const retrySource = { taskId, sourceExecutionId: 'old-execution', candidateCommit: 'a'.repeat(40), files,
      replay: { baseSourceHash: sourceHash([]), sourceHash: sourceHash(files), shellHash: provenance.shellHash, sourceReportHash: 'c'.repeat(64),
        sourceTaskManifestHash: manifest.manifestHash, sourceReportPath: 'workers/jobs/old-execution/task-run-one/planned-web-old/execution.json' } };
    if (mode === 'base_changed') retrySource.replay.baseSourceHash = 'e'.repeat(64);
    if (mode === 'shell_changed') retrySource.replay.shellHash = 'e'.repeat(64);
    if (mode === 'target_changed') retrySource.replay.sourceHash = 'e'.repeat(64);
    if (mode === 'scope_changed') {
      files.push({ path: 'src/outside.mjs', content: 'export const value = 1;\n', baseHash: null, contentHash: digest('export const value = 1;\n') });
      retrySource.replay.sourceHash = sourceHash(files);
    }
    if (mode === 'manifest_changed') retrySource.replay.sourceTaskManifestHash = 'e'.repeat(64);
    seen = { code: [], http: 0, edge: 0, review: 0 }; failSelf = mode === 'self'; failBrowser = mode === 'browser'; failReview = mode === 'review';
    const record = await startPlannedWebExecution({ outputDir, binding: { ...binding, taskId }, task, manifest, parentManifest,
      initialTaskBase: base, taskExecution: { attemptId: 'new-attempt' }, retrySource, verifiedRetryGrant: mode === 'no_authority' ? undefined : authority,
      priorDiagnosis: mode === 'diagnosis' ? 'Review the current failure.' : undefined, maxCalls: 1, maxReviewCalls: 2, timeoutMs: 25000, assertCurrent: () => true,
      async provider(input) {
        seen.code.push(input.feedback);
        const updates = input.referenceFiles ?? [{ path: files[0].path, content: content.replace('first', 'repaired') }];
        const response = input.referenceFiles ? 'TASKFLOW-FILES/1\nUSE-REFERENCE\nEND-TASKFLOW-FILES' : JSON.stringify({ files: updates });
        await input.onReceipt({ model: 'coding-fixture', finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 4 }, content: response }); return { files: updates };
      },
      async reviewer(input) {
        seen.review++;
        const result = { summary: 'Examined current candidate.', issues: failReview && seen.review === 1
          ? [{ severity: 'blocking', file: files[0].path, line: 1, message: 'Incorrect first response.', evidence: content.trim() }] : [],
          resolutions: input.previousIssues.map(issue => ({ id: issue.id, status: 'resolved', reason: 'Checked the current response.' })) };
        await input.onReceipt({ model: 'review-fixture', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 6 }, content: JSON.stringify(result) }); return result;
      },
    }).done;
    assert.equal(record.status, 'accepted', JSON.stringify({ code: record.errorCode, events: record.events }));
    assert.ok(isPlannedWebTaskAccepted(record, manifest));
    return { record, retrySource };
  }
  test('source replay creates a fresh candidate and new verification with only a genuine Review call', async t => {
    const { record, retrySource } = await exercise(t, 'pass');
    assert.deepEqual(record.versions.map(version => version.attempt), [0]);
    assert.notEqual(record.candidateCommit, retrySource.candidateCommit);
    assert.equal(record.sourceReplay.filesHash, digest(canonicalJSON(retrySource.files)));
    assert.deepEqual(record.modelCalls.map(call => [call.role, call.attempt]), [['review', 1]]);
    assert.equal(record.totalModelCalls, 1); assert.deepEqual(record.usage, { inputTokens: 5, outputTokens: 6 });
    assert.deepEqual(seen, { code: [], http: 2, edge: 1, review: 1 });
    assert.deepEqual((await readdir(path.dirname(record.reportPath))).filter(file => file.startsWith('model-')), ['model-review-1.json']);
  });
  for (const mode of ['self', 'browser', 'review']) test('a failed replay ' + mode + ' gate feeds the first funded repair and retests changed code', async t => {
    const { record } = await exercise(t, mode);
    assert.deepEqual(record.versions.map(version => version.attempt), [0, 1]);
    assert.notEqual(record.versions[0].sourceHash, record.versions[1].sourceHash);
    assert.equal(seen.code.length, 1);
    assert.equal(JSON.parse(seen.code[0]).failedCandidate.candidateCommit, record.versions[0].commit);
    assert.equal(record.modelCalls.filter(call => call.role === 'coding')[0].attempt, 1);
    assert.equal(record.versions[1].acceptance.binding.candidateCommit, record.candidateCommit);
  });
  for (const mode of ['no_authority', 'diagnosis', 'base_changed', 'shell_changed', 'target_changed', 'scope_changed', 'manifest_changed']) test(mode + ' uses regular coding and new gates', async t => {
    const { record } = await exercise(t, mode);
    assert.equal(record.sourceReplay, undefined); assert.deepEqual(record.versions.map(version => version.attempt), [1]);
    assert.equal(seen.code.length, 1); assert.equal(seen.http, 2); assert.equal(seen.edge, 1); assert.equal(seen.review, 1);
  });
}
