import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from '../lib/runtime/managed-process.mjs';
import { applyProjectFiles } from '../lib/runtime/project-files.mjs';
import { buildCoderSystemPrompt } from '../lib/agentic/prompts/coder.mjs';
import { runCandidateNodeTests } from '../lib/agentic/coder/self-check.mjs';
import { dispatchCoderToolCall } from '../lib/agentic/coder/tool-handlers.mjs';
import { createPipelineTracer } from '../lib/agentic/context.mjs';

const cases = [
  'import test from "node:test";',
  'import assert from "node:assert/strict";',
  'test("one", () => assert.ok(true));',
  'test("two", () => assert.equal(2, 2));',
];
const name = 'tests/app.test.mjs';
const initial = { path: name, content: cases.join('\n') };
async function workspaceFor(t, files = [initial]) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'quality-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 3 }));
  await applyProjectFiles({ workspace, files });
  return workspace;
}

test('candidate node tests report actual case names and never pass skipped checks', async t => {
  const files = [{ ...initial, content: initial.content + '\ntest.skip("later", () => {});' }];
  const workspace = await workspaceFor(t, files);
  const result = await runCandidateNodeTests({ workspace, files });
  assert.equal(result.passed, 2);
  assert.equal(result.ok, false);
  assert.equal(result.skippedCount, 1);
  assert.deepEqual(result.cases.map(c => c.name), ['one', 'two', 'later']);
  assert.ok(result.cases.at(-1).skipped);
  assert.ok(result.cases[0].durationMs >= 0);
});

test('protected regression files cannot silently shrink through rewrite, edit or delete', async t => {
  const workspace = await workspaceFor(t);
  const ctx = { workspace, verifiedTests: new Map([[name, initial.content]]) };
  for (const [operation, args] of [
    ['write_file', { content: cases.slice(0, 3).join('\n') }],
    ['edit_file', { target: cases[3], replacement: '/* ' + cases[3] + ' */' }],
    ['delete_file', {}],
  ]) {
    const { output } = await dispatchCoderToolCall(ctx, { name: operation, arguments: { path: name, ...args } }, {}, {});
    assert.equal(output.ok, false, operation);
    assert.match(output.error, /regression/iu);
    assert.equal(await readFile(path.join(workspace, name), 'utf8'), initial.content);
  }
  const content = initial.content + '\ntest("three", () => assert.equal(3,3));';
  const { output } = await dispatchCoderToolCall(ctx, { name: 'write_file', arguments: { path: name, content } }, {}, {});
  assert.equal(output.ok, true);
});

test('literal newline encoding mistakes do not replace valid JavaScript and failed browser probes block finish', async t => {
  const workspace = await workspaceFor(t, [{ path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
  const ctx = { workspace, browserSmoke: true, pendingProbeError: 'console error on logout' };
  const result = await dispatchCoderToolCall(ctx, { name: 'write_file',
    arguments: { path: 'src/app.mjs', content: 'export async function createApp() {\\n return {};\\n}\\n' } }, {}, {});
  assert.equal(result.output.ok, false);
  assert.match(result.output.error, /newline/iu);
  assert.equal(await readFile(path.join(workspace, 'src/app.mjs'), 'utf8'), 'export async function createApp() {}');
  const finish = await dispatchCoderToolCall(ctx, { name: 'finish', arguments: {} }, {}, { requireFullSelfCheck: true });
  assert.equal(finish.output.ok, false);
  assert.match(finish.output.error, /probe_browser.*console error on logout/u);
});

test('stale step-only probe failure clears after a code revision passes run_self_check, while runtime errors stay blocked', async t => {
  const workspace = await workspaceFor(t, [{ path: 'src/app.mjs', content: 'export async function createApp() {}' }]);
  const stepOnlyCtx = {
    workspace, browserSmoke: true,
    pendingProbeError: 'Step #1 (assertText) failed: timeout',
    pendingProbeHash: 'rev-1',
    pendingProbeHasRuntimeError: false,
    executeSelfCheck: async () => ({ ok: true, sourceHash: 'rev-2' }),
  };
  await dispatchCoderToolCall(stepOnlyCtx, { name: 'run_self_check', arguments: {} }, {}, { requireFullSelfCheck: true });
  assert.equal(stepOnlyCtx.pendingProbeError, null);

  const runtimeErrCtx = {
    workspace, browserSmoke: true,
    pendingProbeError: 'pageErrors: ReferenceError',
    pendingProbeHash: 'rev-1',
    pendingProbeHasRuntimeError: true,
    executeSelfCheck: async () => ({ ok: true, sourceHash: 'rev-2' }),
  };
  await dispatchCoderToolCall(runtimeErrCtx, { name: 'run_self_check', arguments: {} }, {}, { requireFullSelfCheck: true });
  assert.match(runtimeErrCtx.pendingProbeError, /ReferenceError/u);
});

test('node logs and handoff diagnostics redact opaque session and credential values', () => {
  const tracer = createPipelineTracer();
  const privateMessage = 'tf_442_app_session=abcdefghijklmnop123456; Cookie: app_session=session-cookie-value; x=1\n' +
    'Authorization: Bearer auth-private-value\nX-API-Key: my-private-token';
  tracer.startNode('coding', { inputContext: { feedback: privateMessage } });
  tracer.log('coding', 'warn', 'runtime', privateMessage, privateMessage);
  tracer.finishNode('coding', { summary: privateMessage, handoffToNext: { summary: privateMessage } });
  const data = JSON.stringify(tracer.snapshot().coding);
  assert.doesNotMatch(data, /abcdefghijklmnop|session-cookie-value|auth-private-value|my-private-token/u);
  assert.match(data, /redacted/u);
});

test('rewind retires only invalidated files, clears obsolete approvals, and keeps operator guidance off the input', async () => {
  const { rewindCheckpoint, resetRewoundRun } = await import('../lib/agentic/delivery/checkpoint.mjs');
  const cp = {
    requirements: 'Original input', approvedGates: ['meeting','spec','planning','coding'],
    priorNodeTraces: {
      spec: { status: 'passed', artifacts: [{ name: 'spec.md' }] },
      planning: { status: 'passed', artifacts: [{ name: 'plan.md' }] },
      review: { status: 'failed', artifacts: [{ name: 'review.md' }], logs: [{ message: 'earlier' }] },
    },
    priorArtifacts: [
      { name: 'spec.md', nodeId: 'spec' },
      { name: 'plan.v1.md', nodeId: 'planning', versionOf: 'plan.md', revision: 1 },
      { name: 'plan.md', nodeId: 'planning', title: 'Plan', content: 'old' },
      { name: 'review.md', nodeId: 'review', title: 'Review', content: 'failed' },
    ],
    greenfieldSnapshot: { intakeHash: 'initial', meetingResult: {}, specResult: { spec: {} },
      taskPlan: { tasks: [{ id: 'old' }] }, attempts: [{ status: 'failed' }], designReview: {} },
  };
  const before = structuredClone(cp);
  const rewind = rewindCheckpoint(cp, 'planning', 'split the data layer');
  assert.equal(rewind.requirements, cp.requirements);
  assert.deepEqual(rewind.approvedGates, ['meeting','spec']);
  assert.equal(rewind.greenfieldSnapshot.nodeNotes.planning, 'split the data layer');
  assert.deepEqual(rewind.priorArtifacts.map(a => a.name), ['spec.md','plan.v1.md','plan.v2.md','review.v1.md']);
  assert.equal(rewind.priorNodeTraces.planning.artifacts[0].versionOf, 'plan.md');
  assert.equal(rewind.priorNodeTraces.review.logs[0].message, 'earlier');
  const run = { spec: {}, approvals: { spec: {}, plan: {} }, tasks: [{}], schedule: {}, review: {}, designReview: {},
    layerCommits: [{}], taskStatuses: { old: {} }, psp: {}, rtm: {}, decisions: [{}], integrationReport: {},
    automaticDelivery: { delivery: {}, attempts: [{}], releaseVerification: { status: 'checks_passed' } } };
  resetRewoundRun(run, rewind, 'planning');
  assert.deepEqual(run.approvals, { spec: {}, plan: null });
  assert.equal(run.decisions.length, 1);
  assert.deepEqual(run.tasks, []);
  assert.deepEqual(run.layerCommits, []);
  for (const name of ['review','designReview','psp','rtm','integrationReport','schedule']) assert.equal(run[name], null);
  assert.equal(run.automaticDelivery.delivery, null);
  assert.equal(run.automaticDelivery.releaseVerification, null);
  assert.deepEqual(cp, before);
});

test('unchanged HTTP test that passed the prior candidate cannot be erased as a test-only defect', async () => {
  const { decideReview } = await import('../lib/agentic/review/decision.mjs');
  const executionResult = {
    http: { ok: false, failures: [{ name: 'existing API response', message: 'undefined !== 1' }], regressions: ['existing API response'] },
    browserSuite: { ok: true, failures: [] }, allPassed: false,
  };
  const outcome = decideReview({ executionResult, attempt: 2, complete: true, normalizedIssues: [
    { key: 'test_only', category: 'verification_gap', severity: 'blocking', target: 'http.test.mjs' },
  ] });
  assert.equal(outcome.routing, 'rework_code');
  assert.match(outcome.blockingCodeDefects[0].detail, /existing API response/u);
});

test('regression comparison requires the same frozen script, a different candidate and a genuine earlier pass', async () => {
  const { findRegressions } = await import('../lib/agentic/review/decision.mjs');
  const baseline = { candidateCommit: 'first', http: { scriptHash: 'frozen', cases: [
    { name: 'passed', passed: true }, { name: 'failed', passed: false }, { name: 'skipped', passed: true, skipped: true },
  ] } };
  const failures = ['passed', 'failed', 'skipped', 'new'].map(name => ({ name }));
  assert.deepEqual(findRegressions(baseline, 'second', 'frozen', failures), ['passed']);
  assert.deepEqual(findRegressions(baseline, 'first', 'frozen', failures), []);
  assert.deepEqual(findRegressions(baseline, 'second', 'changed', failures), []);
  assert.deepEqual(findRegressions(null, 'first', 'frozen', failures), []);
});

test('frozen repair prevents unrelated rewrites and offers exact context for a missed edit without applying guesses', async t => {
  const path = 'src/app.mjs';
  const original = '// notes\n'.repeat(600) + 'export function createApp() {\n  const value = 17;\n  return value;\n}';
  const workspace = await workspaceFor(t, [{ path, content: original }]);
  const ctx = { workspace, frozenRepair: true };
  const tool = (name, args) => dispatchCoderToolCall(ctx, { name, arguments: { path, ...args } }, {}, {});
  const rewrite = await tool('write_file', { content: 'export function createApp() { return 18; }' });
  assert.equal(rewrite.output.ok, false);
  assert.match(rewrite.output.error, /edit_file/u);
  const missed = await tool('edit_file', { target: 'export function createApp() {\n  const value = 14;', replacement: 'changed' });
  assert.equal(missed.output.ok, false);
  assert.match(missed.output.context.content, /const value = 17/u);
  assert.ok(missed.output.context.startLine > 590);
  const valid = await tool('edit_file', { target: 'const value = 17;', replacement: 'const value = 18;' });
  assert.equal(valid.output.ok, true);
  assert.equal(await readFile(workspace + '/' + path, 'utf8'), original.replace('17', '18'));
});

test('a paid node retry requires explicit confirmation before dispatch, while archive-only release needs no model', async () => {
  const { createWorkflowControlHandlers } = await import('../lib/agentic/workflow/controls.mjs');
  const run = { workflowGraph: { nodes: [{ id: 'api_test' }, { id: 'release' }] }, executionMode: 'greenfield' };
  const calls = [];
  const controls = createWorkflowControlHandlers({
    store: { getRun: () => ({ run }) }, activeControllers: new Map(),
    deliveryController: { available: true, retryStageNode: async (...args) => calls.push(args.at(-1).nodeId) },
  });
  for (const value of [undefined, false, 'true']) {
    await assert.rejects(controls.retryNode('project', 'run', { nodeId: 'api_test', modelUsageConfirmed: value }),
      /modelUsageConfirmed/u);
  }
  assert.deepEqual(calls, []);
  await controls.retryNode('project', 'run', { nodeId: 'api_test', modelUsageConfirmed: true });
  await controls.retryNode('project', 'run', { nodeId: 'release' });
  assert.deepEqual(calls, ['api_test', 'release']);
});

test('progress for serial native repair requires a longer verified prefix, stable IDs, and no hard round override', async () => {
  const { advancedToNextCase, verificationWindow } = await import('../lib/agentic/acceptance/e2e-resume.mjs');
  const suite = fail => ({ failed: 1, cases: ['a', 'b', 'c'].map((name, i) => ({
    name, caseId: 'case-' + i, passed: i < fail, skipped: i > fail,
  })) });
  assert.equal(advancedToNextCase(suite(0), suite(1)), true);
  assert.equal(advancedToNextCase(suite(1), suite(1)), false);
  assert.equal(advancedToNextCase(suite(1), suite(0)), false);
  const altered = suite(1);
  altered.cases[0].name = 'unrelated';
  assert.equal(advancedToNextCase(suite(0), altered), false);
  const rounds = [0, 1].map(i => ({
    execution: { browserSuite: suite(i), http: { ok: true } },
    review: { blockingVerificationGaps: [{ key: 'selector' }] },
  }));
  for (const followNewFailures of [true, false]) {
    const window = verificationWindow({ maxTestRounds: 2, followNewFailures });
    window.evaluate(rounds.slice(0, 1));
    window.evaluate(rounds);
    assert.equal(window.limit, followNewFailures ? 3 : 2);
    assert.equal(window.stalled, false);
    window.evaluate([...rounds, rounds.at(-1)]);
    assert.equal(window.stalled, true);
  }
});

// Model the MXC restriction without requiring Codex or a Windows host in CI.
test('restricted sandbox runs isolated files without spawning nested Node processes', async t => {
  const files = ['a', 'b', 'broken', 'later'].map(label => ({
    path: 'tests/' + label + '.test.mjs',
    content: `import test from 'node:test';
      import assert from 'node:assert/strict';
      console.log('test output');
      test${label === 'later' ? '.skip' : ''}('${label}', () => {
        assert.equal(globalThis.seen, undefined);
        globalThis.seen = true;
        assert.notEqual('${label}', 'broken', 'real assertion');
      });`,
  }));
  const workspace = await workspaceFor(t, files);
  const sandbox = {
    supportsNestedProcesses: false,
    run({ runnerFile, input, timeoutMs, maxOutputBytes }) {
      return runProcess(process.execPath, ['--permission', '--allow-fs-read=*', runnerFile], {
        cwd: workspace, input, timeoutMs, maxOutputBytes,
      });
    },
  };
  const good = await runCandidateNodeTests({ workspace, files: files.slice(0, 2), sandbox });
  assert.equal(good.ok, true, JSON.stringify(good.failures));
  assert.deepEqual(good.cases.map(c => c.name), ['a', 'b']);
  const bad = await runCandidateNodeTests({ workspace, files, sandbox });
  assert.equal(bad.ok, false);
  assert.equal(bad.passed, 2);
  assert.equal(bad.failed, 1);
  assert.equal(bad.skippedCount, 1);
  assert.match(bad.failures[0].message, /real assertion/);
});

test('incremental Node test instructions cover writable temporary storage', () => {
  for (const nativeAgent of [true, false]) {
    const prompt = buildCoderSystemPrompt({ isFinalLayer: false }, false, { nativeAgent });
    assert.match(prompt, /os\.tmpdir\(\)/);
  }
});

test('sandbox reports a blocked temp directory and stops on unconfirmed termination', async t => {
  const files = [initial, { ...initial, path: 'tests/next.test.mjs' }];
  const workspace = await workspaceFor(t, files);
  let calls = 0;
  const sandbox = {
    supportsNestedProcesses: false,
    async run() {
      calls++;
      return {
        stdout: JSON.stringify({ failed: 1, failures: [{ message: 'EPERM: operation not permitted, mkdtemp' }] }),
        exitCode: 1, terminationConfirmed: false,
      };
    },
  };
  const result = await runCandidateNodeTests({ workspace, files, sandbox });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.terminationConfirmed, false);
  assert.match(result.failures[0].message, /EPERM.*os\.tmpdir\(\)/);
});
