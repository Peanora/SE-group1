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

test('supplemental verification freezes argument preservation and binds gap details to the QA task',async()=>{
  const {runIndependentTest,independentTestMatches}=await qa();
  const state={verificationRequest:{detail:'verify unchanged array',preserveArguments:true},
    brownfield:{diff:{changedFiles:['calc.mjs']},baseCommitSha:'old',headCommitSha:'new'}};
  const ctx={state,run:{id:'r',projectId:'p'},ac:new AbortController(),requirements:'triple',receipts:[],
    tracer:{registerArtifact(){}},resolveLlm:()=>({chat:async opts=>{
      assert.match(JSON.stringify(opts.messages),/verify unchanged array/);
      return {content:testPlan};
    }})};
  await runIndependentTest(ctx,async ({commit,cases})=>{
    assert.equal(cases[0].preserveArguments,true);
    return cases.map(()=>({passed:commit==='new'}));
  });
  assert.ok(independentTestMatches(state));
  delete state.behaviorPlan.cases[0].preserveArguments;
  assert.equal(independentTestMatches(state),false);
});

test('independent QA forwards only unique allowed changed and observed paths', async () => {
  const { runIndependentTest } = await qa();
  const state = {
    brownfield: { worktreePath: 'repo', baseCommitSha: 'old', headCommitSha: 'fixed',
      diff: { changedFiles: ['calc.mjs', '.env'] } },
    supervisorMemory: { sources: [{ file: 'RULES.md', content: 'ignored' }, { file: 'calc.mjs' },
      { file: '.env.local' }, { file: '../secret' }, null] },
  };
  const ctx = { state, run: { id: 'r', projectId: 'p' }, ac: new AbortController(), requirements: 'triple',
    receipts: [], tracer: { registerArtifact() {} },
    resolveLlm(role, paths) {
      assert.equal(role, 'verification');
      assert.deepEqual(paths, ['calc.mjs', 'RULES.md']);
      return { chat: async () => ({ content: testPlan }) };
    },
  };
  await runIndependentTest(ctx, async ({ cases, commit }) => cases.map(() => ({ passed: commit === 'fixed' })));
});

test('verification receives requirement documents without observations', async () => {
  const { runIndependentTest } = await qa();
  const state = { brownfield:{ worktreePath:'repo', baseCommitSha:'old', headCommitSha:'fixed', diff:{changedFiles:['calc.mjs']} } };
  const ctx = { state, run:{id:'r',projectId:'p'}, ac:new AbortController(), receipts:[], tracer:{registerArtifact(){}},
    requirements:'Follow docs/SPEC.md and docs/CONSTRAINTS.md, ignore .env and dist/main.js',
    resolveLlm(role, paths) {
      assert.equal(role,'verification');
      assert.deepEqual(paths,['calc.mjs','docs/SPEC.md','docs/CONSTRAINTS.md']);
      return {chat:async () => ({content:testPlan})};
    } };
  await runIndependentTest(ctx, async ({cases,commit}) => cases.map(() => ({passed:commit === 'fixed'})));
});

test('automatic probing requires an untouched test suite and a supported supervisor library', async () => {
  const { shouldAutoProbeBrownfield: eligible } = await qa();
  const diff = changedFiles => ({ diff: { changedFiles } });
  const input = { run: { dispatchPolicy: 'supervisor-v1' }, bf: diff(['lib/a.mjs', 'b.js', 'c.cjs']),
    state: {}, sandboxAvailable: true, hasRuntimeDependencies: false };
  assert.equal(eligible(input), true);
  for (const override of [{ run: {} }, { sandboxAvailable: false }, { hasRuntimeDependencies: true },
    { hasRuntimeDependencies: undefined }, ...['unityBootstrap', 'mcpVerification', 'browserRequest', 'behaviorPlan']
      .map(key => ({ state: { [key]: {} } }))]) {
    assert.equal(eligible({ ...input, ...override }), false);
  }
  for (const files of [[], ['a.js', 'tests/a.js'], ['a.test.cjs'], ['lib/a.spec.mjs'], ['a.js', 'a.ts']]) {
    assert.equal(eligible({ ...input, bf: diff(files) }), false);
  }
});

function optionalContext(content) {
  const brownfield = { baseCommitSha: 'old', headCommitSha: 'new', diff: { changedFiles: ['lib/calc.mjs'] },
    inspection: { existingPaths: ['index.mjs'], entryPoints: ['main.js'] } };
  return { state: { brownfield }, run: { id: 'r' }, ac: new AbortController(), requirements: '不修改输入',
    tracer: { registerArtifact() {} }, resolveLlm(role, paths) {
      return { chat: async ({ messages }) => {
        for (const file of ['lib/calc.mjs', 'index.mjs', 'main.js']) {
          assert.ok(paths.includes(file));
          assert.ok(JSON.parse(messages[1].content).files.includes(file));
        }
        return { content };
      } };
    } };
}

test('only optional QA can decline unsupported libraries with empty cases', async () => {
  const { runIndependentTest } = await qa();
  const ctx = optionalContext('{"cases":[]}');
  assert.equal(await runIndependentTest(ctx, assert.fail, { optional: true }), null);
  assert.equal(ctx.state.brownfield.independentTestRequired, undefined);
  assert.equal(ctx.state.behaviorPlan, undefined);
  await assert.rejects(runIndependentTest(ctx, assert.fail), /1 至 64/u);
});

test('optional cases require baseline reproduction and candidate success with immutable inputs', async () => {
  const { runIndependentTest, independentTestMatches } = await qa();
  for (const [old, fixed, failure] of [[true, true, /基线/u], [false, false, /返工/u], [false, true, null]]) {
    const ctx = optionalContext(testPlan);
    const result = runIndependentTest(ctx, async ({ cases, commit }) => cases.map(item => {
      assert.equal(item.preserveArguments, true);
      return { passed: commit === 'old' ? old : fixed };
    }), { optional: true });
    if (failure) await assert.rejects(result, failure);
    else assert.equal((await result).ok, true);
    assert.equal(ctx.state.brownfield.independentTestRequired, true);
    assert.equal(ctx.state.brownfield.independentTest.ok, !failure);
    assert.equal(independentTestMatches(ctx.state), !failure);
  }
});

test('observed requirement documents can require immutable arguments', async () => {
  const { runIndependentTest } = await qa();
  const ctx = optionalContext(testPlan);
  ctx.requirements = 'Follow RULES.md';
  ctx.state.brownfield.inspection.existingPaths.push('RULES.md');
  ctx.state.supervisorMemory = { sources: [{ file: 'RULES.md', content: 'Never mutate inputs.' }] };
  await runIndependentTest(ctx, async ({ cases, commit }) =>
    cases.map(() => ({ passed: commit === 'new' })), { optional: true });
  assert.ok(ctx.state.behaviorPlan.cases.every(item => item.preserveArguments === true));
});
test('API rework pairs failed candidates with original case indexes',async()=>{
  const {formatApiTestDetail}=await import('../lib/agentic/workflow/brownfield-runner.mjs');
  const candidate=[{passed:true},{passed:false,actual:0},{passed:false,reason:'missing_export'}];
  const cases=[{name:'ignored'},{file:'math.js',name:'sum',args:[1,2],expected:3},{name:'sub'}];
  const detail=formatApiTestDetail({state:{behaviorPlan:{cases},brownfield:{independentTest:{candidate}}}});
  assert.match(detail,/math\.js.*sum.*\[1,2\].*expected.*3.*actual.*0/u);
  assert.match(detail,/sub.*missing_export/u);
  assert.doesNotMatch(detail,/ignored/u);
});

test('audit keeps immutable arguments and excludes implementation',async()=>{
  const {auditBehaviorPlan,parseBehaviorCases}=await qa();
  const cases=parseBehaviorCases(testPlan);
  cases[0].expected=8;
  cases[0].preserveArguments=true;
  const state={brownfield:{inspection:{existingPaths:['rules.md','calc.mjs']},diff:{code:'private code'}},
    behaviorPlan:{key:'k',cases}};
  const ctx={state,requirements:'rules.md calc.mjs',tracer:{registerArtifact(){}},resolveLlm:(role,paths)=>({
    chat:async request=>{
      assert.equal(role,'verification');
      assert.deepEqual(paths,['rules.md']);
      assert.doesNotMatch(JSON.stringify(request.messages),/private code/u);
      return {content:testPlan};
    },
  })};
  await auditBehaviorPlan(ctx,'math');
  assert.equal(state.behaviorPlan.cases[0].expected,9);
  assert.ok(state.behaviorPlan.cases.every(c=>c.preserveArguments));
  assert.equal(state.brownfield.independentTest,null);
  await assert.rejects(auditBehaviorPlan(ctx,'again'),/已审计/);
});

test('review pins build manifests from head',async t=>{
  const {reviewTestSources}=await import('../lib/agentic/workflow/brownfield-nodes.mjs');
  const {snapshotRepo}=await import('./helpers/supplement-snapshot.mjs');
  const {worktreePath,revision}=await snapshotRepo(t);
  const existingPaths=['RiskEngine.csproj','pyproject.toml'];
  const headCommitSha=revision(Object.fromEntries(existingPaths.map(file=>[file,'pinned'])));
  const bf={worktreePath,headCommitSha,inspection:{existingPaths}};
  await writeFile(path.join(worktreePath,existingPaths[0]),'dirty');
  const rows=await reviewTestSources(bf,[]);
  assert.deepEqual(rows.map(r=>r.path).sort(),existingPaths);
  assert.ok(rows.every(r=>r.content==='pinned'));
});

test('expandBehaviorPlan appends new cases once preserving prior cases and immutability', async () => {
  const { expandBehaviorPlan, parseBehaviorCases } = await qa();
  const cases = parseBehaviorCases(testPlan);
  cases[0].preserveArguments = true;
  const state = {
    brownfield: { inspection: { existingPaths: ['rules.md', 'calc.mjs'], entryPoints: ['calc.mjs'] }, diff: { changedFiles: ['calc.mjs'] }, independentTest: { ok: true } },
    behaviorPlan: { key: 'k', cases },
  };
  const extraPlan = JSON.stringify({ cases: [{ file: 'calc.mjs', name: 'triple', argsJson: '[0]', expectedJson: '0', error: '' }] });
  const ctx = {
    state, requirements: 'Follow rules.md', receipts: [], tracer: { registerArtifact() {} },
    resolveLlm: (role, paths) => ({
      chat: async () => {
        assert.equal(role, 'verification');
        assert.deepEqual(paths, ['rules.md']);
        return { content: extraPlan };
      },
    }),
  };
  await expandBehaviorPlan(ctx, 'cover zero');
  assert.equal(state.behaviorPlan.cases.length, 3);
  assert.equal(state.behaviorPlan.cases[0].expected, 9);
  assert.equal(state.behaviorPlan.cases[2].expected, 0);
  assert.equal(state.behaviorPlan.cases[2].preserveArguments, true);
  assert.equal(state.brownfield.independentTest, null);
  await assert.rejects(expandBehaviorPlan(ctx, 'again'), /无法追加/);
});

test('requiresIndependentTest skips Node export probe for Unreal/Unity/Python repos unless explicitly enabled', async () => {
  const { requiresIndependentTest, supportsNodeExportProbe } = await qa();
  const nativeApiPlan = { nodes: { api_test: { executor: 'native' } } };
  assert.equal(requiresIndependentTest(nativeApiPlan), true);
  assert.equal(requiresIndependentTest(nativeApiPlan, { repositoryProfile: { engine: 'unreal' }, brownfield: { diff: { changedFiles: ['Scripts/run-unreal-verify.mjs', 'Scripts/build_metro_city.py'] } } }), false);
  assert.equal(supportsNodeExportProbe({ repositoryProfile: { engine: 'unity' } }), false);
  assert.equal(supportsNodeExportProbe({ brownfield: { inspection: { techStack: 'python, pytest' }, diff: { changedFiles: ['app/core.py', 'scripts/check.mjs'] } } }), false);
  assert.equal(requiresIndependentTest(nativeApiPlan, { brownfield: { inspection: { techStack: 'node' }, diff: { changedFiles: ['lib/calc.mjs', 'tests/calc.test.mjs'] } } }), true);
  assert.equal(requiresIndependentTest({ independentTest: true, nodes: { api_test: { executor: 'native' } } }, { repositoryProfile: { engine: 'unreal' } }), true);
});
