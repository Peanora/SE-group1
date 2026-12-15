import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createWorkflowControlHandlers } from '../lib/agentic/workflow/controls.mjs';
import { createDefaultWorkflowGraphDraft } from '../lib/core/contracts.mjs';
import { runParallelWorktreeCoding } from '../lib/agentic/parallel-coder.mjs';
import { createIterationAndCheckpointHandlers } from '../lib/agentic/delivery/iteration.mjs';

const testPlan = JSON.stringify({ cases: [
  { file: 'calc.mjs', name: 'triple', argsJson: '[3]', expectedJson: '9', error: '' },
  { file: 'calc.mjs', name: 'triple', argsJson: '[-1]', expectedJson: 'null', error: 'RangeError' },
] });
const qa = () => import('../lib/agentic/workflow/independent-test.mjs');
const evidence = () => import('../lib/agentic/workflow/change-evidence.mjs');

async function repo(t) {
  const worktreePath = await mkdtemp(path.join(tmpdir(), 'tf-behavior-'));
  t.after(() => rm(worktreePath, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync('git', args, { cwd: worktreePath, windowsHide: true, encoding: 'utf8' }).trim();
  const write = (file, text) => writeFile(path.join(worktreePath, file), text);
  const commit = () => {
    git('add', '.');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','revision');
    return git('rev-parse','HEAD');
  };
  git('init','-b','main');
  await write('calc.mjs','export const triple = n => n * 2;');
  const assertion = "import assert from 'node:assert/strict';\nassert.equal(2+2, 4);";
  await write('calc.test.mjs', assertion);
  const baseCommitSha = commit();
  await write('calc.mjs','export const triple = n => { if (n < 0) throw new RangeError(); return n * 3; };');
  await write('calc.test.mjs', assertion + '\nassert.equal(1 + 2, 3);');
  const headCommitSha = commit();
  return { worktreePath, baseCommitSha, headCommitSha, write, commit };
}

test('empty edits, cosmetic test changes and removing baseline assertions cannot pass', async t => {
  const { assertMaterialChange, assertBaselineTests } = await evidence();
  assert.throws(() => assertMaterialChange({ changedFiles: [] }), /未产生/);
  assert.throws(() => assertMaterialChange({ changedFiles: ['calc.test.mjs'], patch: '+++ b/calc.test.mjs\n+// done\n+ ' }), /注释/);
  const bf = await repo(t);
  await assertBaselineTests(bf);
  await bf.write('calc.test.mjs', "import assert from 'node:assert/strict';\nassert.ok(true);");
  await assert.rejects(assertBaselineTests({ ...bf, headCommitSha: bf.commit() }), /原断言/);
});

test('a frozen test survives retries and rejects unresolved defects, vacuous tests, tampering and stale commits', async () => {
  const { runIndependentTest, independentTestMatches, parseBehaviorCases } = await qa();
  for (const invalid of ['{"cases":[]}', testPlan.replace('calc.mjs','../calc.mjs'), testPlan.replace('calc.mjs','.git/a.js'),
    testPlan.replace('[3]', 'null'), testPlan.replace('triple','constructor')]) assert.throws(() => parseBehaviorCases(invalid));
  let calls = 0, saves = 0;
  const state = { brownfield: { diff: { changedFiles: ['calc.mjs'] }, headCommitSha: 'broken', baseCommitSha: 'old' } };
  const ctx = {
    state, run: { id: 'r', projectId: 'p' }, ac: new AbortController(), requirements: 'triple',
    receipts: [], tracer: { registerArtifact() {} }, saveTestPlan: () => saves++,
    resolveLlm(role) {
      assert.equal(role, 'verification');
      return { chat: async () => { calls++; return { content: testPlan }; } };
    },
  };
  const probe = async ({ cases, commit }) => cases.map(() => ({ passed: commit === 'fixed' }));
  await assert.rejects(runIndependentTest(ctx, probe), /编码节点/);
  state.brownfield.headCommitSha = 'fixed';
  assert.equal((await runIndependentTest(ctx, probe)).passed, 2);
  assert.equal(calls, 1);
  assert.equal(saves, 1);
  assert.ok(independentTestMatches(state));
  state.brownfield.headCommitSha = 'stale';
  assert.equal(independentTestMatches(state), false);
  await assert.rejects(runIndependentTest(ctx, async () => [{passed:true},{passed:true}]), /基线/);
  state.behaviorPlan.cases[0].expected = 6;
  await assert.rejects(runIndependentTest(ctx, probe), /冻结/);
});

test('real sandbox replays the same declarative checks on a broken and fixed library', {
  skip: process.env.TASKFLOW_TEST_REAL_SANDBOX !== '1',
}, async t => {
  const { parseBehaviorCases } = await qa();
  const { probeRevision } = await import('../lib/runtime/behavior-probe.mjs');
  const bf = await repo(t);
  const cases = parseBehaviorCases(testPlan);
  const check = async commit => (await probeRevision({ repoPath: bf.worktreePath, commit, cases })).map(r => r.passed);
  assert.deepEqual(await check(bf.baseCommitSha), [false, false]);
  assert.deepEqual(await check(bf.headCommitSha), [true, true]);
});

test('a disconnected native write cannot be replayed blindly or resumed against a different commit', async () => {
  const run = {
    id: 'r', projectId: 'p', status: 'interrupted_recoverable', executionMode: 'brownfield', currentNodeId: 'coding',
    workflowGraph: createDefaultWorkflowGraphDraft({ projectId: 'p', executionMode: 'brownfield' }),
    nodeTraces: { coding: { status: 'running' } }, worktreePath: 'fixture',
    brownfieldState: { brownfield: { headCommitSha: 'saved' } },
    modelSelection: { nodes: { coding: { executor: 'native' } } },
  };
  const controls = createWorkflowControlHandlers({
    store: { getRun: () => ({ run }) }, inspectWorktree: async () => ({ headCommitSha: 'different' }),
    persistRun() { assert.fail('unsafe replay'); },
  });
  await assert.rejects(controls.resumeRun('p','r'), /返工/);
  run.nodeTraces.coding.status = 'passed';
  await assert.rejects(controls.resumeRun('p','r'), /提交不一致/);
  assert.equal(run.status, 'interrupted_recoverable');
});

test('unconfirmed native workers never send a second paid request through the serial retry path', async t => {
  const { worktreePath: repoPath, headCommitSha: sourceCommit } = await repo(t);
  const worktreesRoot = await mkdtemp(path.join(tmpdir(), 'tf-replay-'));
  t.after(() => rm(worktreesRoot, { recursive: true, force: true, maxRetries: 5 }));
  let calls = 0;
  const llmForRole = () => ({
    nativeAgent: true,
    async chat() {
      calls++;
      throw Object.assign(new Error('disconnected'), { receipt: { executor: 'native', finishReason: 'error' } });
    },
  });
  const tasks = ['a','b'].map(id => ({ id, title: id, writePaths: [id + '.mjs'], dependencies: [] }));
  await assert.rejects(runParallelWorktreeCoding({ repoPath, sourceCommit, worktreesRoot, llmForRole, tasks,
    runId: 'test-unknown', requirements: 'Implement a and b', fallbackFailedWorkersToSerial: true }), /停止自动重发/);
  assert.equal(calls, 2);
});

test('an immediate retry waits for the prior terminal save and excludes duplicate launches', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tf-settling-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pending = Promise.withResolvers();
  const activeRuns = new Map();
  const state = {
    activeRuns, verifyingRuns: new Set(),
    store: { getRun: () => ({ run: { automaticDelivery: { status: 'failed' } } }) },
    archivePaths: () => ({ gateCheckpoint: path.join(dir, 'missing.json') }),
  };
  activeRuns.set('r', { projectId: 'p', settling: true, promise: pending.promise.then(() => activeRuns.delete('r')) });
  const handlers = createIterationAndCheckpointHandlers(state);
  const retry = () => handlers.retryStageNode('p', 'r', { nodeId: 'coding' });
  const first = retry().catch(error => error);
  try {
    const tick = new Promise(resolve => setImmediate(() => resolve('waiting')));
    assert.equal(await Promise.race([first, tick]), 'waiting');
    await assert.rejects(retry(), { status: 409 });
  } finally {
    pending.resolve();
  }
  assert.match((await first).message, /阶段检查点/);
  activeRuns.set('r', { projectId: 'p', settling: false });
  await assert.rejects(retry(), /正在执行/);
});
